-- Migration 0012: Sprint 4 lead management (MCA-031 custom fields / tags /
-- segments / smart lists; MCA-032 multiple pipelines / stages / SLA /
-- assignment rules; MCA-033 async import + verification/enrichment;
-- MCA-034 duplicate merge records). Later Sprint 4 batches append
-- sections to this file.
-- Prepared as file only; DO NOT APPLY without staging verification + user
-- approval. Additive only and idempotent (IF NOT EXISTS throughout), so
-- re-running the whole file is safe.
--
-- Every new tenant table carries organization_id NOT NULL + FORCE RLS
-- tenant_isolation policy keyed on app.current_organization_id ('service'
-- bypass for service bookkeeping only; unset = fail closed), matching
-- migrations 0008-0011. App-level organisation filtering remains primary.
--
-- Existing behaviour preserved: leads.lead_status stays the stage of record
-- for the default pipeline (seeded lazily per org by the app, stages mirror
-- the pre-Sprint-4 stage names in legacy_stage_name). Non-default pipeline
-- assignments live only in lead_pipeline_assignments and never rewrite
-- lead_status. A lead with no assignment row is implicitly in the default
-- pipeline at the stage matching its lead_status. Nothing here backfills
-- or restricts existing rows; pre-migration the API reads degrade to
-- empty/virtual-default with storeAvailable=false and mutations fail
-- closed (503 LEAD_MANAGEMENT_STORE_UNAVAILABLE).

-- ---------------------------------------------------------------------------
-- MCA-031: tenant-defined custom fields + values
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "custom_field_definitions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "key" text NOT NULL,
  "label" text NOT NULL,
  "field_type" text NOT NULL DEFAULT 'text',
  "options" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "is_required" boolean NOT NULL DEFAULT false,
  "help_text" text,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "custom_field_definitions_org_key_uniq"
  ON "custom_field_definitions" ("organization_id", "key");
CREATE INDEX IF NOT EXISTS "custom_field_definitions_org_sort_idx"
  ON "custom_field_definitions" ("organization_id", "sort_order", "id");

CREATE TABLE IF NOT EXISTS "lead_custom_field_values" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
  "field_definition_id" integer NOT NULL
    REFERENCES "custom_field_definitions"("id") ON DELETE CASCADE,
  "value" jsonb,
  "updated_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_custom_field_values_org_lead_field_uniq"
  ON "lead_custom_field_values" ("organization_id", "lead_id", "field_definition_id");
CREATE INDEX IF NOT EXISTS "lead_custom_field_values_org_field_idx"
  ON "lead_custom_field_values" ("organization_id", "field_definition_id");

-- ---------------------------------------------------------------------------
-- MCA-031: tag taxonomy + assignments
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "lead_tags" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "color" text,
  "description" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_tags_org_slug_uniq"
  ON "lead_tags" ("organization_id", "slug");

CREATE TABLE IF NOT EXISTS "lead_tag_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
  "tag_id" integer NOT NULL REFERENCES "lead_tags"("id") ON DELETE CASCADE,
  "assigned_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_tag_assignments_org_lead_tag_uniq"
  ON "lead_tag_assignments" ("organization_id", "lead_id", "tag_id");
CREATE INDEX IF NOT EXISTS "lead_tag_assignments_org_tag_idx"
  ON "lead_tag_assignments" ("organization_id", "tag_id");

-- ---------------------------------------------------------------------------
-- MCA-031: segments (rule-based smart lists) + saved views.
-- A segment's rules are evaluated live against the org's visible leads;
-- counts are never stored, so they cannot drift from the lead set.
-- A saved view may reference a segment (smart list) and/or carry its own
-- filters/columns/sort; visibility 'private' = owner only, 'org' = anyone
-- with leads.read in the organisation.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "lead_segments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "description" text,
  "match_type" text NOT NULL DEFAULT 'all',
  "rules" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "lead_segments_org_idx"
  ON "lead_segments" ("organization_id", "id");

CREATE TABLE IF NOT EXISTS "lead_saved_views" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "owner_user_id" integer REFERENCES "users"("id"),
  "name" text NOT NULL,
  "visibility" text NOT NULL DEFAULT 'private',
  "segment_id" integer REFERENCES "lead_segments"("id") ON DELETE SET NULL,
  "filters" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "columns" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "sort" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "is_default" boolean NOT NULL DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "lead_saved_views_org_owner_idx"
  ON "lead_saved_views" ("organization_id", "owner_user_id");

