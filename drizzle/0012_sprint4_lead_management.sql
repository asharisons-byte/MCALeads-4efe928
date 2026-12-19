-- Migration 0012: Sprint 4 lead management (MCA-031 custom fields / tags /
-- segments / smart lists; MCA-032 multiple pipelines / stages / SLA /
-- assignment rules; MCA-033 async import + verification/enrichment;
-- MCA-034 duplicate merge records; MCA-035 call recording metadata only
-- -- Telnyx stores the audio, no audio/blob/download-URL column here;
-- MCA-039 per-tenant sender assignment + campaigns; MCA-046 email
-- consents/suppressions/send attempts).
-- Additive only and idempotent; re-running the whole file is safe.
-- Apply via the server-side migration runner (Settings -> Database
-- Migrations, director-only, confirm APPLY 0012) -- do not paste into
-- the Neon SQL editor (pastes truncate mid-file).
--
-- WHY THIS FILE IS PHASED (production finding 2026-12-20): Sprint 5
-- migration 0013 applied cleanly in production (292/292, 43/43 tables,
-- leads 5,198) but 3 FK warnings named lead_segments/campaigns as
-- missing -- this Sprint 4 migration had never fully applied in
-- production (staging was 21/21), so Lead Management tables were
-- absent/partial there. The original 0012 also assumed a clean slate:
-- create-if-absent skips a pre-existing partial/legacy
-- table, and the following index/FK then fails on a missing column
-- (exactly the live 0013 statement-9 failure). This file therefore
-- mirrors hardened 0013 and completes against ANY pre-existing
-- version of its 21 tables:
--
-- Phase 1 (per table, dependency order): create if absent (fresh
--   shape, no inline FKs), then ONE ALTER adding EVERY column
--   (ADD COLUMN IF NOT EXISTS, type + default, never NOT NULL, never
--   an inline FK) before anything references those columns.
--   NOT NULL columns WITHOUT a default (organization_id, name, ...)
--   land NULLABLE on a legacy table: no sentinel/organisation is
--   fabricated; NULL-org legacy rows stay service-context-only
--   under RLS, as under migration 0009. The app always writes them.
-- Phase 2 (per table, guarded DO): backfill NULLs from the default
--   and SET NOT NULL for defaulted NOT NULL columns; add PK on "id"
--   if none. Failures raise MCA_MIGRATION_WARNING (surfaced by the
--   runner in result + audit + UI), never abort.
-- Phase 3 (per table, guarded DO): FKs as named constraints
--   (<table>_<column>_fk, ON DELETE action preserved), skipped if an
--   FK already covers the column. Orphan rows, a missing referenced
--   table (e.g. sender_identities/domain_identities if 0010/0011
--   were partial) or a legacy type mismatch (referenced id columns
--   are serial integer in 0000/0010/0011, but a runtime-created
--   legacy table could differ, as inbound_calls.id uuid did in
--   0013) warn by name and leave that one FK unadded -- fix and
--   re-run. Fresh install: every FK is added.
-- Phase 4: indexes. Plain direct (columns exist by now); UNIQUE
--   guarded DO blocks -- legacy duplicates warn by name instead of
--   aborting; dedupe and re-run. Uniqueness is never silently
--   dropped on a fresh install.
-- Phase 5 (per table, DO): ENABLE + FORCE RLS, tenant_isolation
--   policy keyed on app.current_organization_id ('service' bypass
--   for service bookkeeping only; unset = fail closed), matching
--   0008-0011/0013. App-level organisation filtering is primary.
--
-- Existing behaviour preserved: leads.lead_status stays the stage of
-- record for the default pipeline (seeded lazily per org; stages
-- mirror pre-Sprint-4 names in legacy_stage_name); a lead with no
-- assignment row is implicitly in the default pipeline. Segment
-- counts are evaluated live, never stored. Verification labels stay
-- honest ('format_valid_unverified', never fake 'verified'). Merges
-- are manual-confirm only. Email provider is env-configured and
-- fail-closed. Nothing here backfills or restricts existing rows,
-- and no statement deletes or rewrites existing data.
--
-- ORDER: apply 0012 BEFORE (re-)running 0013. If 0013 already ran
-- with FK warnings naming lead_segments/campaigns, apply 0012 then
-- re-run 0013 -- its guarded FK phase adds the 3 missing FKs.

-- ===========================================================================
-- Phase 1: create tables + add every column (legacy-table proof)
-- ===========================================================================

-- custom_field_definitions
CREATE TABLE IF NOT EXISTS "custom_field_definitions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "key" text NOT NULL,
  "label" text NOT NULL,
  "field_type" text NOT NULL DEFAULT 'text',
  "options" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "is_required" boolean NOT NULL DEFAULT false,
  "help_text" text,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "custom_field_definitions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "key" text,
  ADD COLUMN IF NOT EXISTS "label" text,
  ADD COLUMN IF NOT EXISTS "field_type" text DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS "options" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "is_required" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "help_text" text,
  ADD COLUMN IF NOT EXISTS "sort_order" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_custom_field_values
CREATE TABLE IF NOT EXISTS "lead_custom_field_values" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "field_definition_id" integer NOT NULL,
  "value" jsonb,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_custom_field_values"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "field_definition_id" integer,
  ADD COLUMN IF NOT EXISTS "value" jsonb,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_tags
CREATE TABLE IF NOT EXISTS "lead_tags" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "color" text,
  "description" text,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_tags"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "slug" text,
  ADD COLUMN IF NOT EXISTS "color" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_tag_assignments
CREATE TABLE IF NOT EXISTS "lead_tag_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "tag_id" integer NOT NULL,
  "assigned_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_tag_assignments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "tag_id" integer,
  ADD COLUMN IF NOT EXISTS "assigned_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now();

-- lead_segments
CREATE TABLE IF NOT EXISTS "lead_segments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "match_type" text NOT NULL DEFAULT 'all',
  "rules" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_segments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "match_type" text DEFAULT 'all',
  ADD COLUMN IF NOT EXISTS "rules" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_saved_views
