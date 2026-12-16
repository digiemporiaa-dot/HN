"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { prisma } from "@/server/db";
import { recordAuditEvent } from "@/server/audit/log";
import { hashPassword } from "@/server/auth/password";
import { disableTwoFactor } from "@/server/auth/two-factor";
import {
  currentPermissions,
  getEffectivePermissions,
  requirePermission,
} from "@/server/permissions";
import { SUPER_ADMIN_ROLE_KEY } from "@/server/permissions/catalogue";
import { planOverrideChange } from "@/server/permissions/changes";
import type {
  PermissionAction,
  PermissionModule,
} from "@/generated/prisma/enums";
import {
  createStaffSchema,
  permissionOverrideSchema,
  staffIdSchema,
  staffStatusSchema,
  updateStaffSchema,
} from "@/lib/validation/staff";

export type StaffActionState = {
  error?: string;
  fieldErrors?: Record<string, string>;
  success?: string;
  /** Shown once, never stored: the generated password for a new or reset account. */
  temporaryPassword?: string;
};

function generatePassword(): string {
  return randomBytes(18).toString("base64url");
}

function firstErrors(
  error: { flatten: () => { fieldErrors: Record<string, string[] | undefined> } },
): Record<string, string> {
  const flattened = error.flatten().fieldErrors;
  const result: Record<string, string> = {};
  for (const [field, messages] of Object.entries(flattened)) {
    if (messages?.[0]) result[field] = messages[0];
  }
  return result;
}

/**
 * Guards against privilege escalation through staff management.
 *
 * Only a Super Admin may act on a Super Admin account or hand out that role —
 * otherwise an Admin with STAFF.EDIT could promote themselves and bypass every
 * restriction their own role carries.
 */
async function assertCanManageTarget(params: {
  actorId: string;
  actorRoleKey: string;
  targetRoleKey?: string | null;
  nextRoleKey?: string | null;
}): Promise<string | null> {
  const actorIsSuperAdmin = params.actorRoleKey === SUPER_ADMIN_ROLE_KEY;
  if (actorIsSuperAdmin) return null;

  if (params.targetRoleKey === SUPER_ADMIN_ROLE_KEY) {
    return "Only a Super Admin can modify a Super Admin account.";
  }
  if (params.nextRoleKey === SUPER_ADMIN_ROLE_KEY) {
    return "Only a Super Admin can assign the Super Admin role.";
  }
  return null;
}

async function countActiveSuperAdmins(excludeStaffId?: string) {
  return prisma.staff.count({
    where: {
      status: "ACTIVE",
      role: { key: SUPER_ADMIN_ROLE_KEY },
      ...(excludeStaffId ? { id: { not: excludeStaffId } } : {}),
    },
  });
}

export async function createStaffAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "CREATE");

  const parsed = createStaffSchema.safeParse({
    name: formData.get("name"),
    email: formData.get("email"),
    phone: formData.get("phone") ?? undefined,
    roleId: formData.get("roleId"),
    password: formData.get("password") ?? undefined,
  });

  if (!parsed.success) return { fieldErrors: firstErrors(parsed.error) };

  const role = await prisma.role.findUnique({
    where: { id: parsed.data.roleId },
    select: { id: true, key: true, name: true },
  });
  if (!role) return { fieldErrors: { roleId: "That role no longer exists." } };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    nextRoleKey: role.key,
  });
  if (blocked) return { error: blocked };

  const existing = await prisma.staff.findUnique({
    where: { email: parsed.data.email },
    select: { id: true },
  });
  if (existing) {
    return { fieldErrors: { email: "An account already uses that email." } };
  }

  const suppliedPassword = parsed.data.password || undefined;
  const password = suppliedPassword ?? generatePassword();

  const staff = await prisma.staff.create({
    data: {
      name: parsed.data.name,
      email: parsed.data.email,
      phone: parsed.data.phone,
      roleId: role.id,
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
    },
    select: { id: true, email: true },
  });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_CREATED",
    module: "STAFF",
    entityType: "Staff",
    entityId: staff.id,
    summary: `Created ${staff.email} as ${role.name}`,
    metadata: { email: staff.email, roleKey: role.key },
  });

  revalidatePath("/admin/staff");

  return {
    success: `Account created for ${staff.email}.`,
    temporaryPassword: suppliedPassword ? undefined : password,
  };
}