-- ---------------------------------------------------------------------------
-- MCA-032: multiple pipelines + ordered stages.
-- Exactly one live default pipeline per org (partial unique index).
-- Stage sla_hours NULL = no SLA timer for that stage; terminal stages
-- (won/lost/archived) never carry a due time in the app logic.
-- legacy_stage_name links a default-pipeline stage to leads.lead_status.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "pipelines" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "description" text,
  "is_default" boolean NOT NULL DEFAULT false,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "pipelines_org_slug_uniq"
  ON "pipelines" ("organization_id", "slug");
CREATE UNIQUE INDEX IF NOT EXISTS "pipelines_org_default_uniq"
  ON "pipelines" ("organization_id")
  WHERE "is_default" = true AND "archived_at" IS NULL;

CREATE TABLE IF NOT EXISTS "pipeline_stages" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "pipeline_id" integer NOT NULL REFERENCES "pipelines"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "stage_key" text NOT NULL,
  "sort_order" integer NOT NULL DEFAULT 0,
  "color" text,
  "probability" integer,
  "is_won" boolean NOT NULL DEFAULT false,
  "is_lost" boolean NOT NULL DEFAULT false,
  "is_terminal" boolean NOT NULL DEFAULT false,
  "sla_hours" integer,
  "legacy_stage_name" text,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "pipeline_stages_pipeline_key_uniq"
  ON "pipeline_stages" ("pipeline_id", "stage_key");
CREATE INDEX IF NOT EXISTS "pipeline_stages_org_pipeline_sort_idx"
  ON "pipeline_stages" ("organization_id", "pipeline_id", "sort_order", "id");

-- One current pipeline/stage assignment per lead. entered_stage_at +
-- sla_due_at drive the SLA flags; escalated_at/escalation_level record
-- that the escalation sweep flagged the lead (no notification is sent by
-- this batch — the flag + audit entry are the record).
CREATE TABLE IF NOT EXISTS "lead_pipeline_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
  "pipeline_id" integer NOT NULL REFERENCES "pipelines"("id"),
  "stage_id" integer NOT NULL REFERENCES "pipeline_stages"("id"),
  "entered_stage_at" timestamp NOT NULL DEFAULT now(),
  "sla_due_at" timestamp,
  "sla_breached_at" timestamp,
  "escalated_at" timestamp,
  "escalation_level" integer NOT NULL DEFAULT 0,
  "assigned_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_lead_uniq"
  ON "lead_pipeline_assignments" ("organization_id", "lead_id");
CREATE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_pipeline_stage_idx"
  ON "lead_pipeline_assignments" ("organization_id", "pipeline_id", "stage_id");
CREATE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_sla_idx"
  ON "lead_pipeline_assignments" ("organization_id", "sla_due_at");

-- ---------------------------------------------------------------------------
-- MCA-032: assignment rules (round-robin + territory).
-- Rules run in priority order (lowest first); first active matching rule
-- wins. match_criteria: {states[], cities[], postalPrefixes[],
-- industries[], niches[], sources[]} — empty/absent list = matches any.
-- last_assigned_user_id is the round-robin cursor (also used to rotate
-- territory rules with more than one assignee).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "assignment_rules" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "rule_type" text NOT NULL DEFAULT 'round_robin',
  "priority" integer NOT NULL DEFAULT 100,
  "is_active" boolean NOT NULL DEFAULT true,
  "match_criteria" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "assignee_user_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_assigned_user_id" integer REFERENCES "users"("id"),
  "last_assigned_at" timestamp,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "assignment_rules_org_priority_idx"
  ON "assignment_rules" ("organization_id", "priority", "id");

-- ---------------------------------------------------------------------------
-- RLS backstop for every new tenant table (same policy shape as 0008-0011)
-- ---------------------------------------------------------------------------

