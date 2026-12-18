-- Migration 0007: organisation_id completion (Sprint 1 P0 batch 6, MCA-002)
-- Forward-only, idempotent. Prepared as file only; apply on staging first.
-- Backfill strategy: derive from parent lead/client/task/user where possible;
-- legacy remainder explicitly assigned to organisation 1 (the pre-multi-tenant
-- MCA organisation) and documented here. sms_messages/automation_runs/
-- webhook_events/system_errors/background_jobs stay NULLABLE: unlinked
-- inbound SMS and pre-routing/platform rows have no tenant yet and are
-- gated to legacy org 1 / service context in application code + RLS (0008).
-- users/sms_opt_outs/contact_consents/sms_conversation_analyses also stay
-- nullable by design (invite/no-org fail-closed auth; legacy global
-- suppression; legacy unlinked analyses).

-- 1. Add organisation columns

ALTER TABLE "lead_details" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_audits" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_scores" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "google_business_profiles" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "website_audits" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "technology_audits" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "advertising_audits" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_opportunities" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "ai_content" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "ai_pitches" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "email_messages" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "email_threads" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_status_history" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_score_factors" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "call_transcripts" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "call_summaries" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "sms_read_states" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_services" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_contracts" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_health_scores" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_renewals" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_portal_users" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_requests" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "client_approvals" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "proposals" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "ai_outputs" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "ai_approvals" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "ai_feedback" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "agency_settings" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_dedup_backups" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "lead_dedup_dismissals" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "sms_messages" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "automation_runs" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "webhook_events" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "system_errors" ADD COLUMN IF NOT EXISTS "organization_id" integer;
ALTER TABLE "background_jobs" ADD COLUMN IF NOT EXISTS "organization_id" integer;

-- 2. Backfill from parents

UPDATE "lead_details" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "lead_audits" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "lead_scores" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "google_business_profiles" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "website_audits" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "technology_audits" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "advertising_audits" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "lead_opportunities" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "ai_content" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "ai_pitches" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "email_messages" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "email_threads" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "calls" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "lead_status_history" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "lead_score_factors" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "lead_scores" s JOIN "leads" l ON l."id" = s."lead_id" WHERE c."lead_score_id" = s."id" AND c."organization_id" IS NULL;
UPDATE "call_transcripts" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "calls" k JOIN "leads" l ON l."id" = k."lead_id" WHERE c."call_id" = k."id" AND c."organization_id" IS NULL;
UPDATE "call_summaries" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "calls" k JOIN "leads" l ON l."id" = k."lead_id" WHERE c."call_id" = k."id" AND c."organization_id" IS NULL;
UPDATE "sms_messages" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;
UPDATE "sms_read_states" c SET "organization_id" = COALESCE(u."organization_id", 1) FROM "users" u WHERE c."user_id" = u."id" AND c."organization_id" IS NULL;
UPDATE "client_services" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_contracts" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_health_scores" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_renewals" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_portal_users" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_requests" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "client_approvals" c SET "organization_id" = COALESCE(cl."organization_id", 1) FROM "clients" cl WHERE c."client_id" = cl."id" AND c."organization_id" IS NULL;
UPDATE "proposals" c SET "organization_id" = COALESCE(l."organization_id", cl."organization_id", 1) FROM "proposals" p LEFT JOIN "leads" l ON l."id" = p."lead_id" LEFT JOIN "clients" cl ON cl."id" = p."client_id" WHERE c."id" = p."id" AND c."organization_id" IS NULL;
UPDATE "ai_outputs" c SET "organization_id" = COALESCE(t."organization_id", a."organization_id", 1) FROM "ai_outputs" o LEFT JOIN "ai_tasks" t ON t."id" = o."task_id" LEFT JOIN "ai_agents" a ON a."id" = o."agent_id" WHERE c."id" = o."id" AND c."organization_id" IS NULL;
UPDATE "ai_approvals" c SET "organization_id" = COALESCE(t."organization_id", 1) FROM "ai_tasks" t WHERE c."task_id" = t."id" AND c."organization_id" IS NULL;
UPDATE "ai_feedback" c SET "organization_id" = COALESCE(t."organization_id", u."organization_id", 1) FROM "ai_feedback" f LEFT JOIN "ai_outputs" o ON o."id" = f."ai_output_id" LEFT JOIN "ai_tasks" t ON t."id" = o."task_id" LEFT JOIN "users" u ON u."id" = f."user_id" WHERE c."id" = f."id" AND c."organization_id" IS NULL;
UPDATE "user_roles" c SET "organization_id" = COALESCE(u."organization_id", 1) FROM "users" u WHERE c."user_id" = u."id" AND c."organization_id" IS NULL;
UPDATE "sms_send_attempts" c SET "organization_id" = COALESCE(l."organization_id", 1) FROM "leads" l WHERE c."lead_id" = l."id" AND c."organization_id" IS NULL;