export async function updateStaffAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = updateStaffSchema.safeParse({
    staffId: formData.get("staffId"),
    name: formData.get("name"),
    email: formData.get("email"),
    phone: formData.get("phone") ?? undefined,
    roleId: formData.get("roleId"),
  });

  if (!parsed.success) return { fieldErrors: firstErrors(parsed.error) };

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, roleId: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  const nextRole = await prisma.role.findUnique({
    where: { id: parsed.data.roleId },
    select: { id: true, key: true, name: true },
  });
  if (!nextRole) return { fieldErrors: { roleId: "That role no longer exists." } };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
    nextRoleKey: nextRole.key,
  });
  if (blocked) return { error: blocked };

  if (actor.id === target.id && nextRole.id !== target.roleId) {
    return { error: "You cannot change your own role." };
  }

  const roleChanged = nextRole.id !== target.roleId;
  if (
    roleChanged &&
    target.role.key === SUPER_ADMIN_ROLE_KEY &&
    (await countActiveSuperAdmins(target.id)) === 0
  ) {
    return { error: "This is the last active Super Admin and cannot be demoted." };
  }

  const emailOwner = await prisma.staff.findUnique({
    where: { email: parsed.data.email },
    select: { id: true },
  });
  if (emailOwner && emailOwner.id !== target.id) {
    return { fieldErrors: { email: "An account already uses that email." } };
  }

  await prisma.staff.update({
    where: { id: target.id },
    data: {
      name: parsed.data.name,
      email: parsed.data.email,
      phone: parsed.data.phone,
      roleId: nextRole.id,
    },
  });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: roleChanged ? "STAFF_ROLE_CHANGED" : "STAFF_UPDATED",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: roleChanged
      ? `Role changed to ${nextRole.name} for ${parsed.data.email}`
      : `Updated ${parsed.data.email}`,
    metadata: {
      email: parsed.data.email,
      previousRoleKey: target.role.key,
      roleKey: nextRole.key,
    },
  });

  revalidatePath("/admin/staff");
  revalidatePath(`/admin/staff/${target.id}`);

  return { success: "Account updated." };
}

export async function setStaffStatusAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = staffStatusSchema.safeParse({
    staffId: formData.get("staffId"),
    status: formData.get("status"),
  });
  if (!parsed.success) return { error: "Invalid request." };

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, status: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  if (actor.id === target.id) {
    return { error: "You cannot change your own account status." };
  }

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) return { error: blocked };

  if (
    parsed.data.status !== "ACTIVE" &&
    target.role.key === SUPER_ADMIN_ROLE_KEY &&
    (await countActiveSuperAdmins(target.id)) === 0
  ) {
    return {
      error: "This is the last active Super Admin and cannot be deactivated.",
    };
  }

  await prisma.staff.update({
    where: { id: target.id },
    data: {
      status: parsed.data.status,
      // Deactivating must drop existing sessions immediately, not at expiry.
      ...(parsed.data.status !== "ACTIVE"
        ? { tokenVersion: { increment: 1 } }
        : {}),
    },
  });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_STATUS_CHANGED",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `${target.email}: ${target.status} to ${parsed.data.status}`,
    metadata: { from: target.status, to: parsed.data.status },
  });

  revalidatePath("/admin/staff");
  revalidatePath(`/admin/staff/${target.id}`);

  return { success: `Account is now ${parsed.data.status.toLowerCase()}.` };
}

export async function resetStaffPasswordAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = staffIdSchema.safeParse({ staffId: formData.get("staffId") });
  if (!parsed.success) return { error: "Invalid request." };

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) return { error: blocked };

  const password = generatePassword();

  await prisma.staff.update({
    where: { id: target.id },
    data: {
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
      tokenVersion: { increment: 1 },
    },
  });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_PASSWORD_RESET",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `Password reset for ${target.email}`,
  });

  revalidatePath(`/admin/staff/${target.id}`);

  return {
    success: `Password reset for ${target.email}. They must change it at next sign-in.`,
    temporaryPassword: password,
  };
}

/**
 * Clears a staff member's two-factor enrolment so they can set it up again
 * after losing their authenticator. Restricted to administrators who can
 * already manage the account, and always audited — this removes a security
 * control from someone else's account.
 */
