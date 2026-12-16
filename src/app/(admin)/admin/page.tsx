import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowRight,
  ClipboardList,
  FileText,
  Inbox,
  Package,
  ShieldCheck,
  Users,
} from "lucide-react";

import {
  buttonStyles,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui";
import { AdminPage } from "@/components/admin/admin-page";
import { AdminPageHeader } from "@/components/admin/page-header";
import { MetricCard } from "@/components/admin/metric-card";
import { prisma } from "@/server/db";
import { currentPermissions } from "@/server/permissions";
import { QUOTE_STATUSES } from "@/lib/quotes/status";

export const metadata: Metadata = {
  title: "Dashboard",
  robots: { index: false, follow: false },
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const OPEN_QUOTE_STATUSES = QUOTE_STATUSES.filter((status) => status.open).map(
  (status) => status.value,
);

/**
 * The day-to-day overview: new enquiries, open quotation requests and the
 * state of the catalogue and pages. Every figure is a count the database holds
 * now, each opens the list behind it, and each is shown only to someone who
 * may view that module.
 */
export default async function AdminDashboardPage() {
  const { staff, can } = await currentPermissions();

  // The overview needs Dashboard View; each figure also needs its own
  // module's View. Without Dashboard View the page is only a greeting.
  const showOverview = can("DASHBOARD", "VIEW");
  const show = {
    leads: showOverview && can("LEADS", "VIEW"),
    rfqs: showOverview && can("RFQ", "VIEW"),
    products: showOverview && can("PRODUCTS", "VIEW"),
    pages: showOverview && can("PAGES", "VIEW"),
    staff: showOverview && can("STAFF", "VIEW"),
    roles: showOverview && can("ROLES", "VIEW"),
  };

  const weekAgo = new Date(Date.now() - WEEK_MS);
  const none = Promise.resolve(0);

  const [newLeads, leadsThisWeek, openRfqs, publishedProducts, draftProducts, draftPages] =
    await Promise.all([
      show.leads
        ? prisma.lead.count({ where: { deletedAt: null, status: "NEW" } })
        : none,
      show.leads
        ? prisma.lead.count({
            where: { deletedAt: null, createdAt: { gte: weekAgo } },
          })
        : none,
      show.rfqs
        ? prisma.lead.count({
            where: {
              source: "RFQ",
              deletedAt: null,
              quote: { is: { status: { in: OPEN_QUOTE_STATUSES } } },
            },
          })
        : none,
      show.products
        ? prisma.product.count({
            where: { deletedAt: null, status: "PUBLISHED" },
          })
        : none,
      show.products
        ? prisma.product.count({ where: { deletedAt: null, status: "DRAFT" } })
        : none,
      show.pages
        ? prisma.page.count({ where: { deletedAt: null, status: "DRAFT" } })
        : none,
    ]);

  const anyMetric = show.leads || show.rfqs || show.products || show.pages;

  return (
    <AdminPage>
      <AdminPageHeader
        title={`Welcome, ${staff.name.split(" ")[0]}`}
        description="New enquiries, open quotation requests and the state of the catalogue. Each figure opens the list behind it."
      />

      {anyMetric ? (
        <section aria-labelledby="overview-heading" className="flex flex-col gap-4">
          <h2 id="overview-heading" className="sr-only">
            Overview
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {show.leads ? (
              <MetricCard
                label="New leads"
                value={newLeads}
                hint={`${leadsThisWeek} received in the last 7 days`}
                icon={Inbox}
                href="/admin/leads?status=NEW"
              />
            ) : null}
            {show.rfqs ? (
              <MetricCard
                label="Open quotation requests"
                value={openRfqs}
                hint="New, under review or quoted"
                icon={ClipboardList}
                href="/admin/rfqs"
              />
            ) : null}
            {show.products ? (
              <MetricCard
                label="Published products"
                value={publishedProducts}
                hint={`${draftProducts} in draft`}
                icon={Package}
                href="/admin/products"
              />
            ) : null}
            {show.pages ? (
              <MetricCard
                label="Draft pages"
                value={draftPages}
                hint="Not yet on the site"
                icon={FileText}
                href="/admin/pages"
              />
            ) : null}
          </div>
        </section>
      ) : null}

      {show.staff || show.roles ? (
        <section aria-labelledby="access-heading" className="flex flex-col gap-4">
          <h2 id="access-heading" className="text-h4 text-ink">
            Team and access
          </h2>
          <div className="grid gap-6 md:grid-cols-2">
            {show.staff ? (
              <Card interactive>
                <CardHeader>
                  <CardTitle as="h3">Staff</CardTitle>
                  <CardDescription>
                    Create accounts, assign roles, adjust individual permissions
                    and reset access.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Link
                    href="/admin/staff"
                    className={buttonStyles({ variant: "outline", size: "sm" })}
                  >
                    <Users aria-hidden="true" className="size-4" />
                    Manage staff
                    <ArrowRight aria-hidden="true" className="size-4" />
                  </Link>
                </CardContent>
              </Card>
            ) : null}

            {show.roles ? (
              <Card interactive>
                <CardHeader>
                  <CardTitle as="h3">Roles &amp; permissions</CardTitle>
                  <CardDescription>
                    Review what each role can do across every module of the
                    platform.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Link
                    href="/admin/roles"
                    className={buttonStyles({ variant: "outline", size: "sm" })}
                  >
                    <ShieldCheck aria-hidden="true" className="size-4" />
                    Manage roles
                    <ArrowRight aria-hidden="true" className="size-4" />
                  </Link>
                </CardContent>
              </Card>
            ) : null}
          </div>
        </section>
      ) : null}
    </AdminPage>
  );
}