-- 3. Legacy remainder -> organisation 1 (explicit, documented)

UPDATE "lead_details" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_audits" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_scores" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "google_business_profiles" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "website_audits" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "technology_audits" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "advertising_audits" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_opportunities" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_content" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_pitches" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "email_messages" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "email_threads" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "calls" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_status_history" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_score_factors" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "call_transcripts" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "call_summaries" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "sms_read_states" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_services" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_contracts" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_health_scores" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_renewals" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_portal_users" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_requests" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "client_approvals" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "proposals" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_outputs" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_approvals" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_feedback" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "agency_settings" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_dedup_backups" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "lead_dedup_dismissals" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "user_roles" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "leads" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "crm_notes" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "activities" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "tasks" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "clients" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "revenue_records" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "agency_services" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_agents" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "ai_tasks" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "documents" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "notifications" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "integrations" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "organization_settings" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "audit_logs" SET "organization_id" = 1 WHERE "organization_id" IS NULL;
UPDATE "sms_send_attempts" SET "organization_id" = 1 WHERE "organization_id" IS NULL;

ALTER TABLE "sms_send_attempts" ALTER COLUMN "organization_id" DROP DEFAULT;

-- 4. NOT NULL where safe

ALTER TABLE "lead_details" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_audits" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_scores" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "google_business_profiles" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "website_audits" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "technology_audits" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "advertising_audits" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_opportunities" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_content" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_pitches" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "email_messages" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "email_threads" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "calls" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_status_history" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_score_factors" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "call_transcripts" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "call_summaries" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "sms_read_states" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_services" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_contracts" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_health_scores" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_renewals" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_portal_users" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_requests" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "client_approvals" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "proposals" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_outputs" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_approvals" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_feedback" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "agency_settings" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_dedup_backups" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "lead_dedup_dismissals" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "user_roles" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "leads" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "crm_notes" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "activities" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "tasks" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "clients" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "revenue_records" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "agency_services" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_agents" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "ai_tasks" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "documents" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "notifications" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "integrations" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "organization_settings" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "audit_logs" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "sms_send_attempts" ALTER COLUMN "organization_id" SET NOT NULL;

