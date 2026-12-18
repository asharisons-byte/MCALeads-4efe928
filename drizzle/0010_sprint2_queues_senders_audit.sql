-- Migration 0010: Sprint 2 reliability + compliance (MCA-010/013/014/017/018/019/020)
-- Prepared as file only; DO NOT APPLY without staging verification + user approval.
-- New tenant tables carry organization_id NOT NULL + FORCE RLS tenant_isolation
-- policy keyed on app.current_organization_id ('service' bypass for worker/webhook
-- bookkeeping only; unset = fail closed), matching migrations 0008/0009.

CREATE TABLE IF NOT EXISTS "outbound_jobs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "job_type" text NOT NULL,
  "status" text NOT NULL DEFAULT 'PENDING',
  "campaign_id" text,
  "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
  "idempotency_key" text NOT NULL,
  "payload" jsonb NOT NULL,
  "result" jsonb,
  "provider_ref" text,
  "attempts" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 3,
  "priority" integer NOT NULL DEFAULT 0,
  "run_after" timestamp NOT NULL DEFAULT now(),
  "locked_at" timestamp,
  "locked_by" text,
  "last_error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  "completed_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "outbound_jobs_org_idempotency_uniq"
  ON "outbound_jobs" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "outbound_jobs_claim_idx"
  ON "outbound_jobs" ("status", "run_after", "priority");
CREATE INDEX IF NOT EXISTS "outbound_jobs_campaign_idx"
  ON "outbound_jobs" ("organization_id", "campaign_id");

CREATE TABLE IF NOT EXISTS "sender_identities" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "phone_e164" text NOT NULL,
  "sender_type" text NOT NULL,
  "channel" text NOT NULL DEFAULT 'sms',
  "verification_status" text NOT NULL DEFAULT 'unverified',
  "provider" text NOT NULL DEFAULT 'Telnyx',
  "messaging_profile_id" text,
  "brand_id" text,
  "campaign_id" text,
  "verified_at" timestamp,
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "sender_identities_org_phone_channel_uniq"
  ON "sender_identities" ("organization_id", "phone_e164", "channel");

CREATE TABLE IF NOT EXISTS "ai_call_attempts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
  "phone_e164" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "status" text NOT NULL DEFAULT 'RESERVED',
  "provider_call_id" text,
  "hangup_requested_at" timestamp,
  "last_error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  "resolved_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "ai_call_attempts_org_idempotency_uniq"
  ON "ai_call_attempts" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "ai_call_attempts_phone_status_idx"
  ON "ai_call_attempts" ("organization_id", "phone_e164", "status");

-- MCA-020: durable webhook processing (queue before 200, retry, DLQ, replay)
ALTER TABLE "webhook_events" ADD COLUMN IF NOT EXISTS "attempts" integer NOT NULL DEFAULT 0;
ALTER TABLE "webhook_events" ADD COLUMN IF NOT EXISTS "last_error" text;
ALTER TABLE "webhook_events" ADD COLUMN IF NOT EXISTS "next_retry_at" timestamp;
ALTER TABLE "webhook_events" ADD COLUMN IF NOT EXISTS "locked_at" timestamp;

-- MCA-010: audit log actor/outcome detail
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "actor_email" text;
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "actor_role" text;
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "outcome" text NOT NULL DEFAULT 'success';
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "reason" text;
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "user_agent" text;
CREATE INDEX IF NOT EXISTS "audit_logs_org_created_idx"
  ON "audit_logs" ("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "audit_logs_org_action_idx"
  ON "audit_logs" ("organization_id", "action");

-- RLS backstop for the new tenant tables (same policy shape as 0008/0009)
ALTER TABLE "outbound_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "outbound_jobs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "outbound_jobs";
CREATE POLICY "tenant_isolation" ON "outbound_jobs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sender_identities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sender_identities" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sender_identities";
CREATE POLICY "tenant_isolation" ON "sender_identities"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "ai_call_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_call_attempts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_call_attempts";
CREATE POLICY "tenant_isolation" ON "ai_call_attempts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