ALTER TABLE "custom_field_definitions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "custom_field_definitions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "custom_field_definitions";
CREATE POLICY "tenant_isolation" ON "custom_field_definitions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_custom_field_values" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_custom_field_values" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_custom_field_values";
CREATE POLICY "tenant_isolation" ON "lead_custom_field_values"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_tags" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_tags" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_tags";
CREATE POLICY "tenant_isolation" ON "lead_tags"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_tag_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_tag_assignments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_tag_assignments";
CREATE POLICY "tenant_isolation" ON "lead_tag_assignments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_segments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_segments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_segments";
CREATE POLICY "tenant_isolation" ON "lead_segments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_saved_views" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_saved_views" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_saved_views";
CREATE POLICY "tenant_isolation" ON "lead_saved_views"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "pipelines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pipelines" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "pipelines";
CREATE POLICY "tenant_isolation" ON "pipelines"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "pipeline_stages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pipeline_stages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "pipeline_stages";
CREATE POLICY "tenant_isolation" ON "pipeline_stages"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_pipeline_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_pipeline_assignments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_pipeline_assignments";
CREATE POLICY "tenant_isolation" ON "lead_pipeline_assignments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "assignment_rules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "assignment_rules" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "assignment_rules";
CREATE POLICY "tenant_isolation" ON "assignment_rules"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-033 (batch B): async lead import runs.
-- Source rows are staged in `rows` so the durable outbound_jobs queue
-- (Sprint 2) carries only {importRunId}; rows are cleared to '[]' when
-- the run reaches a terminal state. next_row_index is the resume cursor
-- for job retries; row_results is the durable per-row report
-- (inserted/merged/skipped_duplicate/possible_duplicate/error + reason).
-- Idempotent enqueue per (organization_id, idempotency_key).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "lead_import_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "status" text NOT NULL DEFAULT 'queued',
  "file_name" text NOT NULL DEFAULT 'upload.csv',
  "total_rows" integer NOT NULL DEFAULT 0,
  "processed_rows" integer NOT NULL DEFAULT 0,
  "inserted_count" integer NOT NULL DEFAULT 0,
  "skipped_count" integer NOT NULL DEFAULT 0,
  "merged_count" integer NOT NULL DEFAULT 0,
  "duplicate_count" integer NOT NULL DEFAULT 0,
  "possible_duplicate_count" integer NOT NULL DEFAULT 0,
  "failed_count" integer NOT NULL DEFAULT 0,
  "next_row_index" integer NOT NULL DEFAULT 0,
  "rows" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "row_results" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "options" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "job_id" integer,
  "idempotency_key" text NOT NULL,
  "error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "actor_email" text,
  "actor_role" text,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_import_runs_org_idempotency_uniq"
  ON "lead_import_runs" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "lead_import_runs_org_status_idx"
  ON "lead_import_runs" ("organization_id", "status", "id");

-- ---------------------------------------------------------------------------
-- MCA-033 (batch B): phone/email verification flags + enrichment hooks.
-- Local checks are format/heuristics only and are labelled
-- 'format_valid_unverified' — never 'verified'. provider_verified /
-- provider_invalid are written only from an env-configured provider
-- response; with no provider configured the status stays unverified and
-- enrichment status is 'unavailable' with empty fields (nothing invented).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "lead_contact_verifications" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
  "channel" text NOT NULL,
  "value" text,
  "normalized_value" text,
  "status" text NOT NULL DEFAULT 'missing',
  "method" text NOT NULL DEFAULT 'local_format',
  "provider" text,
  "flags" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "checked_at" timestamp,
  "checked_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_contact_verifications_org_lead_channel_uniq"
  ON "lead_contact_verifications" ("organization_id", "lead_id", "channel");

CREATE TABLE IF NOT EXISTS "lead_enrichments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id") ON DELETE CASCADE,
  "provider" text NOT NULL DEFAULT 'unconfigured',
  "status" text NOT NULL DEFAULT 'unavailable',
  "fields" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "derived" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "error" text,
  "checked_at" timestamp,
  "checked_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lead_enrichments_org_lead_provider_uniq"
  ON "lead_enrichments" ("organization_id", "lead_id", "provider");

-- ---------------------------------------------------------------------------
-- MCA-034 (batch B): duplicate merge records (manual confirm only).
-- snapshot holds survivor/merged before-state plus every child move the
-- merge made (tags, custom values, pipeline assignment, verifications,
-- enrichments) so undo can reverse it; dedup_batch_id links the existing
-- lead_dedup_backups snapshot that reverses the standard child tables
-- (messages/activities/notes/calls/tasks/...) and un-archives the merged
-- lead. A merge is never automatic: candidates are scored for review and
-- a manager confirms each pair with field-survivorship choices.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "lead_merge_records" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "survivor_lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "merged_lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "status" text NOT NULL DEFAULT 'merging',
  "dedup_batch_id" text,
  "field_choices" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "moved_counts" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "note" text,
  "error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "undone_by_user_id" integer REFERENCES "users"("id"),
  "undone_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "lead_merge_records_org_status_idx"
  ON "lead_merge_records" ("organization_id", "status", "id");