-- 5. Foreign keys to organizations (idempotent)

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_details_organization_id_fk') THEN
    ALTER TABLE "lead_details" ADD CONSTRAINT "lead_details_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_audits_organization_id_fk') THEN
    ALTER TABLE "lead_audits" ADD CONSTRAINT "lead_audits_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_scores_organization_id_fk') THEN
    ALTER TABLE "lead_scores" ADD CONSTRAINT "lead_scores_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'google_business_profiles_organization_id_fk') THEN
    ALTER TABLE "google_business_profiles" ADD CONSTRAINT "google_business_profiles_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'website_audits_organization_id_fk') THEN
    ALTER TABLE "website_audits" ADD CONSTRAINT "website_audits_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'technology_audits_organization_id_fk') THEN
    ALTER TABLE "technology_audits" ADD CONSTRAINT "technology_audits_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'advertising_audits_organization_id_fk') THEN
    ALTER TABLE "advertising_audits" ADD CONSTRAINT "advertising_audits_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_opportunities_organization_id_fk') THEN
    ALTER TABLE "lead_opportunities" ADD CONSTRAINT "lead_opportunities_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_content_organization_id_fk') THEN
    ALTER TABLE "ai_content" ADD CONSTRAINT "ai_content_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_pitches_organization_id_fk') THEN
    ALTER TABLE "ai_pitches" ADD CONSTRAINT "ai_pitches_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_messages_organization_id_fk') THEN
    ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'email_threads_organization_id_fk') THEN
    ALTER TABLE "email_threads" ADD CONSTRAINT "email_threads_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'calls_organization_id_fk') THEN
    ALTER TABLE "calls" ADD CONSTRAINT "calls_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_status_history_organization_id_fk') THEN
    ALTER TABLE "lead_status_history" ADD CONSTRAINT "lead_status_history_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_score_factors_organization_id_fk') THEN
    ALTER TABLE "lead_score_factors" ADD CONSTRAINT "lead_score_factors_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'call_transcripts_organization_id_fk') THEN
    ALTER TABLE "call_transcripts" ADD CONSTRAINT "call_transcripts_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'call_summaries_organization_id_fk') THEN
    ALTER TABLE "call_summaries" ADD CONSTRAINT "call_summaries_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sms_read_states_organization_id_fk') THEN
    ALTER TABLE "sms_read_states" ADD CONSTRAINT "sms_read_states_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_services_organization_id_fk') THEN
    ALTER TABLE "client_services" ADD CONSTRAINT "client_services_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_contracts_organization_id_fk') THEN
    ALTER TABLE "client_contracts" ADD CONSTRAINT "client_contracts_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_health_scores_organization_id_fk') THEN
    ALTER TABLE "client_health_scores" ADD CONSTRAINT "client_health_scores_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_renewals_organization_id_fk') THEN
    ALTER TABLE "client_renewals" ADD CONSTRAINT "client_renewals_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_portal_users_organization_id_fk') THEN
    ALTER TABLE "client_portal_users" ADD CONSTRAINT "client_portal_users_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_requests_organization_id_fk') THEN
    ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_approvals_organization_id_fk') THEN
    ALTER TABLE "client_approvals" ADD CONSTRAINT "client_approvals_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proposals_organization_id_fk') THEN
    ALTER TABLE "proposals" ADD CONSTRAINT "proposals_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_outputs_organization_id_fk') THEN
    ALTER TABLE "ai_outputs" ADD CONSTRAINT "ai_outputs_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_approvals_organization_id_fk') THEN
    ALTER TABLE "ai_approvals" ADD CONSTRAINT "ai_approvals_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_feedback_organization_id_fk') THEN
    ALTER TABLE "ai_feedback" ADD CONSTRAINT "ai_feedback_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agency_settings_organization_id_fk') THEN
    ALTER TABLE "agency_settings" ADD CONSTRAINT "agency_settings_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_dedup_backups_organization_id_fk') THEN
    ALTER TABLE "lead_dedup_backups" ADD CONSTRAINT "lead_dedup_backups_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lead_dedup_dismissals_organization_id_fk') THEN
    ALTER TABLE "lead_dedup_dismissals" ADD CONSTRAINT "lead_dedup_dismissals_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sms_messages_organization_id_fk') THEN
    ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_runs_organization_id_fk') THEN
    ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'webhook_events_organization_id_fk') THEN
    ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'system_errors_organization_id_fk') THEN
    ALTER TABLE "system_errors" ADD CONSTRAINT "system_errors_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'background_jobs_organization_id_fk') THEN
    ALTER TABLE "background_jobs" ADD CONSTRAINT "background_jobs_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sms_send_attempts_organization_id_fk') THEN
    ALTER TABLE "sms_send_attempts" ADD CONSTRAINT "sms_send_attempts_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sms_opt_outs_organization_id_fk') THEN
    ALTER TABLE "sms_opt_outs" ADD CONSTRAINT "sms_opt_outs_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_consents_organization_id_fk') THEN
    ALTER TABLE "contact_consents" ADD CONSTRAINT "contact_consents_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sms_conversation_analyses_organization_id_fk') THEN
    ALTER TABLE "sms_conversation_analyses" ADD CONSTRAINT "sms_conversation_analyses_organization_id_fk"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
  END IF;
END $$;

-- 6. Organisation indexes