CREATE TABLE IF NOT EXISTS "lead_saved_views" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "owner_user_id" integer,
  "name" text NOT NULL,
  "visibility" text NOT NULL DEFAULT 'private',
  "segment_id" integer,
  "filters" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "columns" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "sort" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "is_default" boolean NOT NULL DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_saved_views"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "owner_user_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS "segment_id" integer,
  ADD COLUMN IF NOT EXISTS "filters" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "columns" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "sort" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- pipelines
CREATE TABLE IF NOT EXISTS "pipelines" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "description" text,
  "is_default" boolean NOT NULL DEFAULT false,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "pipelines"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "slug" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "sort_order" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- pipeline_stages
CREATE TABLE IF NOT EXISTS "pipeline_stages" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "pipeline_id" integer NOT NULL,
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
ALTER TABLE "pipeline_stages"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "pipeline_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "stage_key" text,
  ADD COLUMN IF NOT EXISTS "sort_order" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "color" text,
  ADD COLUMN IF NOT EXISTS "probability" integer,
  ADD COLUMN IF NOT EXISTS "is_won" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "is_lost" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "is_terminal" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "sla_hours" integer,
  ADD COLUMN IF NOT EXISTS "legacy_stage_name" text,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_pipeline_assignments
CREATE TABLE IF NOT EXISTS "lead_pipeline_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "pipeline_id" integer NOT NULL,
  "stage_id" integer NOT NULL,
  "entered_stage_at" timestamp NOT NULL DEFAULT now(),
  "sla_due_at" timestamp,
  "sla_breached_at" timestamp,
  "escalated_at" timestamp,
  "escalation_level" integer NOT NULL DEFAULT 0,
  "assigned_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_pipeline_assignments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "pipeline_id" integer,
  ADD COLUMN IF NOT EXISTS "stage_id" integer,
  ADD COLUMN IF NOT EXISTS "entered_stage_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "sla_due_at" timestamp,
  ADD COLUMN IF NOT EXISTS "sla_breached_at" timestamp,
  ADD COLUMN IF NOT EXISTS "escalated_at" timestamp,
  ADD COLUMN IF NOT EXISTS "escalation_level" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "assigned_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- assignment_rules
CREATE TABLE IF NOT EXISTS "assignment_rules" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "rule_type" text NOT NULL DEFAULT 'round_robin',
  "priority" integer NOT NULL DEFAULT 100,
  "is_active" boolean NOT NULL DEFAULT true,
  "match_criteria" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "assignee_user_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_assigned_user_id" integer,
  "last_assigned_at" timestamp,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "assignment_rules"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "rule_type" text DEFAULT 'round_robin',
  ADD COLUMN IF NOT EXISTS "priority" integer DEFAULT 100,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "match_criteria" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "assignee_user_ids" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "last_assigned_user_id" integer,
  ADD COLUMN IF NOT EXISTS "last_assigned_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_import_runs
CREATE TABLE IF NOT EXISTS "lead_import_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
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
  "created_by_user_id" integer,
  "actor_email" text,
  "actor_role" text,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_import_runs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "file_name" text DEFAULT 'upload.csv',
  ADD COLUMN IF NOT EXISTS "total_rows" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "processed_rows" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "inserted_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "skipped_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "merged_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "duplicate_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "possible_duplicate_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "failed_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "next_row_index" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "rows" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "row_results" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "options" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "actor_email" text,
  ADD COLUMN IF NOT EXISTS "actor_role" text,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_contact_verifications
CREATE TABLE IF NOT EXISTS "lead_contact_verifications" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "channel" text NOT NULL,
  "value" text,
  "normalized_value" text,
  "status" text NOT NULL DEFAULT 'missing',
  "method" text NOT NULL DEFAULT 'local_format',
  "provider" text,
  "flags" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "checked_at" timestamp,
  "checked_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_contact_verifications"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text,
  ADD COLUMN IF NOT EXISTS "value" text,
  ADD COLUMN IF NOT EXISTS "normalized_value" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'missing',
  ADD COLUMN IF NOT EXISTS "method" text DEFAULT 'local_format',
  ADD COLUMN IF NOT EXISTS "provider" text,
  ADD COLUMN IF NOT EXISTS "flags" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "details" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "checked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "checked_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_enrichments
CREATE TABLE IF NOT EXISTS "lead_enrichments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "provider" text NOT NULL DEFAULT 'unconfigured',
  "status" text NOT NULL DEFAULT 'unavailable',
  "fields" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "derived" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "error" text,
  "checked_at" timestamp,
  "checked_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_enrichments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'unconfigured',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'unavailable',
  ADD COLUMN IF NOT EXISTS "fields" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "derived" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "checked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "checked_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- lead_merge_records
CREATE TABLE IF NOT EXISTS "lead_merge_records" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "survivor_lead_id" integer NOT NULL,
  "merged_lead_id" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'merging',
  "dedup_batch_id" text,
  "field_choices" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "moved_counts" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "note" text,
  "error" text,
  "created_by_user_id" integer,
  "undone_by_user_id" integer,
  "undone_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "lead_merge_records"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "survivor_lead_id" integer,
  ADD COLUMN IF NOT EXISTS "merged_lead_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'merging',
  ADD COLUMN IF NOT EXISTS "dedup_batch_id" text,
  ADD COLUMN IF NOT EXISTS "field_choices" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "snapshot" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "moved_counts" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "note" text,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "undone_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "undone_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- call_recordings