CREATE INDEX IF NOT EXISTS "lead_merge_records_org_survivor_idx"
  ON "lead_merge_records" ("organization_id", "survivor_lead_id");

-- RLS backstop for the batch B tenant tables (same policy shape as above)

ALTER TABLE "lead_import_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_import_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_import_runs";
CREATE POLICY "tenant_isolation" ON "lead_import_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_contact_verifications" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_contact_verifications" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_contact_verifications";
CREATE POLICY "tenant_isolation" ON "lead_contact_verifications"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_enrichments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_enrichments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_enrichments";
CREATE POLICY "tenant_isolation" ON "lead_enrichments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "lead_merge_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lead_merge_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "lead_merge_records";
CREATE POLICY "tenant_isolation" ON "lead_merge_records"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- MCA-035 (batch C): call recording METADATA ONLY (user override).
-- Telnyx already records and stores the audio; this table holds
-- references only (Telnyx recording id, call control/session/leg ids,
-- duration, status, timestamps, org/lead link, disclosure evidence).
-- There is deliberately NO audio/blob/base64/download-URL column:
-- playback fetches from Telnyx on demand and proxy-streams without
-- persisting media. Transcript text is stored only when a user
-- explicitly requests storage.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "call_recordings" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "call_id" integer REFERENCES "calls"("id"),
  "provider" text NOT NULL DEFAULT 'telnyx',
  "telnyx_recording_id" text,
  "call_control_id" text,
  "call_session_id" text,
  "call_leg_id" text,
  "direction" text,
  "from_number" text,
  "to_number" text,
  "status" text NOT NULL DEFAULT 'saved',
  "duration_seconds" integer,
  "channels" text,
  "disclosure_status" text NOT NULL DEFAULT 'unknown',
  "recording_started_at" timestamp,
  "recording_ended_at" timestamp,
  "transcript_status" text NOT NULL DEFAULT 'none',
  "transcript_text" text,
  "transcript_provider" text,
  "transcript_requested_by_user_id" integer REFERENCES "users"("id"),
  "transcript_stored_at" timestamp,
  "last_playback_at" timestamp,
  "last_playback_by_user_id" integer REFERENCES "users"("id"),
  "source_event_id" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "call_recordings_org_lead_idx"
  ON "call_recordings" ("organization_id", "lead_id", "id");
CREATE INDEX IF NOT EXISTS "call_recordings_org_telnyx_recording_idx"
  ON "call_recordings" ("organization_id", "telnyx_recording_id");
CREATE INDEX IF NOT EXISTS "call_recordings_org_call_control_idx"
  ON "call_recordings" ("organization_id", "call_control_id");

-- ---------------------------------------------------------------------------
-- MCA-039 (batch C): per-tenant number assignment + campaign builder.
-- Only a verified sender_identities row may be assigned (service gate);
-- campaigns execute per-recipient on the Sprint 2 durable queue with
-- consent/compliance/plan gates re-checked at dispatch.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "org_sender_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "sender_identity_id" integer NOT NULL REFERENCES "sender_identities"("id"),
  "channel" text NOT NULL DEFAULT 'sms',
  "purpose" text NOT NULL DEFAULT 'default',
  "is_default" boolean NOT NULL DEFAULT true,
  "assigned_by_user_id" integer REFERENCES "users"("id"),
  "notes" text,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "org_sender_assignments_org_channel_idx"
  ON "org_sender_assignments" ("organization_id", "channel", "purpose");

