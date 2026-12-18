-- Migration 0008: Postgres RLS backstop (Sprint 1 P0 batch 6, MCA-005)
-- Prepared as file only; STAGING VERIFICATION REQUIRED before production.
-- Policies key on app.current_organization_id:
--   '<positive int>' = that tenant only; 'service' = webhook/service bypass
--   (only after routing, or pre-routing bookkeeping); unset = fail closed.
-- FORCE ROW LEVEL SECURITY so the table-owner app role is also constrained.
-- Global reference tables (roles, permissions, role_permissions) have no RLS.
-- organizations: a tenant sees only its own row; service sees all.

ALTER TABLE "lead_details" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_details" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_details";
CREATE POLICY "tenant_isolation" ON "lead_details"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_audits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_audits";
CREATE POLICY "tenant_isolation" ON "lead_audits"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_scores" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_scores" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_scores";
CREATE POLICY "tenant_isolation" ON "lead_scores"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "google_business_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "google_business_profiles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "google_business_profiles";
CREATE POLICY "tenant_isolation" ON "google_business_profiles"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "website_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "website_audits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "website_audits";
CREATE POLICY "tenant_isolation" ON "website_audits"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "technology_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "technology_audits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "technology_audits";
CREATE POLICY "tenant_isolation" ON "technology_audits"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "advertising_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "advertising_audits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "advertising_audits";
CREATE POLICY "tenant_isolation" ON "advertising_audits"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_opportunities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_opportunities" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_opportunities";
CREATE POLICY "tenant_isolation" ON "lead_opportunities"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_content" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_content" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_content";
CREATE POLICY "tenant_isolation" ON "ai_content"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_pitches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_pitches" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_pitches";
CREATE POLICY "tenant_isolation" ON "ai_pitches"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "email_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "email_messages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "email_messages";
CREATE POLICY "tenant_isolation" ON "email_messages"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "email_threads" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "email_threads" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "email_threads";
CREATE POLICY "tenant_isolation" ON "email_threads"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "calls" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "calls" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "calls";
CREATE POLICY "tenant_isolation" ON "calls"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_status_history" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_status_history" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_status_history";
CREATE POLICY "tenant_isolation" ON "lead_status_history"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_score_factors" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_score_factors" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_score_factors";
CREATE POLICY "tenant_isolation" ON "lead_score_factors"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "call_transcripts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_transcripts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_transcripts";
CREATE POLICY "tenant_isolation" ON "call_transcripts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "call_summaries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_summaries" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_summaries";
CREATE POLICY "tenant_isolation" ON "call_summaries"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "sms_read_states" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_read_states" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_read_states";
CREATE POLICY "tenant_isolation" ON "sms_read_states"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_services" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_services" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_services";
CREATE POLICY "tenant_isolation" ON "client_services"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_contracts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_contracts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_contracts";
CREATE POLICY "tenant_isolation" ON "client_contracts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_health_scores" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_health_scores" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_health_scores";
CREATE POLICY "tenant_isolation" ON "client_health_scores"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_renewals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_renewals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_renewals";
CREATE POLICY "tenant_isolation" ON "client_renewals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_portal_users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_portal_users" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_portal_users";
CREATE POLICY "tenant_isolation" ON "client_portal_users"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_requests";
CREATE POLICY "tenant_isolation" ON "client_requests"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "client_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_approvals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "client_approvals";
CREATE POLICY "tenant_isolation" ON "client_approvals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "proposals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "proposals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "proposals";
CREATE POLICY "tenant_isolation" ON "proposals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_outputs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_outputs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_outputs";
CREATE POLICY "tenant_isolation" ON "ai_outputs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_approvals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_approvals";
CREATE POLICY "tenant_isolation" ON "ai_approvals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_feedback" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_feedback" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_feedback";
CREATE POLICY "tenant_isolation" ON "ai_feedback"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "agency_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agency_settings" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agency_settings";
CREATE POLICY "tenant_isolation" ON "agency_settings"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_dedup_backups" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_dedup_backups" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_dedup_backups";
CREATE POLICY "tenant_isolation" ON "lead_dedup_backups"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "lead_dedup_dismissals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_dedup_dismissals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_dedup_dismissals";
CREATE POLICY "tenant_isolation" ON "lead_dedup_dismissals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "user_roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "user_roles";
CREATE POLICY "tenant_isolation" ON "user_roles"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "leads" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "leads" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "leads";
CREATE POLICY "tenant_isolation" ON "leads"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "crm_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "crm_notes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "crm_notes";
CREATE POLICY "tenant_isolation" ON "crm_notes"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "activities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "activities" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "activities";
CREATE POLICY "tenant_isolation" ON "activities"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tasks" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "tasks";
CREATE POLICY "tenant_isolation" ON "tasks"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "clients" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "clients" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "clients";
CREATE POLICY "tenant_isolation" ON "clients"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "revenue_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "revenue_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "revenue_records";
CREATE POLICY "tenant_isolation" ON "revenue_records"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "agency_services" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agency_services" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agency_services";
CREATE POLICY "tenant_isolation" ON "agency_services"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_agents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_agents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_agents";
CREATE POLICY "tenant_isolation" ON "ai_agents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "ai_tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_tasks" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_tasks";
CREATE POLICY "tenant_isolation" ON "ai_tasks"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "documents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "documents";
CREATE POLICY "tenant_isolation" ON "documents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notifications" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "notifications";
CREATE POLICY "tenant_isolation" ON "notifications"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "integrations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "integrations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "integrations";
CREATE POLICY "tenant_isolation" ON "integrations"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "organization_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organization_settings" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "organization_settings";
CREATE POLICY "tenant_isolation" ON "organization_settings"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "audit_logs";
CREATE POLICY "tenant_isolation" ON "audit_logs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "sms_send_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_send_attempts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_send_attempts";
CREATE POLICY "tenant_isolation" ON "sms_send_attempts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
ALTER TABLE "sms_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_messages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_messages";
CREATE POLICY "tenant_isolation" ON "sms_messages"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "automation_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "automation_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "automation_runs";
CREATE POLICY "tenant_isolation" ON "automation_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "webhook_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "webhook_events";
CREATE POLICY "tenant_isolation" ON "webhook_events"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "system_errors" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "system_errors" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "system_errors";
CREATE POLICY "tenant_isolation" ON "system_errors"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "background_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "background_jobs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "background_jobs";
CREATE POLICY "tenant_isolation" ON "background_jobs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "users";
CREATE POLICY "tenant_isolation" ON "users"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "sms_opt_outs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sms_opt_outs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sms_opt_outs";
CREATE POLICY "tenant_isolation" ON "sms_opt_outs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
ALTER TABLE "contact_consents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "contact_consents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "contact_consents";
CREATE POLICY "tenant_isolation" ON "contact_consents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR ("organization_id" IS NOT NULL
          AND "organization_id"::text = current_setting('app.current_organization_id', true)));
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
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "organizations";
CREATE POLICY "tenant_isolation" ON "organizations"
  USING (
    current_setting('app.current_organization_id', true) = 'service'
    OR "id"::text = current_setting('app.current_organization_id', true)
  )
  WITH CHECK (
    current_setting('app.current_organization_id', true) = 'service'
    OR "id"::text = current_setting('app.current_organization_id', true)
  );