CREATE TABLE IF NOT EXISTS "call_recordings" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "call_id" integer,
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
  "transcript_requested_by_user_id" integer,
  "transcript_stored_at" timestamp,
  "last_playback_at" timestamp,
  "last_playback_by_user_id" integer,
  "source_event_id" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "call_recordings"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "call_id" integer,
  ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'telnyx',
  ADD COLUMN IF NOT EXISTS "telnyx_recording_id" text,
  ADD COLUMN IF NOT EXISTS "call_control_id" text,
  ADD COLUMN IF NOT EXISTS "call_session_id" text,
  ADD COLUMN IF NOT EXISTS "call_leg_id" text,
  ADD COLUMN IF NOT EXISTS "direction" text,
  ADD COLUMN IF NOT EXISTS "from_number" text,
  ADD COLUMN IF NOT EXISTS "to_number" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'saved',
  ADD COLUMN IF NOT EXISTS "duration_seconds" integer,
  ADD COLUMN IF NOT EXISTS "channels" text,
  ADD COLUMN IF NOT EXISTS "disclosure_status" text DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS "recording_started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "recording_ended_at" timestamp,
  ADD COLUMN IF NOT EXISTS "transcript_status" text DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "transcript_text" text,
  ADD COLUMN IF NOT EXISTS "transcript_provider" text,
  ADD COLUMN IF NOT EXISTS "transcript_requested_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "transcript_stored_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_playback_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_playback_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "source_event_id" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- org_sender_assignments
CREATE TABLE IF NOT EXISTS "org_sender_assignments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "sender_identity_id" integer NOT NULL,
  "channel" text NOT NULL DEFAULT 'sms',
  "purpose" text NOT NULL DEFAULT 'default',
  "is_default" boolean NOT NULL DEFAULT true,
  "assigned_by_user_id" integer,
  "notes" text,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "org_sender_assignments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "sender_identity_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text DEFAULT 'sms',
  ADD COLUMN IF NOT EXISTS "purpose" text DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "assigned_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- campaigns
CREATE TABLE IF NOT EXISTS "campaigns" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "channel" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "segment_id" integer,
  "audience_type" text NOT NULL DEFAULT 'segment',
  "lead_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "sender_identity_id" integer,
  "from_number" text,
  "from_email" text,
  "from_name" text,
  "domain_identity_id" integer,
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
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "campaigns"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "channel" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "segment_id" integer,
  ADD COLUMN IF NOT EXISTS "audience_type" text DEFAULT 'segment',
  ADD COLUMN IF NOT EXISTS "lead_ids" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "sender_identity_id" integer,
  ADD COLUMN IF NOT EXISTS "from_number" text,
  ADD COLUMN IF NOT EXISTS "from_email" text,
  ADD COLUMN IF NOT EXISTS "from_name" text,
  ADD COLUMN IF NOT EXISTS "domain_identity_id" integer,
  ADD COLUMN IF NOT EXISTS "subject" text,
  ADD COLUMN IF NOT EXISTS "message_template" text,
  ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'marketing',
  ADD COLUMN IF NOT EXISTS "scheduled_at" timestamp,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "audience_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "eligible_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "blocked_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "blocked_reasons" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- campaign_recipients
CREATE TABLE IF NOT EXISTS "campaign_recipients" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "campaign_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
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
ALTER TABLE "campaign_recipients"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "campaign_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text,
  ADD COLUMN IF NOT EXISTS "destination" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "block_code" text,
  ADD COLUMN IF NOT EXISTS "block_reason" text,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "provider_ref" text,
  ADD COLUMN IF NOT EXISTS "outcome_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- email_consents
CREATE TABLE IF NOT EXISTS "email_consents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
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
  "recorded_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "email_consents"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "email" text,
  ADD COLUMN IF NOT EXISTS "normalized_email" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'granted',
  ADD COLUMN IF NOT EXISTS "source" text,
  ADD COLUMN IF NOT EXISTS "method" text,
  ADD COLUMN IF NOT EXISTS "scope" text,
  ADD COLUMN IF NOT EXISTS "proof" text,
  ADD COLUMN IF NOT EXISTS "captured_at" timestamp,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "recorded_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- email_suppressions
CREATE TABLE IF NOT EXISTS "email_suppressions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "email" text NOT NULL,
  "normalized_email" text NOT NULL,
  "reason" text NOT NULL DEFAULT 'manual',
  "source" text NOT NULL DEFAULT 'manual',
  "detail" text,
  "suppressed_at" timestamp,
  "created_by_user_id" integer,
  "lifted_at" timestamp,
  "lifted_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "email_suppressions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "email" text,
  ADD COLUMN IF NOT EXISTS "normalized_email" text,
  ADD COLUMN IF NOT EXISTS "reason" text DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS "detail" text,
  ADD COLUMN IF NOT EXISTS "suppressed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "lifted_at" timestamp,
  ADD COLUMN IF NOT EXISTS "lifted_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- email_send_attempts
CREATE TABLE IF NOT EXISTS "email_send_attempts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "campaign_id" integer,
  "campaign_recipient_id" integer,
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
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "email_send_attempts"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "campaign_id" integer,
  ADD COLUMN IF NOT EXISTS "campaign_recipient_id" integer,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "to_email" text,
  ADD COLUMN IF NOT EXISTS "from_email" text,
  ADD COLUMN IF NOT EXISTS "from_name" text,
  ADD COLUMN IF NOT EXISTS "subject" text,
  ADD COLUMN IF NOT EXISTS "body_text" text,
  ADD COLUMN IF NOT EXISTS "body_html" text,
  ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'marketing',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "provider" text,
  ADD COLUMN IF NOT EXISTS "provider_message_id" text,
  ADD COLUMN IF NOT EXISTS "error_code" text,
  ADD COLUMN IF NOT EXISTS "error_message" text,
  ADD COLUMN IF NOT EXISTS "sent_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ===========================================================================
-- Phase 2: backfill + SET NOT NULL (defaulted columns) + primary keys
-- ===========================================================================

