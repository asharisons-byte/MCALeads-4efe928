-- Migration 0011: Sprint 3 billing + onboarding (MCA-027 Stripe billing core;
-- later Sprint 3 batches append onboarding/metering sections to this file).
-- Prepared as file only; DO NOT APPLY without staging verification + user approval.
-- Apply BEFORE configuring STRIPE_WEBHOOK_SECRET in an environment, so webhook
-- deliveries land in billing_events instead of retrying against missing tables.
-- New tenant tables carry organization_id NOT NULL + FORCE RLS tenant_isolation
-- policy keyed on app.current_organization_id ('service' bypass for webhook
-- bookkeeping only; unset = fail closed), matching migrations 0008-0010.
--
-- Grandfathering: existing organisations keep plan_id/subscription_status
-- 'legacy' (full access, no subscription row) until they start a trial or
-- checkout. Nothing in this migration restricts existing orgs.

-- Denormalised plan state on organizations (subscriptions is source of truth)
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "plan_id" text NOT NULL DEFAULT 'legacy';
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "subscription_status" text NOT NULL DEFAULT 'legacy';
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "stripe_customer_id" text;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "trial_ends_at" timestamp;
CREATE INDEX IF NOT EXISTS "organizations_stripe_customer_idx"
  ON "organizations" ("stripe_customer_id");

-- One current subscription row per organisation
CREATE TABLE IF NOT EXISTS "subscriptions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "plan_id" text NOT NULL,
  "status" text NOT NULL DEFAULT 'incomplete',
  "stripe_customer_id" text,
  "stripe_subscription_id" text,
  "stripe_price_id" text,
  "current_period_start" timestamp,
  "current_period_end" timestamp,
  "trial_start" timestamp,
  "trial_end" timestamp,
  "cancel_at_period_end" boolean NOT NULL DEFAULT false,
  "canceled_at" timestamp,
  "past_due_since" timestamp,
  "dunning_attempts" integer NOT NULL DEFAULT 0,
  "last_payment_error" text,
  "last_stripe_event_created" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "subscriptions_organization_uniq"
  ON "subscriptions" ("organization_id");
CREATE UNIQUE INDEX IF NOT EXISTS "subscriptions_stripe_subscription_uniq"
  ON "subscriptions" ("stripe_subscription_id");
CREATE INDEX IF NOT EXISTS "subscriptions_stripe_customer_idx"
  ON "subscriptions" ("stripe_customer_id");

-- Durable Stripe webhook ledger (idempotency by Stripe event id)
CREATE TABLE IF NOT EXISTS "billing_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "stripe_event_id" text NOT NULL,
  "event_type" text NOT NULL,
  "status" text NOT NULL DEFAULT 'processing',
  "attempts" integer NOT NULL DEFAULT 1,
  "last_error" text,
  "payload" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  "processed_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "billing_events_stripe_event_uniq"
  ON "billing_events" ("stripe_event_id");
CREATE INDEX IF NOT EXISTS "billing_events_org_created_idx"
  ON "billing_events" ("organization_id", "created_at");

-- RLS backstop for the new tenant tables (same policy shape as 0008-0010)
ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subscriptions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "subscriptions";
CREATE POLICY "tenant_isolation" ON "subscriptions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "billing_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "billing_events";
CREATE POLICY "tenant_isolation" ON "billing_events"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-028: usage metering + caps (Sprint 3 batch 2, appended to 0011).
-- Period is the UTC calendar month (period_key 'YYYY-MM'); caps block
-- pre-action (no overage mode). Grandfathered legacy orgs are unlimited
-- and never read these tables in the cap check, so applying this file
-- late cannot lock existing orgs out; capped orgs fail closed if the
-- store is unreadable.
-- ---------------------------------------------------------------------------

