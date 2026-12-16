-- Lets an administrator turn two-factor authentication off per staff account.
ALTER TABLE "Staff" ADD COLUMN "twoFactorExempt" BOOLEAN NOT NULL DEFAULT false;