-- custom_field_definitions
DO $mca$
BEGIN
  BEGIN
    UPDATE "custom_field_definitions" SET "field_type" = 'text' WHERE "field_type" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "field_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.field_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "custom_field_definitions" SET "options" = '[]'::jsonb WHERE "options" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "options" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.options backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "custom_field_definitions" SET "is_required" = false WHERE "is_required" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "is_required" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.is_required backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "custom_field_definitions" SET "sort_order" = 0 WHERE "sort_order" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "sort_order" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.sort_order backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "custom_field_definitions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "custom_field_definitions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "custom_field_definitions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'custom_field_definitions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "custom_field_definitions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: custom_field_definitions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_custom_field_values
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_custom_field_values" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_custom_field_values" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_custom_field_values.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_custom_field_values" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_custom_field_values" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_custom_field_values.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_custom_field_values'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_custom_field_values" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_custom_field_values primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_tags
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_tags" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_tags" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_tags.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_tags" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_tags" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_tags.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_tags'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_tags" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_tags primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_tag_assignments
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_tag_assignments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_tag_assignments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_tag_assignments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_tag_assignments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_tag_assignments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_tag_assignments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_segments
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_segments" SET "match_type" = 'all' WHERE "match_type" IS NULL;
    ALTER TABLE "lead_segments" ALTER COLUMN "match_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_segments.match_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_segments" SET "rules" = '[]'::jsonb WHERE "rules" IS NULL;
    ALTER TABLE "lead_segments" ALTER COLUMN "rules" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_segments.rules backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_segments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_segments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_segments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_segments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_segments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_segments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_segments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_segments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_segments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_saved_views
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_saved_views" SET "visibility" = 'private' WHERE "visibility" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "visibility" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.visibility backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "filters" = '{}'::jsonb WHERE "filters" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "filters" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.filters backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "columns" = '[]'::jsonb WHERE "columns" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "columns" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.columns backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "sort" = '{}'::jsonb WHERE "sort" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "sort" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.sort backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "is_default" = false WHERE "is_default" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "is_default" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.is_default backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_saved_views" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_saved_views" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_saved_views'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_saved_views" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_saved_views primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pipelines
DO $mca$
BEGIN
  BEGIN
    UPDATE "pipelines" SET "is_default" = false WHERE "is_default" IS NULL;
    ALTER TABLE "pipelines" ALTER COLUMN "is_default" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipelines.is_default backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipelines" SET "sort_order" = 0 WHERE "sort_order" IS NULL;
    ALTER TABLE "pipelines" ALTER COLUMN "sort_order" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipelines.sort_order backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipelines" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "pipelines" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipelines.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipelines" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "pipelines" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipelines.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'pipelines'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "pipelines" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: pipelines primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pipeline_stages
DO $mca$
BEGIN
  BEGIN
    UPDATE "pipeline_stages" SET "sort_order" = 0 WHERE "sort_order" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "sort_order" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.sort_order backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipeline_stages" SET "is_won" = false WHERE "is_won" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "is_won" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.is_won backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipeline_stages" SET "is_lost" = false WHERE "is_lost" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "is_lost" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.is_lost backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipeline_stages" SET "is_terminal" = false WHERE "is_terminal" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "is_terminal" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.is_terminal backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipeline_stages" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pipeline_stages" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "pipeline_stages" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'pipeline_stages'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "pipeline_stages" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: pipeline_stages primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_pipeline_assignments
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_pipeline_assignments" SET "entered_stage_at" = now() WHERE "entered_stage_at" IS NULL;
    ALTER TABLE "lead_pipeline_assignments" ALTER COLUMN "entered_stage_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_pipeline_assignments.entered_stage_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_pipeline_assignments" SET "escalation_level" = 0 WHERE "escalation_level" IS NULL;
    ALTER TABLE "lead_pipeline_assignments" ALTER COLUMN "escalation_level" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_pipeline_assignments.escalation_level backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_pipeline_assignments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_pipeline_assignments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_pipeline_assignments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_pipeline_assignments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_pipeline_assignments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_pipeline_assignments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_pipeline_assignments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_pipeline_assignments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- assignment_rules
DO $mca$
BEGIN
  BEGIN
    UPDATE "assignment_rules" SET "rule_type" = 'round_robin' WHERE "rule_type" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "rule_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.rule_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "priority" = 100 WHERE "priority" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "priority" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.priority backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "match_criteria" = '{}'::jsonb WHERE "match_criteria" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "match_criteria" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.match_criteria backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "assignee_user_ids" = '[]'::jsonb WHERE "assignee_user_ids" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "assignee_user_ids" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.assignee_user_ids backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "assignment_rules" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "assignment_rules" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'assignment_rules'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "assignment_rules" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: assignment_rules primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_import_runs
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_import_runs" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "file_name" = 'upload.csv' WHERE "file_name" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "file_name" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.file_name backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "total_rows" = 0 WHERE "total_rows" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "total_rows" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.total_rows backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "processed_rows" = 0 WHERE "processed_rows" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "processed_rows" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.processed_rows backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "inserted_count" = 0 WHERE "inserted_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "inserted_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.inserted_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "skipped_count" = 0 WHERE "skipped_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "skipped_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.skipped_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "merged_count" = 0 WHERE "merged_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "merged_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.merged_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "duplicate_count" = 0 WHERE "duplicate_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "duplicate_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.duplicate_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "possible_duplicate_count" = 0 WHERE "possible_duplicate_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "possible_duplicate_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.possible_duplicate_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "failed_count" = 0 WHERE "failed_count" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "failed_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.failed_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "next_row_index" = 0 WHERE "next_row_index" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "next_row_index" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.next_row_index backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "rows" = '[]'::jsonb WHERE "rows" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "rows" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.rows backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "row_results" = '[]'::jsonb WHERE "row_results" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "row_results" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.row_results backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "options" = '{}'::jsonb WHERE "options" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "options" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.options backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_import_runs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_import_runs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_import_runs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_import_runs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_import_runs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_contact_verifications
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_contact_verifications" SET "status" = 'missing' WHERE "status" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_contact_verifications" SET "method" = 'local_format' WHERE "method" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "method" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.method backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_contact_verifications" SET "flags" = '[]'::jsonb WHERE "flags" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "flags" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.flags backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_contact_verifications" SET "details" = '{}'::jsonb WHERE "details" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "details" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.details backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_contact_verifications" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_contact_verifications" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_contact_verifications" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_contact_verifications'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_contact_verifications" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_contact_verifications primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_enrichments
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_enrichments" SET "provider" = 'unconfigured' WHERE "provider" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "provider" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.provider backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_enrichments" SET "status" = 'unavailable' WHERE "status" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_enrichments" SET "fields" = '{}'::jsonb WHERE "fields" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "fields" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.fields backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_enrichments" SET "derived" = '{}'::jsonb WHERE "derived" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "derived" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.derived backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_enrichments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_enrichments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_enrichments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_enrichments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_enrichments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_enrichments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_merge_records
DO $mca$
BEGIN
  BEGIN
    UPDATE "lead_merge_records" SET "status" = 'merging' WHERE "status" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_merge_records" SET "field_choices" = '{}'::jsonb WHERE "field_choices" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "field_choices" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.field_choices backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_merge_records" SET "snapshot" = '{}'::jsonb WHERE "snapshot" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "snapshot" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.snapshot backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_merge_records" SET "moved_counts" = '{}'::jsonb WHERE "moved_counts" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "moved_counts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.moved_counts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_merge_records" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "lead_merge_records" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "lead_merge_records" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'lead_merge_records'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: lead_merge_records primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_recordings