CREATE TABLE IF NOT EXISTS "campaigns" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "channel" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "segment_id" integer REFERENCES "lead_segments"("id"),
  "audience_type" text NOT NULL DEFAULT 'segment',
  "lead_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "sender_identity_id" integer REFERENCES "sender_identities"("id"),
  "from_number" text,
  "from_email" text,
  "from_name" text,
  "domain_identity_id" integer REFERENCES "domain_identities"("id"),
  "subject" text,
  "message_template" text NOT NULL,
  "kind" text NOT NULL DEFAULT 'marketing',
  "scheduled_at" timestamp,
  "started_at" timestamp,
  "completed_at" timestamp,
  "audience_count" integer NOT NULL DEFAULT 0,
  "eligible_count" integer NOT NULL DEFAULT 0,
  "blocked_count" integer NOT NULL DEFAULT 0,
  "blocked_reasons" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "idempotency_key" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaigns_org_idempotency_uniq"
  ON "campaigns" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "campaigns_org_status_idx"
  ON "campaigns" ("organization_id", "status", "id");

CREATE TABLE IF NOT EXISTS "campaign_recipients" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "campaign_id" integer NOT NULL REFERENCES "campaigns"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "channel" text NOT NULL,
  "destination" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "block_code" text,
  "block_reason" text,
  "job_id" integer,
  "provider_ref" text,
  "outcome_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "campaign_recipients_org_campaign_lead_uniq"
  ON "campaign_recipients" ("organization_id", "campaign_id", "lead_id");
CREATE INDEX IF NOT EXISTS "campaign_recipients_org_campaign_status_idx"
  ON "campaign_recipients" ("organization_id", "campaign_id", "status");

-- ---------------------------------------------------------------------------
-- MCA-046 (batch C): real email sending. Provider is env-configured
-- and fail-closed; the SPF/DKIM/DMARC gate reads domain_identities
-- (0011). Marketing email requires a granted email_consents record,
-- no active email_suppressions row, and a signed unsubscribe link.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "email_consents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "email" text NOT NULL,
  "normalized_email" text NOT NULL,
  "status" text NOT NULL DEFAULT 'granted',
  "source" text NOT NULL,
  "method" text,
  "scope" text,
  "proof" text,
  "captured_at" timestamp,
  "expires_at" timestamp,
  "revoked_at" timestamp,
  "recorded_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "email_consents_org_email_uniq"
  ON "email_consents" ("organization_id", "normalized_email");

CREATE TABLE IF NOT EXISTS "email_suppressions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "email" text NOT NULL,
  "normalized_email" text NOT NULL,
  "reason" text NOT NULL DEFAULT 'manual',
  "source" text NOT NULL DEFAULT 'manual',
  "detail" text,
  "suppressed_at" timestamp,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "lifted_at" timestamp,
  "lifted_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "email_suppressions_org_email_uniq"
  ON "email_suppressions" ("organization_id", "normalized_email");

CREATE TABLE IF NOT EXISTS "email_send_attempts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "campaign_id" integer REFERENCES "campaigns"("id"),
  "campaign_recipient_id" integer REFERENCES "campaign_recipients"("id"),
  "job_id" integer,
  "idempotency_key" text NOT NULL,
  "to_email" text NOT NULL,
  "from_email" text NOT NULL,
  "from_name" text,
  "subject" text NOT NULL,
  "body_text" text NOT NULL,
  "body_html" text,
  "kind" text NOT NULL DEFAULT 'marketing',
  "status" text NOT NULL DEFAULT 'queued',
  "provider" text,
  "provider_message_id" text,
  "error_code" text,
  "error_message" text,
  "sent_at" timestamp,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "email_send_attempts_org_idempotency_uniq"
  ON "email_send_attempts" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "email_send_attempts_org_status_idx"
  ON "email_send_attempts" ("organization_id", "status", "id");

-- RLS backstop for the batch C tenant tables (same policy shape as above)

ALTER TABLE "call_recordings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_recordings" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_recordings";
CREATE POLICY "tenant_isolation" ON "call_recordings"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "org_sender_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "org_sender_assignments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "org_sender_assignments";
CREATE POLICY "tenant_isolation" ON "org_sender_assignments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "campaigns" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaigns" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "campaigns";
CREATE POLICY "tenant_isolation" ON "campaigns"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "campaign_recipients" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_recipients" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "campaign_recipients";
CREATE POLICY "tenant_isolation" ON "campaign_recipients"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "email_consents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "email_consents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "email_consents";
CREATE POLICY "tenant_isolation" ON "email_consents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "email_suppressions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "email_suppressions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "email_suppressions";
CREATE POLICY "tenant_isolation" ON "email_suppressions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "email_send_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "email_send_attempts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "email_send_attempts";
CREATE POLICY "tenant_isolation" ON "email_send_attempts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));
