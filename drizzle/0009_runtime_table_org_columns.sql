-- Staging follow-up: tables whose organization_id came from runtime DDL
-- (not present in schema-only copy) + legacy call tables + organizations RLS.
ALTER TABLE "sms_opt_outs" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "sms_conversation_analyses" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "inbound_calls" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "outbound_calls" ADD COLUMN IF NOT EXISTS "organization_id" integer;

ALTER TABLE "sms_opt_outs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_opt_outs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_opt_outs";
CREATE POLICY "tenant_isolation" ON "sms_opt_outs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id" IS NULL
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id" IS NULL
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sms_conversation_analyses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_conversation_analyses" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_conversation_analyses";
CREATE POLICY "tenant_isolation" ON "sms_conversation_analyses"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));

ALTER TABLE "inbound_calls" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbound_calls" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "inbound_calls";
CREATE POLICY "tenant_isolation" ON "inbound_calls"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));

ALTER TABLE "outbound_calls" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "outbound_calls" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "outbound_calls";
CREATE POLICY "tenant_isolation" ON "outbound_calls"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));

ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "organizations";
CREATE POLICY "tenant_isolation" ON "organizations"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "id"::text = current_setting('app.current_organization_id', true));