DO $mca$
BEGIN
  BEGIN
    UPDATE "call_recordings" SET "provider" = 'telnyx' WHERE "provider" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "provider" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.provider backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_recordings" SET "status" = 'saved' WHERE "status" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_recordings" SET "disclosure_status" = 'unknown' WHERE "disclosure_status" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "disclosure_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.disclosure_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_recordings" SET "transcript_status" = 'none' WHERE "transcript_status" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "transcript_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.transcript_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_recordings" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_recordings" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "call_recordings" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'call_recordings'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: call_recordings primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- org_sender_assignments
DO $mca$
BEGIN
  BEGIN
    UPDATE "org_sender_assignments" SET "channel" = 'sms' WHERE "channel" IS NULL;
    ALTER TABLE "org_sender_assignments" ALTER COLUMN "channel" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments.channel backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "org_sender_assignments" SET "purpose" = 'default' WHERE "purpose" IS NULL;
    ALTER TABLE "org_sender_assignments" ALTER COLUMN "purpose" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments.purpose backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "org_sender_assignments" SET "is_default" = true WHERE "is_default" IS NULL;
    ALTER TABLE "org_sender_assignments" ALTER COLUMN "is_default" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments.is_default backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "org_sender_assignments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "org_sender_assignments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "org_sender_assignments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "org_sender_assignments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'org_sender_assignments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "org_sender_assignments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: org_sender_assignments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- campaigns
DO $mca$
BEGIN
  BEGIN
    UPDATE "campaigns" SET "status" = 'draft' WHERE "status" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "audience_type" = 'segment' WHERE "audience_type" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "audience_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.audience_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "lead_ids" = '[]'::jsonb WHERE "lead_ids" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "lead_ids" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.lead_ids backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "kind" = 'marketing' WHERE "kind" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "kind" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.kind backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "audience_count" = 0 WHERE "audience_count" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "audience_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.audience_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "eligible_count" = 0 WHERE "eligible_count" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "eligible_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.eligible_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "blocked_count" = 0 WHERE "blocked_count" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "blocked_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.blocked_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "blocked_reasons" = '{}'::jsonb WHERE "blocked_reasons" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "blocked_reasons" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.blocked_reasons backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaigns" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "campaigns" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'campaigns'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "campaigns" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: campaigns primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- campaign_recipients
DO $mca$
BEGIN
  BEGIN
    UPDATE "campaign_recipients" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "campaign_recipients" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaign_recipients.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaign_recipients" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "campaign_recipients" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaign_recipients.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "campaign_recipients" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "campaign_recipients" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: campaign_recipients.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'campaign_recipients'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "campaign_recipients" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: campaign_recipients primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_consents
DO $mca$
BEGIN
  BEGIN
    UPDATE "email_consents" SET "status" = 'granted' WHERE "status" IS NULL;
    ALTER TABLE "email_consents" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_consents.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_consents" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "email_consents" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_consents.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_consents" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "email_consents" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_consents.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'email_consents'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "email_consents" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: email_consents primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_suppressions
DO $mca$
BEGIN
  BEGIN
    UPDATE "email_suppressions" SET "reason" = 'manual' WHERE "reason" IS NULL;
    ALTER TABLE "email_suppressions" ALTER COLUMN "reason" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_suppressions.reason backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_suppressions" SET "source" = 'manual' WHERE "source" IS NULL;
    ALTER TABLE "email_suppressions" ALTER COLUMN "source" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_suppressions.source backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_suppressions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "email_suppressions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_suppressions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_suppressions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "email_suppressions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_suppressions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'email_suppressions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "email_suppressions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: email_suppressions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_send_attempts
DO $mca$
BEGIN
  BEGIN
    UPDATE "email_send_attempts" SET "kind" = 'marketing' WHERE "kind" IS NULL;
    ALTER TABLE "email_send_attempts" ALTER COLUMN "kind" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_send_attempts.kind backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_send_attempts" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "email_send_attempts" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_send_attempts.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_send_attempts" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "email_send_attempts" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_send_attempts.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "email_send_attempts" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "email_send_attempts" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: email_send_attempts.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'email_send_attempts'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: email_send_attempts primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ===========================================================================
-- Phase 3: foreign keys (guarded; orphans/missing refs/type mismatch warn)
-- ===========================================================================