CREATE INDEX IF NOT EXISTS "lead_details_organization_id_idx" ON "lead_details" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_audits_organization_id_idx" ON "lead_audits" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_scores_organization_id_idx" ON "lead_scores" ("organization_id");
CREATE INDEX IF NOT EXISTS "google_business_profiles_organization_id_idx" ON "google_business_profiles" ("organization_id");
CREATE INDEX IF NOT EXISTS "website_audits_organization_id_idx" ON "website_audits" ("organization_id");
CREATE INDEX IF NOT EXISTS "technology_audits_organization_id_idx" ON "technology_audits" ("organization_id");
CREATE INDEX IF NOT EXISTS "advertising_audits_organization_id_idx" ON "advertising_audits" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_opportunities_organization_id_idx" ON "lead_opportunities" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_content_organization_id_idx" ON "ai_content" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_pitches_organization_id_idx" ON "ai_pitches" ("organization_id");
CREATE INDEX IF NOT EXISTS "email_messages_organization_id_idx" ON "email_messages" ("organization_id");
CREATE INDEX IF NOT EXISTS "email_threads_organization_id_idx" ON "email_threads" ("organization_id");
CREATE INDEX IF NOT EXISTS "calls_organization_id_idx" ON "calls" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_status_history_organization_id_idx" ON "lead_status_history" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_score_factors_organization_id_idx" ON "lead_score_factors" ("organization_id");
CREATE INDEX IF NOT EXISTS "call_transcripts_organization_id_idx" ON "call_transcripts" ("organization_id");
CREATE INDEX IF NOT EXISTS "call_summaries_organization_id_idx" ON "call_summaries" ("organization_id");
CREATE INDEX IF NOT EXISTS "sms_read_states_organization_id_idx" ON "sms_read_states" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_services_organization_id_idx" ON "client_services" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_contracts_organization_id_idx" ON "client_contracts" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_health_scores_organization_id_idx" ON "client_health_scores" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_renewals_organization_id_idx" ON "client_renewals" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_portal_users_organization_id_idx" ON "client_portal_users" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_requests_organization_id_idx" ON "client_requests" ("organization_id");
CREATE INDEX IF NOT EXISTS "client_approvals_organization_id_idx" ON "client_approvals" ("organization_id");
CREATE INDEX IF NOT EXISTS "proposals_organization_id_idx" ON "proposals" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_outputs_organization_id_idx" ON "ai_outputs" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_approvals_organization_id_idx" ON "ai_approvals" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_feedback_organization_id_idx" ON "ai_feedback" ("organization_id");
CREATE INDEX IF NOT EXISTS "agency_settings_organization_id_idx" ON "agency_settings" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_dedup_backups_organization_id_idx" ON "lead_dedup_backups" ("organization_id");
CREATE INDEX IF NOT EXISTS "lead_dedup_dismissals_organization_id_idx" ON "lead_dedup_dismissals" ("organization_id");
CREATE INDEX IF NOT EXISTS "sms_messages_organization_id_idx" ON "sms_messages" ("organization_id");
CREATE INDEX IF NOT EXISTS "automation_runs_organization_id_idx" ON "automation_runs" ("organization_id");
CREATE INDEX IF NOT EXISTS "webhook_events_organization_id_idx" ON "webhook_events" ("organization_id");
CREATE INDEX IF NOT EXISTS "system_errors_organization_id_idx" ON "system_errors" ("organization_id");
CREATE INDEX IF NOT EXISTS "background_jobs_organization_id_idx" ON "background_jobs" ("organization_id");
CREATE INDEX IF NOT EXISTS "user_roles_organization_id_idx" ON "user_roles" ("organization_id");
CREATE INDEX IF NOT EXISTS "leads_organization_id_idx" ON "leads" ("organization_id");
CREATE INDEX IF NOT EXISTS "crm_notes_organization_id_idx" ON "crm_notes" ("organization_id");
CREATE INDEX IF NOT EXISTS "activities_organization_id_idx" ON "activities" ("organization_id");
CREATE INDEX IF NOT EXISTS "tasks_organization_id_idx" ON "tasks" ("organization_id");
CREATE INDEX IF NOT EXISTS "clients_organization_id_idx" ON "clients" ("organization_id");
CREATE INDEX IF NOT EXISTS "revenue_records_organization_id_idx" ON "revenue_records" ("organization_id");
CREATE INDEX IF NOT EXISTS "agency_services_organization_id_idx" ON "agency_services" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_agents_organization_id_idx" ON "ai_agents" ("organization_id");
CREATE INDEX IF NOT EXISTS "ai_tasks_organization_id_idx" ON "ai_tasks" ("organization_id");
CREATE INDEX IF NOT EXISTS "documents_organization_id_idx" ON "documents" ("organization_id");
CREATE INDEX IF NOT EXISTS "notifications_organization_id_idx" ON "notifications" ("organization_id");
CREATE INDEX IF NOT EXISTS "integrations_organization_id_idx" ON "integrations" ("organization_id");
CREATE INDEX IF NOT EXISTS "organization_settings_organization_id_idx" ON "organization_settings" ("organization_id");
CREATE INDEX IF NOT EXISTS "audit_logs_organization_id_idx" ON "audit_logs" ("organization_id");
CREATE INDEX IF NOT EXISTS "sms_send_attempts_organization_id_idx" ON "sms_send_attempts" ("organization_id");