export async function resetStaffTwoFactorAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = staffIdSchema.safeParse({ staffId: formData.get("staffId") });
  if (!parsed.success) return { error: "Invalid request." };

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) return { error: blocked };

  await disableTwoFactor(target.id);

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_TWO_FACTOR_RESET",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `Two-factor authentication reset for ${target.email}`,
  });

  revalidatePath(`/admin/staff/${target.id}`);

  return {
    success: `Two-factor authentication cleared for ${target.email}. They can enrol a new authenticator from their profile.`,
  };
}

/**
 * The per-account two-factor switch. Off: the account is exempt from
 * Settings → Security and any enrolment is cleared, so it signs in with a
 * password only. On: the exemption is lifted and the security policy applies
 * again — if it requires two-factor, they are asked to set it up at their
 * next visit to the admin. Always audited.
 */
export async function setStaffTwoFactorAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = staffIdSchema.safeParse({ staffId: formData.get("staffId") });
  const mode = formData.get("twoFactor");
  if (!parsed.success || (mode !== "on" && mode !== "off")) {
    return { error: "Invalid request." };
  }
  const turnOff = mode === "off";

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) return { error: blocked };

  await prisma.staff.update({
    where: { id: target.id },
    data: { twoFactorExempt: turnOff },
  });
  if (turnOff) await disableTwoFactor(target.id);

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: turnOff ? "STAFF_TWO_FACTOR_TURNED_OFF" : "STAFF_TWO_FACTOR_TURNED_ON",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `Two-factor authentication turned ${turnOff ? "off" : "on"} for ${target.email}`,
  });

  revalidatePath(`/admin/staff/${target.id}`);
  revalidatePath("/admin/staff");

  return {
    success: turnOff
      ? `Two-factor authentication is off for ${target.email}. They sign in with a password only.`
      : `Two-factor authentication is on for ${target.email}. The security policy applies to them again.`,
  };
}

export async function updateStaffOverridesAction(
  _previous: StaffActionState,
  formData: FormData,
): Promise<StaffActionState> {
  const actor = await requirePermission("STAFF", "EDIT");

  const parsed = permissionOverrideSchema.safeParse({
    staffId: formData.get("staffId"),
    granted: formData.getAll("granted").map(String),
    revoked: formData.getAll("revoked").map(String),
  });
  if (!parsed.success) return { error: "Invalid request." };

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, role: { select: { key: true } } },
  });
  if (!target) return { error: "That account no longer exists." };

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) return { error: blocked };

  const [roleRows, currentRows] = await Promise.all([
    prisma.rolePermission.findMany({
      where: { role: { staff: { some: { id: target.id } } } },
      select: { permission: { select: { module: true, action: true } } },
    }),
    prisma.staffPermissionOverride.findMany({
      where: { staffId: target.id },
      select: { effect: true, permission: { select: { module: true, action: true } } },
    }),
  ]);

  // Registry-checked, contradiction-free, and nobody may change authority
  // they do not hold themselves (src/server/permissions/changes.ts).
  const actorIsSuperAdmin = actor.roleKey === SUPER_ADMIN_ROLE_KEY;
  const plan = planOverrideChange({
    role: roleRows.map((row) => row.permission),
    current: currentRows.map((row) => ({ ...row.permission, effect: row.effect })),
    granted: parsed.data.granted,
    revoked: parsed.data.revoked,
    roleIsSuperAdmin: target.role.key === SUPER_ADMIN_ROLE_KEY,
    actor: {
      isSuperAdmin: actorIsSuperAdmin,
      permissions: actorIsSuperAdmin ? new Set(["*"]) : await getEffectivePermissions(actor.id),
    },
  });
  if (!plan.ok) return { error: plan.error };

  const pairs = plan.rows.map((row) => {
    const [module, action] = row.storageKey.split(":") as [PermissionModule, PermissionAction];
    return { module, action };
  });

  await prisma.$transaction(async (tx) => {
    if (pairs.length > 0) await tx.permission.createMany({ data: pairs, skipDuplicates: true });
    const permissions = pairs.length
      ? await tx.permission.findMany({ where: { OR: pairs }, select: { id: true, module: true, action: true } })
      : [];
    const idByKey = new Map(permissions.map((p) => [`${p.module}:${p.action}`, p.id]));
    await tx.staffPermissionOverride.deleteMany({ where: { staffId: target.id } });
    if (plan.rows.length > 0) {
      await tx.staffPermissionOverride.createMany({
        data: plan.rows.map((row) => ({
          staffId: target.id,
          permissionId: idByKey.get(row.storageKey)!,
          effect: row.effect,
        })),
      });
    }
  });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_PERMISSIONS_CHANGED",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `Permission overrides updated for ${target.email}: ${plan.changed.length} changed`,
    metadata: {
      changed: plan.changed,
      granted: plan.rows.filter((row) => row.effect === "GRANT").map((row) => row.storageKey),
      revoked: plan.rows.filter((row) => row.effect === "REVOKE").map((row) => row.storageKey),
      retiredDropped: plan.retired,
    },
  });

  revalidatePath("/admin", "layout");
  revalidatePath(`/admin/staff/${target.id}`);

  return { success: "Permission overrides saved." };
}