-- custom_field_definitions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'custom_field_definitions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "custom_field_definitions" ADD CONSTRAINT "custom_field_definitions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key custom_field_definitions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'custom_field_definitions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "custom_field_definitions" ADD CONSTRAINT "custom_field_definitions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key custom_field_definitions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_custom_field_values
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_custom_field_values'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_custom_field_values" ADD CONSTRAINT "lead_custom_field_values_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_custom_field_values.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_custom_field_values'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_custom_field_values" ADD CONSTRAINT "lead_custom_field_values_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_custom_field_values.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_custom_field_values'::regclass AND con.contype = 'f' AND att.attname = 'field_definition_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_custom_field_values" ADD CONSTRAINT "lead_custom_field_values_field_definition_id_fk"
        FOREIGN KEY ("field_definition_id") REFERENCES "custom_field_definitions"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_custom_field_values.field_definition_id -> custom_field_definitions.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_custom_field_values'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_custom_field_values" ADD CONSTRAINT "lead_custom_field_values_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_custom_field_values.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_tags
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tags'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tags" ADD CONSTRAINT "lead_tags_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tags.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tags'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tags" ADD CONSTRAINT "lead_tags_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tags.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_tag_assignments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tag_assignments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tag_assignments" ADD CONSTRAINT "lead_tag_assignments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tag_assignments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tag_assignments'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tag_assignments" ADD CONSTRAINT "lead_tag_assignments_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tag_assignments.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tag_assignments'::regclass AND con.contype = 'f' AND att.attname = 'tag_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tag_assignments" ADD CONSTRAINT "lead_tag_assignments_tag_id_fk"
        FOREIGN KEY ("tag_id") REFERENCES "lead_tags"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tag_assignments.tag_id -> lead_tags.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_tag_assignments'::regclass AND con.contype = 'f' AND att.attname = 'assigned_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_tag_assignments" ADD CONSTRAINT "lead_tag_assignments_assigned_by_user_id_fk"
        FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_tag_assignments.assigned_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_segments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_segments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_segments" ADD CONSTRAINT "lead_segments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_segments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_segments'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_segments" ADD CONSTRAINT "lead_segments_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_segments.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_saved_views
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_saved_views'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_saved_views" ADD CONSTRAINT "lead_saved_views_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_saved_views.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_saved_views'::regclass AND con.contype = 'f' AND att.attname = 'owner_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_saved_views" ADD CONSTRAINT "lead_saved_views_owner_user_id_fk"
        FOREIGN KEY ("owner_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_saved_views.owner_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_saved_views'::regclass AND con.contype = 'f' AND att.attname = 'segment_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_saved_views" ADD CONSTRAINT "lead_saved_views_segment_id_fk"
        FOREIGN KEY ("segment_id") REFERENCES "lead_segments"("id") ON DELETE SET NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_saved_views.segment_id -> lead_segments.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pipelines
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pipelines'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pipelines.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pipelines'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pipelines.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pipeline_stages
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pipeline_stages'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "pipeline_stages" ADD CONSTRAINT "pipeline_stages_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pipeline_stages.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pipeline_stages'::regclass AND con.contype = 'f' AND att.attname = 'pipeline_id'
  ) THEN
    BEGIN
      ALTER TABLE "pipeline_stages" ADD CONSTRAINT "pipeline_stages_pipeline_id_fk"
        FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pipeline_stages.pipeline_id -> pipelines.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_pipeline_assignments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_pipeline_assignments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD CONSTRAINT "lead_pipeline_assignments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_pipeline_assignments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_pipeline_assignments'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD CONSTRAINT "lead_pipeline_assignments_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_pipeline_assignments.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_pipeline_assignments'::regclass AND con.contype = 'f' AND att.attname = 'pipeline_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD CONSTRAINT "lead_pipeline_assignments_pipeline_id_fk"
        FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_pipeline_assignments.pipeline_id -> pipelines.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_pipeline_assignments'::regclass AND con.contype = 'f' AND att.attname = 'stage_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD CONSTRAINT "lead_pipeline_assignments_stage_id_fk"
        FOREIGN KEY ("stage_id") REFERENCES "pipeline_stages"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_pipeline_assignments.stage_id -> pipeline_stages.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_pipeline_assignments'::regclass AND con.contype = 'f' AND att.attname = 'assigned_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_pipeline_assignments" ADD CONSTRAINT "lead_pipeline_assignments_assigned_by_user_id_fk"
        FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_pipeline_assignments.assigned_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- assignment_rules
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'assignment_rules'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "assignment_rules" ADD CONSTRAINT "assignment_rules_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key assignment_rules.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'assignment_rules'::regclass AND con.contype = 'f' AND att.attname = 'last_assigned_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "assignment_rules" ADD CONSTRAINT "assignment_rules_last_assigned_user_id_fk"
        FOREIGN KEY ("last_assigned_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key assignment_rules.last_assigned_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'assignment_rules'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "assignment_rules" ADD CONSTRAINT "assignment_rules_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key assignment_rules.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_import_runs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_import_runs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_import_runs" ADD CONSTRAINT "lead_import_runs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_import_runs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_import_runs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_import_runs" ADD CONSTRAINT "lead_import_runs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_import_runs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_contact_verifications
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_contact_verifications'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_contact_verifications" ADD CONSTRAINT "lead_contact_verifications_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_contact_verifications.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_contact_verifications'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_contact_verifications" ADD CONSTRAINT "lead_contact_verifications_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_contact_verifications.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_contact_verifications'::regclass AND con.contype = 'f' AND att.attname = 'checked_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_contact_verifications" ADD CONSTRAINT "lead_contact_verifications_checked_by_user_id_fk"
        FOREIGN KEY ("checked_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_contact_verifications.checked_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_enrichments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_enrichments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_enrichments" ADD CONSTRAINT "lead_enrichments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_enrichments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_enrichments'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_enrichments" ADD CONSTRAINT "lead_enrichments_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_enrichments.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_enrichments'::regclass AND con.contype = 'f' AND att.attname = 'checked_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_enrichments" ADD CONSTRAINT "lead_enrichments_checked_by_user_id_fk"
        FOREIGN KEY ("checked_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_enrichments.checked_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- lead_merge_records
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_merge_records'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD CONSTRAINT "lead_merge_records_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_merge_records.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_merge_records'::regclass AND con.contype = 'f' AND att.attname = 'survivor_lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD CONSTRAINT "lead_merge_records_survivor_lead_id_fk"
        FOREIGN KEY ("survivor_lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_merge_records.survivor_lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_merge_records'::regclass AND con.contype = 'f' AND att.attname = 'merged_lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD CONSTRAINT "lead_merge_records_merged_lead_id_fk"
        FOREIGN KEY ("merged_lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_merge_records.merged_lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_merge_records'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD CONSTRAINT "lead_merge_records_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_merge_records.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'lead_merge_records'::regclass AND con.contype = 'f' AND att.attname = 'undone_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "lead_merge_records" ADD CONSTRAINT "lead_merge_records_undone_by_user_id_fk"
        FOREIGN KEY ("undone_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key lead_merge_records.undone_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_recordings
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_recordings'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_recordings.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_recordings'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_recordings.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_recordings'::regclass AND con.contype = 'f' AND att.attname = 'call_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_call_id_fk"
        FOREIGN KEY ("call_id") REFERENCES "calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_recordings.call_id -> calls.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_recordings'::regclass AND con.contype = 'f' AND att.attname = 'transcript_requested_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_transcript_requested_by_user_id_fk"
        FOREIGN KEY ("transcript_requested_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_recordings.transcript_requested_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_recordings'::regclass AND con.contype = 'f' AND att.attname = 'last_playback_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_last_playback_by_user_id_fk"
        FOREIGN KEY ("last_playback_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_recordings.last_playback_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- org_sender_assignments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'org_sender_assignments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "org_sender_assignments" ADD CONSTRAINT "org_sender_assignments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key org_sender_assignments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'org_sender_assignments'::regclass AND con.contype = 'f' AND att.attname = 'sender_identity_id'
  ) THEN
    BEGIN
      ALTER TABLE "org_sender_assignments" ADD CONSTRAINT "org_sender_assignments_sender_identity_id_fk"
        FOREIGN KEY ("sender_identity_id") REFERENCES "sender_identities"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key org_sender_assignments.sender_identity_id -> sender_identities.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'org_sender_assignments'::regclass AND con.contype = 'f' AND att.attname = 'assigned_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "org_sender_assignments" ADD CONSTRAINT "org_sender_assignments_assigned_by_user_id_fk"
        FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key org_sender_assignments.assigned_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- campaigns
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaigns'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaigns.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaigns'::regclass AND con.contype = 'f' AND att.attname = 'segment_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_segment_id_fk"
        FOREIGN KEY ("segment_id") REFERENCES "lead_segments"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaigns.segment_id -> lead_segments.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaigns'::regclass AND con.contype = 'f' AND att.attname = 'sender_identity_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_sender_identity_id_fk"
        FOREIGN KEY ("sender_identity_id") REFERENCES "sender_identities"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaigns.sender_identity_id -> sender_identities.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaigns'::regclass AND con.contype = 'f' AND att.attname = 'domain_identity_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_domain_identity_id_fk"
        FOREIGN KEY ("domain_identity_id") REFERENCES "domain_identities"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaigns.domain_identity_id -> domain_identities.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaigns'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaigns.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- campaign_recipients
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaign_recipients'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaign_recipients.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaign_recipients'::regclass AND con.contype = 'f' AND att.attname = 'campaign_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_campaign_id_fk"
        FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaign_recipients.campaign_id -> campaigns.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'campaign_recipients'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key campaign_recipients.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_consents
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_consents'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_consents" ADD CONSTRAINT "email_consents_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_consents.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_consents'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_consents" ADD CONSTRAINT "email_consents_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_consents.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_consents'::regclass AND con.contype = 'f' AND att.attname = 'recorded_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_consents" ADD CONSTRAINT "email_consents_recorded_by_user_id_fk"
        FOREIGN KEY ("recorded_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_consents.recorded_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_suppressions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_suppressions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_suppressions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_suppressions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_suppressions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_suppressions'::regclass AND con.contype = 'f' AND att.attname = 'lifted_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_lifted_by_user_id_fk"
        FOREIGN KEY ("lifted_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_suppressions.lifted_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- email_send_attempts
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_send_attempts'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD CONSTRAINT "email_send_attempts_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_send_attempts.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_send_attempts'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD CONSTRAINT "email_send_attempts_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_send_attempts.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_send_attempts'::regclass AND con.contype = 'f' AND att.attname = 'campaign_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD CONSTRAINT "email_send_attempts_campaign_id_fk"
        FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_send_attempts.campaign_id -> campaigns.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_send_attempts'::regclass AND con.contype = 'f' AND att.attname = 'campaign_recipient_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD CONSTRAINT "email_send_attempts_campaign_recipient_id_fk"
        FOREIGN KEY ("campaign_recipient_id") REFERENCES "campaign_recipients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_send_attempts.campaign_recipient_id -> campaign_recipients.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'email_send_attempts'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "email_send_attempts" ADD CONSTRAINT "email_send_attempts_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key email_send_attempts.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ===========================================================================
-- Phase 4: indexes (unique indexes guarded against legacy duplicates)
-- ===========================================================================

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "custom_field_definitions_org_key_uniq" ON "custom_field_definitions" ("organization_id", "key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index custom_field_definitions_org_key_uniq on custom_field_definitions not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "custom_field_definitions_org_sort_idx" ON "custom_field_definitions" ("organization_id", "sort_order", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_custom_field_values_org_lead_field_uniq" ON "lead_custom_field_values" ("organization_id", "lead_id", "field_definition_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_custom_field_values_org_lead_field_uniq on lead_custom_field_values not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "lead_custom_field_values_org_field_idx" ON "lead_custom_field_values" ("organization_id", "field_definition_id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_tags_org_slug_uniq" ON "lead_tags" ("organization_id", "slug");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_tags_org_slug_uniq on lead_tags not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_tag_assignments_org_lead_tag_uniq" ON "lead_tag_assignments" ("organization_id", "lead_id", "tag_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_tag_assignments_org_lead_tag_uniq on lead_tag_assignments not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "lead_tag_assignments_org_tag_idx" ON "lead_tag_assignments" ("organization_id", "tag_id");

CREATE INDEX IF NOT EXISTS "lead_segments_org_idx" ON "lead_segments" ("organization_id", "id");

CREATE INDEX IF NOT EXISTS "lead_saved_views_org_owner_idx" ON "lead_saved_views" ("organization_id", "owner_user_id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "pipelines_org_slug_uniq" ON "pipelines" ("organization_id", "slug");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index pipelines_org_slug_uniq on pipelines not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "pipelines_org_default_uniq" ON "pipelines" ("organization_id") WHERE "is_default" = true AND "archived_at" IS NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index pipelines_org_default_uniq on pipelines not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "pipeline_stages_pipeline_key_uniq" ON "pipeline_stages" ("pipeline_id", "stage_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index pipeline_stages_pipeline_key_uniq on pipeline_stages not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "pipeline_stages_org_pipeline_sort_idx" ON "pipeline_stages" ("organization_id", "pipeline_id", "sort_order", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_lead_uniq" ON "lead_pipeline_assignments" ("organization_id", "lead_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_pipeline_assignments_org_lead_uniq on lead_pipeline_assignments not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_pipeline_stage_idx" ON "lead_pipeline_assignments" ("organization_id", "pipeline_id", "stage_id");

CREATE INDEX IF NOT EXISTS "lead_pipeline_assignments_org_sla_idx" ON "lead_pipeline_assignments" ("organization_id", "sla_due_at");

CREATE INDEX IF NOT EXISTS "assignment_rules_org_priority_idx" ON "assignment_rules" ("organization_id", "priority", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_import_runs_org_idempotency_uniq" ON "lead_import_runs" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_import_runs_org_idempotency_uniq on lead_import_runs not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "lead_import_runs_org_status_idx" ON "lead_import_runs" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_contact_verifications_org_lead_channel_uniq" ON "lead_contact_verifications" ("organization_id", "lead_id", "channel");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_contact_verifications_org_lead_channel_uniq on lead_contact_verifications not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "lead_enrichments_org_lead_provider_uniq" ON "lead_enrichments" ("organization_id", "lead_id", "provider");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index lead_enrichments_org_lead_provider_uniq on lead_enrichments not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "lead_merge_records_org_status_idx" ON "lead_merge_records" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "lead_merge_records_org_survivor_idx" ON "lead_merge_records" ("organization_id", "survivor_lead_id");

CREATE INDEX IF NOT EXISTS "call_recordings_org_lead_idx" ON "call_recordings" ("organization_id", "lead_id", "id");

CREATE INDEX IF NOT EXISTS "call_recordings_org_telnyx_recording_idx" ON "call_recordings" ("organization_id", "telnyx_recording_id");

CREATE INDEX IF NOT EXISTS "call_recordings_org_call_control_idx" ON "call_recordings" ("organization_id", "call_control_id");

CREATE INDEX IF NOT EXISTS "org_sender_assignments_org_channel_idx" ON "org_sender_assignments" ("organization_id", "channel", "purpose");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "campaigns_org_idempotency_uniq" ON "campaigns" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index campaigns_org_idempotency_uniq on campaigns not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "campaigns_org_status_idx" ON "campaigns" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "campaign_recipients_org_campaign_lead_uniq" ON "campaign_recipients" ("organization_id", "campaign_id", "lead_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index campaign_recipients_org_campaign_lead_uniq on campaign_recipients not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "campaign_recipients_org_campaign_status_idx" ON "campaign_recipients" ("organization_id", "campaign_id", "status");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "email_consents_org_email_uniq" ON "email_consents" ("organization_id", "normalized_email");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index email_consents_org_email_uniq on email_consents not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "email_suppressions_org_email_uniq" ON "email_suppressions" ("organization_id", "normalized_email");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index email_suppressions_org_email_uniq on email_suppressions not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "email_send_attempts_org_idempotency_uniq" ON "email_send_attempts" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index email_send_attempts_org_idempotency_uniq on email_send_attempts not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "email_send_attempts_org_status_idx" ON "email_send_attempts" ("organization_id", "status", "id");

-- ===========================================================================
-- Phase 5: row level security (FORCE + tenant_isolation, every table)
-- ===========================================================================

-- custom_field_definitions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "custom_field_definitions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "custom_field_definitions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "custom_field_definitions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "custom_field_definitions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_custom_field_values
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_custom_field_values" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_custom_field_values" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_custom_field_values"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_custom_field_values"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_tags
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_tags" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_tags" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_tags"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_tags"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_tag_assignments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_tag_assignments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_tag_assignments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_tag_assignments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_tag_assignments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_segments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_segments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_segments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_segments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_segments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_saved_views
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_saved_views" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_saved_views" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_saved_views"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_saved_views"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- pipelines
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "pipelines" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "pipelines" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "pipelines"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "pipelines"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- pipeline_stages
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "pipeline_stages" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "pipeline_stages" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "pipeline_stages"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "pipeline_stages"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_pipeline_assignments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_pipeline_assignments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_pipeline_assignments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_pipeline_assignments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_pipeline_assignments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- assignment_rules
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "assignment_rules" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "assignment_rules" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "assignment_rules"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "assignment_rules"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_import_runs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_import_runs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_import_runs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_import_runs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_import_runs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_contact_verifications
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_contact_verifications" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_contact_verifications" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_contact_verifications"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_contact_verifications"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_enrichments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_enrichments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_enrichments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_enrichments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_enrichments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- lead_merge_records
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "lead_merge_records" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "lead_merge_records" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "lead_merge_records"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "lead_merge_records"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- call_recordings
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "call_recordings" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "call_recordings" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "call_recordings"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "call_recordings"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- org_sender_assignments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "org_sender_assignments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "org_sender_assignments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "org_sender_assignments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "org_sender_assignments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- campaigns
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "campaigns" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "campaigns" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "campaigns"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "campaigns"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- campaign_recipients
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "campaign_recipients" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "campaign_recipients" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "campaign_recipients"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "campaign_recipients"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- email_consents
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "email_consents" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "email_consents" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "email_consents"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "email_consents"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- email_suppressions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "email_suppressions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "email_suppressions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "email_suppressions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "email_suppressions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- email_send_attempts
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "email_send_attempts" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "email_send_attempts" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "email_send_attempts"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "email_send_attempts"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;