-- One row per metered event. Idempotent recording: the partial unique
-- index collapses retries/duplicate callbacks keyed by source id
-- (provider message id, call control id, lead id, job id); a repeat
-- report may only raise quantity (AI call start 0 minutes -> real
-- duration on completion), never lower it.
CREATE TABLE IF NOT EXISTS "usage_records" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "metric" text NOT NULL,
  "quantity" numeric(14, 3) NOT NULL DEFAULT 0,
  "period_key" text NOT NULL,
  "source_type" text,
  "source_id" text,
  "idempotency_key" text,
  "metadata" jsonb,
  "occurred_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "usage_records_org_metric_idem_uniq"
  ON "usage_records" ("organization_id", "metric", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "usage_records_org_period_metric_idx"
  ON "usage_records" ("organization_id", "period_key", "metric");

-- First crossing of 80% / 100% of a plan cap, once per org/metric/
-- period/threshold. Alert rows + audit entries + API flags only; no
-- email is sent (the app has no email send handler yet).
CREATE TABLE IF NOT EXISTS "usage_alerts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "metric" text NOT NULL,
  "period_key" text NOT NULL,
  "threshold_percent" integer NOT NULL,
  "used" numeric(14, 3) NOT NULL,
  "cap" numeric(14, 3) NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "usage_alerts_org_metric_period_threshold_uniq"
  ON "usage_alerts" ("organization_id", "metric", "period_key", "threshold_percent");

ALTER TABLE "usage_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "usage_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "usage_records";
CREATE POLICY "tenant_isolation" ON "usage_records"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "usage_alerts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "usage_alerts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "usage_alerts";
CREATE POLICY "tenant_isolation" ON "usage_alerts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-029: self-serve signup + org provisioning (Sprint 3 batch 3,
-- appended to 0011). One onboarding_state row per organisation created
-- through self-serve signup (legacy/invited orgs may have none; the API
-- then reports auto-detected steps without persisting until a PATCH).
-- Signup is atomic in service RLS context: organisation + admin user +
-- local trial subscription + onboarding_state commit or roll back
-- together, so a new org can never land on the grandfathered legacy
-- plan by accident. Apply this file BEFORE enabling self-serve signup
-- in an environment; until then POST /api/onboarding/signup fails
-- closed (503) and creates nothing.
--
-- Sample mode is a flag + labelling only: no sample rows are seeded
-- (fake seed data contaminated this app before), so sample data can
-- never mix into real metrics. sample_data_status stays 'none' until a
-- future explicitly-labelled, deletable seeding feature exists.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "onboarding_state" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "created_by_user_id" integer REFERENCES "users"("id"),
  "steps" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "sample_mode" boolean NOT NULL DEFAULT false,
  "sample_data_status" text NOT NULL DEFAULT 'none',
  "dismissed_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "onboarding_state_organization_uniq"
  ON "onboarding_state" ("organization_id");
CREATE INDEX IF NOT EXISTS "onboarding_state_created_by_idx"
  ON "onboarding_state" ("created_by_user_id");

ALTER TABLE "onboarding_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "onboarding_state" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "onboarding_state";
CREATE POLICY "tenant_isolation" ON "onboarding_state"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-030: sender/domain setup wizard (Sprint 3 batch 4, appended to
-- 0011). Sender verification status changes are admin-attested (this
-- app makes no provider verification call): proof_reference +
-- attested_by/at + evidence_note record who attested what, on what
-- evidence. domain_identities holds SPF/DKIM/DMARC checklist state;
-- 'verified' comes from a live DNS TXT check (verification_method
-- 'dns') or admin attestation with evidence ('attestation', record
-- statuses 'attested'). No email sending is wired to this table.
-- Apply this file BEFORE using /api/senders mutations, /api/domains or
-- the wizard in an environment; until then they fail closed (503).
-- ---------------------------------------------------------------------------

ALTER TABLE "sender_identities" ADD COLUMN IF NOT EXISTS "proof_reference" text;
ALTER TABLE "sender_identities" ADD COLUMN IF NOT EXISTS "attested_by" text;
ALTER TABLE "sender_identities" ADD COLUMN IF NOT EXISTS "attested_at" timestamp;
ALTER TABLE "sender_identities" ADD COLUMN IF NOT EXISTS "evidence_note" text;

CREATE TABLE IF NOT EXISTS "domain_identities" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "domain" text NOT NULL,
  "status" text NOT NULL DEFAULT 'unverified',
  "dkim_selector" text,
  "spf_status" text NOT NULL DEFAULT 'unknown',
  "dkim_status" text NOT NULL DEFAULT 'unknown',
  "dmarc_status" text NOT NULL DEFAULT 'unknown',
  "spf_record" text,
  "dkim_record" text,
  "dmarc_record" text,
  "verification_method" text,
  "evidence_note" text,
  "attested_by" text,
  "attested_at" timestamp,
  "last_checked_at" timestamp,
  "verified_at" timestamp,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "domain_identities_org_domain_uniq"
  ON "domain_identities" ("organization_id", "domain");

ALTER TABLE "domain_identities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "domain_identities" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "domain_identities";
CREATE POLICY "tenant_isolation" ON "domain_identities"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-053: team members / roles / permissions (Sprint 3 batch 5,
-- appended to 0011). No new tenant table: invites already live on the
-- users table (status='invited', SHA-256 invite_token hash +
-- invite_expires_at, claimed via the verified-email invite flow), and
-- the permission matrix is code (src/utils/permissions.ts), not data.
-- The only schema change is users.deactivated_at, stamped when a
-- member is removed (soft-deactivate: status='suspended' blocks login
-- via requireActiveUser; the row and its history are kept). Removed
-- and suspended members and expired invites do not consume a plan
-- seat; active members + unexpired pending invites do.
-- users already carries the tenant_isolation FORCE RLS policy from
-- migration 0008, so no policy change is needed here. Team code
-- tolerates this column being absent (pre-migration reads/writes fall
-- back to status-only), so applying 0011 late cannot lock a legacy
-- org out of team management; seat caps still only bind orgs with a
-- subscription row (grandfathered legacy orgs are unlimited).
-- ---------------------------------------------------------------------------

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "deactivated_at" timestamp;
CREATE INDEX IF NOT EXISTS "users_organization_status_idx"
  ON "users" ("organization_id", "status");