/**
 * Applies a status change to several accounts at once.
 *
 * Every per-account rule still applies — the actor's own account, Super Admin
 * records they may not touch, and the last active Super Admin are skipped
 * rather than failing the whole batch, so one ineligible row does not block the
 * rest.
 */
export async function bulkStaffStatusAction(formData: FormData): Promise<void> {
  const actor = await requirePermission("STAFF", "EDIT");

  const ids = formData.getAll("ids").map(String).filter(Boolean);
  const command = String(formData.get("bulkAction") ?? "");
  if (ids.length === 0) return;

  const status =
    command === "activate"
      ? "ACTIVE"
      : command === "deactivate"
        ? "INACTIVE"
        : null;
  if (!status) return;

  const targets = await prisma.staff.findMany({
    where: { id: { in: ids } },
    select: { id: true, email: true, role: { select: { key: true } } },
  });

  const actorIsSuperAdmin = actor.roleKey === SUPER_ADMIN_ROLE_KEY;
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const target of targets) {
    const targetIsSuperAdmin = target.role.key === SUPER_ADMIN_ROLE_KEY;

    if (target.id === actor.id || (targetIsSuperAdmin && !actorIsSuperAdmin)) {
      skipped.push(target.email);
      continue;
    }

    if (
      status !== "ACTIVE" &&
      targetIsSuperAdmin &&
      (await countActiveSuperAdmins(target.id)) === 0
    ) {
      skipped.push(target.email);
      continue;
    }

    await prisma.staff.update({
      where: { id: target.id },
      data: {
        status,
        ...(status !== "ACTIVE" ? { tokenVersion: { increment: 1 } } : {}),
      },
    });
    applied.push(target.email);
  }

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_BULK_STATUS_CHANGED",
    module: "STAFF",
    entityType: "Staff",
    summary: `Set ${applied.length} accounts to ${status.toLowerCase()}`,
    metadata: { status, applied, skipped },
  });

  revalidatePath("/admin/staff");
}

export async function deleteStaffAction(formData: FormData): Promise<void> {
  const actor = await requirePermission("STAFF", "DELETE");

  const parsed = staffIdSchema.safeParse({ staffId: formData.get("staffId") });
  if (!parsed.success) redirect("/admin/staff");

  const target = await prisma.staff.findUnique({
    where: { id: parsed.data.staffId },
    select: { id: true, email: true, role: { select: { key: true } } },
  });
  if (!target) redirect("/admin/staff");

  if (actor.id === target.id) redirect(`/admin/staff/${target.id}?error=self`);

  const blocked = await assertCanManageTarget({
    actorId: actor.id,
    actorRoleKey: actor.roleKey,
    targetRoleKey: target.role.key,
  });
  if (blocked) redirect(`/admin/staff/${target.id}?error=forbidden`);

  if (
    target.role.key === SUPER_ADMIN_ROLE_KEY &&
    (await countActiveSuperAdmins(target.id)) === 0
  ) {
    redirect(`/admin/staff/${target.id}?error=last-super-admin`);
  }

  await prisma.staff.delete({ where: { id: target.id } });

  await recordAuditEvent({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "STAFF_DELETED",
    module: "STAFF",
    entityType: "Staff",
    entityId: target.id,
    summary: `Deleted ${target.email}`,
    metadata: { email: target.email },
  });

  revalidatePath("/admin/staff");
  redirect("/admin/staff");
}

/** Convenience for pages that need to render permission-gated controls. */
export async function canCurrentStaff(
  module: PermissionModule,
  action: PermissionAction,
): Promise<boolean> {
  const { can } = await currentPermissions();
  return can(module, action);
}
