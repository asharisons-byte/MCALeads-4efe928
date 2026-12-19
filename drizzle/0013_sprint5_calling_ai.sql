-- Migration 0013: Sprint 5 calling + AI (MCA-036 inbound voice
-- routing/IVR/voicemail with the Sophia agent on the operator's LOCAL
-- HOME PC via Telnyx SIP trunk, MCA-037 number pools + reputation,
-- MCA-038 power dialer + dispositions, MCA-040 link tracking +
-- conversation SLA, MCA-041 Sophia config versioning + evals,
-- MCA-042 AI disclosure / AMD / human handoff / QA, MCA-043 server
-- agent runtime + approvals, MCA-045 AI SMS governance, MCA-047
-- sequences + unified inbox, MCA-048 native workflow builder).
-- Additive only and idempotent; re-running the whole file is safe.
-- Apply via the server-side migration runner (Settings -> Database
-- Migrations, director-only) on staging first; do not paste into the
-- Neon SQL editor (pastes truncated mid-file, which is how the
-- partial states below arose).
--
-- ROBUSTNESS AGAINST PRE-EXISTING PARTIAL / LEGACY TABLES
-- (live staging failure 2026-12-20: status 3/43 tables, run stopped
-- at statement 9 with column "lead_id" does not exist — a legacy
-- runtime-created inbound_calls table predating Sprint 5, see
-- migration 0009, made the create-table step skip it, and the
-- lead index then failed). This file is therefore phased so it
-- completes against ANY pre-existing version of its 43 tables:
--
-- Phase 1 (per table, dependency order): create the table if
--   absent (full fresh-install shape), then ONE ALTER TABLE adding EVERY
--   column with ADD COLUMN IF NOT EXISTS (type + default, never
--   NOT NULL, never an inline foreign key). A legacy table missing
--   columns gains them all here, before anything references them.
--   - Columns whose fresh shape is NOT NULL WITH a default are
--     added with that default (existing rows are filled by it).
--   - NOT NULL columns WITHOUT a default (e.g. organization_id,
--     name, call_control_id) are added NULLABLE on a legacy table:
--     no sentinel values are fabricated and no organisation is
--     invented for legacy rows. The app always writes these columns;
--     legacy rows with NULL organization_id stay invisible to org
--     RLS contexts (service context only), as under migration 0009.
-- Phase 1.5 (one guarded DO block): inbound_calls UUID alignment.
--   The legacy runtime-created inbound_calls has id uuid (confirmed
--   live on staging 2026-12-20: 43/43 tables, 290/290 statements, 5
--   FK warnings because the five inbound_call_id columns were created
--   integer). Fresh shape is therefore inbound_calls.id uuid PRIMARY
--   KEY DEFAULT gen_random_uuid() and uuid inbound_call_id columns.
--   On re-run against an already-applied integer inbound_call_id,
--   the column converts to uuid ONLY when empty/all-NULL; non-null
--   integer values warn by name and are left untouched. An integer
--   inbound_calls.id (earlier 0013 fresh shape) converts only when
--   the table has no non-null ids; real rows warn and are never
--   converted/dropped/rewritten. A uuid inbound_calls.id (legacy /
--   production) is never altered except gaining a gen_random_uuid()
--   default when it has none.
-- Phase 2 (per table, DO block): backfill NULLs from the default
--   and SET NOT NULL for defaulted NOT NULL columns, and add the
--   primary key on "id" if the table has none. Each step is
--   exception-guarded: a failure raises an MCA_MIGRATION_WARNING
--   notice (surfaced by the runner in the result + audit) instead
--   of aborting the migration.
-- Phase 3 (per table, DO block): foreign keys are added as named
--   constraints (<table>_<column>_fk, ON DELETE CASCADE preserved
--   where the design has it), skipped if any FK already covers the
--   column (e.g. inline FKs from an earlier partial apply).
--   Orphan legacy rows / missing referenced tables / type
--   mismatches raise MCA_MIGRATION_WARNING and leave that one FK
--   unadded — clean the data and re-run to add it. On a fresh
--   install every FK is added, so the final schema matches the
--   original inline-REFERENCES design.
-- Phase 4: indexes. Plain indexes run directly (all columns exist
--   by now). UNIQUE indexes are exception-guarded DO blocks:
--   legacy duplicate rows raise MCA_MIGRATION_WARNING naming the
--   index instead of aborting; dedupe and re-run to create it.
--   (Until then ON CONFLICT inserts relying on that index will
--   error at runtime — the warning is the signal to fix the data,
--   uniqueness is never silently dropped on a fresh install.)
-- Phase 5 (per table, DO block): ENABLE + FORCE row level security
--   and the tenant_isolation policy keyed on
--   app.current_organization_id ('service' bypass for service
--   bookkeeping only; unset = fail closed), matching 0008-0012.
--   App-level organisation filtering remains primary.
--
-- Design notes:
-- - Sophia runs on a local home PC: sophia_agents stores only a token
--   HASH (never the token), heartbeat freshness and capabilities. The
--   PC agent polls/heartbeats OUTBOUND; no inbound port is opened.
-- - SIP credentials/passwords are deliberately stored NOWHERE in
--   this schema (no such column): they live only in Telnyx and on
--   the home PC. sip_destination/trunk fields are plain references.
-- - Voicemail audio stays at Telnyx (metadata/reference only, same
--   rule as call_recordings in 0012): no audio/blob/download-URL
--   column anywhere below.
-- - Number reputation defaults to 'unknown'; a spam flag is recorded
--   only from a provider signal or a named manual attestation, never
--   fabricated by the app.
-- - Eval scores / AI drafts exist only when the env-configured
--   provider actually ran; unconfigured = recorded unavailable.
-- - Pre-migration the API reads degrade to empty lists with
--   storeAvailable=false and mutations fail closed (503
--   CALLING_STORE_UNAVAILABLE); inbound webhooks never dead-air a
--   caller because routing storage is unavailable.

-- ===========================================================================
-- Phase 1: create tables + add every column (legacy-table proof)
-- ===========================================================================

-- gen_random_uuid() is core since PostgreSQL 13; pgcrypto provides
-- it on older versions. Guarded: a permission failure warns instead
-- of aborting (the app also generates inbound-call UUIDs itself).
DO $mca$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pgcrypto extension not created (%); relying on core gen_random_uuid() (PostgreSQL 13+)', SQLERRM;
  END;
END
$mca$;

-- sophia_agents
CREATE TABLE IF NOT EXISTS "sophia_agents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "agent_key" text NOT NULL,
  "token_hash" text,
  "status" text NOT NULL DEFAULT 'registered',
  "capabilities" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "agent_version" text,
  "last_heartbeat_at" timestamp,
  "registered_at" timestamp,
  "revoked_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sophia_agents"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "agent_key" text,
  ADD COLUMN IF NOT EXISTS "token_hash" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'registered',
  ADD COLUMN IF NOT EXISTS "capabilities" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "agent_version" text,
  ADD COLUMN IF NOT EXISTS "last_heartbeat_at" timestamp,
  ADD COLUMN IF NOT EXISTS "registered_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- inbound_routing_configs
CREATE TABLE IF NOT EXISTS "inbound_routing_configs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "called_number_e164" text,
  "name" text NOT NULL,
  "greeting" text NOT NULL,
  "menu_options" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "business_hours" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "timezone" text NOT NULL DEFAULT 'America/New_York',
  "route_to_sophia" boolean NOT NULL DEFAULT true,
  "voicemail_enabled" boolean NOT NULL DEFAULT true,
  "voicemail_prompt" text,
  "after_hours_prompt" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "called_number_e164" text,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "greeting" text,
  ADD COLUMN IF NOT EXISTS "menu_options" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "business_hours" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "timezone" text DEFAULT 'America/New_York',
  ADD COLUMN IF NOT EXISTS "route_to_sophia" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "voicemail_enabled" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "voicemail_prompt" text,
  ADD COLUMN IF NOT EXISTS "after_hours_prompt" text,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "sip_destination" text,
  ADD COLUMN IF NOT EXISTS "sip_trunk_id" text,
  ADD COLUMN IF NOT EXISTS "sip_trunk_name" text,
  ADD COLUMN IF NOT EXISTS "sip_ring_timeout_seconds" integer,
  ADD COLUMN IF NOT EXISTS "sip_fallback_mode" text,
  ADD COLUMN IF NOT EXISTS "sip_no_answer_action" text;

-- inbound_calls
CREATE TABLE IF NOT EXISTS "inbound_calls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" integer NOT NULL,
  "call_control_id" text NOT NULL,
  "call_session_id" text,
  "call_leg_id" text,
  "from_number" text,
  "to_number" text,
  "lead_id" integer,
  "agent_id" integer,
  "status" text NOT NULL DEFAULT 'ringing',
  "routing_decision" text NOT NULL DEFAULT 'unrouted',
  "routing_reason" text,
  "ivr_choice" text,
  "disposition" text,
  "summary" text,
  "transcript_status" text NOT NULL DEFAULT 'none',
  "duration_seconds" integer,
  "started_at" timestamp,
  "answered_at" timestamp,
  "ended_at" timestamp,
  "source_event_id" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "id" uuid DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "call_control_id" text,
  ADD COLUMN IF NOT EXISTS "call_session_id" text,
  ADD COLUMN IF NOT EXISTS "call_leg_id" text,
  ADD COLUMN IF NOT EXISTS "from_number" text,
  ADD COLUMN IF NOT EXISTS "to_number" text,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "agent_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'ringing',
  ADD COLUMN IF NOT EXISTS "routing_decision" text DEFAULT 'unrouted',
  ADD COLUMN IF NOT EXISTS "routing_reason" text,
  ADD COLUMN IF NOT EXISTS "ivr_choice" text,
  ADD COLUMN IF NOT EXISTS "disposition" text,
  ADD COLUMN IF NOT EXISTS "summary" text,
  ADD COLUMN IF NOT EXISTS "transcript_status" text DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "duration_seconds" integer,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "answered_at" timestamp,
  ADD COLUMN IF NOT EXISTS "ended_at" timestamp,
  ADD COLUMN IF NOT EXISTS "source_event_id" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer,
  ADD COLUMN IF NOT EXISTS "transport" text,
  ADD COLUMN IF NOT EXISTS "sip_destination" text,
  ADD COLUMN IF NOT EXISTS "sip_trunk_id" text,
  ADD COLUMN IF NOT EXISTS "agent_online_at_routing" boolean,
  ADD COLUMN IF NOT EXISTS "hangup_cause" text,
  ADD COLUMN IF NOT EXISTS "sip_response_code" integer;

-- voicemail_messages
CREATE TABLE IF NOT EXISTS "voicemail_messages" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "inbound_call_id" uuid,
  "lead_id" integer,
  "from_number" text,
  "to_number" text,
  "telnyx_recording_id" text,
  "call_control_id" text,
  "duration_seconds" integer,
  "status" text NOT NULL DEFAULT 'new',
  "transcript_status" text NOT NULL DEFAULT 'none',
  "transcript_text" text,
  "transcript_provider" text,
  "task_id" integer,
  "notification_id" integer,
  "received_at" timestamp,
  "listened_at" timestamp,
  "listened_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "voicemail_messages"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "inbound_call_id" uuid,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "from_number" text,
  ADD COLUMN IF NOT EXISTS "to_number" text,
  ADD COLUMN IF NOT EXISTS "telnyx_recording_id" text,
  ADD COLUMN IF NOT EXISTS "call_control_id" text,
  ADD COLUMN IF NOT EXISTS "duration_seconds" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS "transcript_status" text DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "transcript_text" text,
  ADD COLUMN IF NOT EXISTS "transcript_provider" text,
  ADD COLUMN IF NOT EXISTS "task_id" integer,
  ADD COLUMN IF NOT EXISTS "notification_id" integer,
  ADD COLUMN IF NOT EXISTS "received_at" timestamp,
  ADD COLUMN IF NOT EXISTS "listened_at" timestamp,
  ADD COLUMN IF NOT EXISTS "listened_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- call_followup_tasks
CREATE TABLE IF NOT EXISTS "call_followup_tasks" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "inbound_call_id" uuid,
  "voicemail_id" integer,
  "title" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'open',
  "priority" text NOT NULL DEFAULT 'high',
  "due_at" timestamp,
  "assigned_user_id" integer,
  "completed_at" timestamp,
  "completed_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "call_followup_tasks"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "inbound_call_id" uuid,
  ADD COLUMN IF NOT EXISTS "voicemail_id" integer,
  ADD COLUMN IF NOT EXISTS "title" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "priority" text DEFAULT 'high',
  ADD COLUMN IF NOT EXISTS "due_at" timestamp,
  ADD COLUMN IF NOT EXISTS "assigned_user_id" integer,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- call_notifications
CREATE TABLE IF NOT EXISTS "call_notifications" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "user_id" integer,
  "type" text NOT NULL,
  "title" text NOT NULL,
  "message" text NOT NULL,
  "status" text NOT NULL DEFAULT 'unread',
  "related_type" text,
  "related_id" text,
  "read_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "call_notifications"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "type" text,
  ADD COLUMN IF NOT EXISTS "title" text,
  ADD COLUMN IF NOT EXISTS "message" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'unread',
  ADD COLUMN IF NOT EXISTS "related_type" text,
  ADD COLUMN IF NOT EXISTS "related_id" text,
  ADD COLUMN IF NOT EXISTS "read_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- agent_call_syncs
CREATE TABLE IF NOT EXISTS "agent_call_syncs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "agent_id" integer,
  "lead_id" integer,
  "inbound_call_id" uuid,
  "idempotency_key" text NOT NULL,
  "external_call_id" text,
  "outcome" text,
  "disposition" text,
  "summary" text,
  "transcript" text,
  "duration_seconds" integer,
  "recording_telnyx_id" text,
  "recording_call_control_id" text,
  "payload_hash" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "agent_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "inbound_call_id" uuid,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "external_call_id" text,
  ADD COLUMN IF NOT EXISTS "outcome" text,
  ADD COLUMN IF NOT EXISTS "disposition" text,
  ADD COLUMN IF NOT EXISTS "summary" text,
  ADD COLUMN IF NOT EXISTS "transcript" text,
  ADD COLUMN IF NOT EXISTS "duration_seconds" integer,
  ADD COLUMN IF NOT EXISTS "recording_telnyx_id" text,
  ADD COLUMN IF NOT EXISTS "recording_call_control_id" text,
  ADD COLUMN IF NOT EXISTS "payload_hash" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "sophia_config_version_id" integer,
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer,
  ADD COLUMN IF NOT EXISTS "latency_ms" integer,
  ADD COLUMN IF NOT EXISTS "barge_in_count" integer,
  ADD COLUMN IF NOT EXISTS "transport" text,
  ADD COLUMN IF NOT EXISTS "sip_destination" text;

-- number_pools
CREATE TABLE IF NOT EXISTS "number_pools" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "purpose" text NOT NULL DEFAULT 'voice',
  "rotation_strategy" text NOT NULL DEFAULT 'round_robin',
  "local_presence" boolean NOT NULL DEFAULT true,
  "daily_cap_per_number" integer,
  "is_active" boolean NOT NULL DEFAULT true,
  "last_selected_member_id" integer,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "number_pools"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "purpose" text DEFAULT 'voice',
  ADD COLUMN IF NOT EXISTS "rotation_strategy" text DEFAULT 'round_robin',
  ADD COLUMN IF NOT EXISTS "local_presence" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "daily_cap_per_number" integer,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "last_selected_member_id" integer,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- number_pool_members
CREATE TABLE IF NOT EXISTS "number_pool_members" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "pool_id" integer NOT NULL,
  "sender_identity_id" integer,
  "phone_e164" text NOT NULL,
  "status" text NOT NULL DEFAULT 'active',
  "reputation_status" text NOT NULL DEFAULT 'unknown',
  "reputation_source" text NOT NULL DEFAULT 'unknown',
  "reputation_note" text,
  "attested_by" text,
  "attested_at" timestamp,
  "daily_cap" integer,
  "selections_today" integer NOT NULL DEFAULT 0,
  "selections_date" text,
  "total_selections" integer NOT NULL DEFAULT 0,
  "last_selected_at" timestamp,
  "quarantined_at" timestamp,
  "quarantine_reason" text,
  "paused_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "number_pool_members"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "pool_id" integer,
  ADD COLUMN IF NOT EXISTS "sender_identity_id" integer,
  ADD COLUMN IF NOT EXISTS "phone_e164" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "reputation_status" text DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS "reputation_source" text DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS "reputation_note" text,
  ADD COLUMN IF NOT EXISTS "attested_by" text,
  ADD COLUMN IF NOT EXISTS "attested_at" timestamp,
  ADD COLUMN IF NOT EXISTS "daily_cap" integer,
  ADD COLUMN IF NOT EXISTS "selections_today" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "selections_date" text,
  ADD COLUMN IF NOT EXISTS "total_selections" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_selected_at" timestamp,
  ADD COLUMN IF NOT EXISTS "quarantined_at" timestamp,
  ADD COLUMN IF NOT EXISTS "quarantine_reason" text,
  ADD COLUMN IF NOT EXISTS "paused_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- number_reputation_events
CREATE TABLE IF NOT EXISTS "number_reputation_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "pool_member_id" integer NOT NULL,
  "phone_e164" text NOT NULL,
  "signal" text NOT NULL,
  "source" text NOT NULL,
  "detail" text,
  "recorded_by_user_id" integer,
  "recorded_by_label" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "number_reputation_events"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "pool_member_id" integer,
  ADD COLUMN IF NOT EXISTS "phone_e164" text,
  ADD COLUMN IF NOT EXISTS "signal" text,
  ADD COLUMN IF NOT EXISTS "source" text,
  ADD COLUMN IF NOT EXISTS "detail" text,
  ADD COLUMN IF NOT EXISTS "recorded_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "recorded_by_label" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- dialer_sessions
CREATE TABLE IF NOT EXISTS "dialer_sessions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "audience_type" text NOT NULL DEFAULT 'lead_ids',
  "segment_id" integer,
  "lead_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "pool_id" integer,
  "concurrency_cap" integer NOT NULL DEFAULT 1,
  "agent_ready" boolean NOT NULL DEFAULT false,
  "created_by_user_id" integer,
  "started_at" timestamp,
  "paused_at" timestamp,
  "completed_at" timestamp,
  "cancelled_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "dialer_sessions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "audience_type" text DEFAULT 'lead_ids',
  ADD COLUMN IF NOT EXISTS "segment_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_ids" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "pool_id" integer,
  ADD COLUMN IF NOT EXISTS "concurrency_cap" integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "agent_ready" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "paused_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "cancelled_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- dialer_queue_items
CREATE TABLE IF NOT EXISTS "dialer_queue_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "session_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "phone_e164" text,
  "status" text NOT NULL DEFAULT 'queued',
  "block_code" text,
  "block_reason" text,
  "job_id" integer,
  "pool_member_id" integer,
  "from_number" text,
  "disposition" text,
  "disposition_note" text,
  "amd_result" text,
  "provider_call_id" text,
  "attempts" integer NOT NULL DEFAULT 0,
  "queued_at" timestamp,
  "dialed_at" timestamp,
  "answered_at" timestamp,
  "completed_at" timestamp,
  "idempotency_key" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "dialer_queue_items"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "session_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "phone_e164" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "block_code" text,
  ADD COLUMN IF NOT EXISTS "block_reason" text,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "pool_member_id" integer,
  ADD COLUMN IF NOT EXISTS "from_number" text,
  ADD COLUMN IF NOT EXISTS "disposition" text,
  ADD COLUMN IF NOT EXISTS "disposition_note" text,
  ADD COLUMN IF NOT EXISTS "amd_result" text,
  ADD COLUMN IF NOT EXISTS "provider_call_id" text,
  ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "queued_at" timestamp,
  ADD COLUMN IF NOT EXISTS "dialed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "answered_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer;

-- call_disposition_records
CREATE TABLE IF NOT EXISTS "call_disposition_records" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "inbound_call_id" uuid,
  "dialer_item_id" integer,
  "disposition" text NOT NULL,
  "note" text,
  "recorded_by_user_id" integer,
  "recorded_by_label" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "call_disposition_records"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "inbound_call_id" uuid,
  ADD COLUMN IF NOT EXISTS "dialer_item_id" integer,
  ADD COLUMN IF NOT EXISTS "disposition" text,
  ADD COLUMN IF NOT EXISTS "note" text,
  ADD COLUMN IF NOT EXISTS "recorded_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "recorded_by_label" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- tracked_links
CREATE TABLE IF NOT EXISTS "tracked_links" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "code" text NOT NULL,
  "destination_url" text NOT NULL,
  "channel" text NOT NULL DEFAULT 'sms',
  "campaign_id" integer,
  "lead_id" integer,
  "label" text,
  "status" text NOT NULL DEFAULT 'active',
  "expires_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "tracked_links"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "code" text,
  ADD COLUMN IF NOT EXISTS "destination_url" text,
  ADD COLUMN IF NOT EXISTS "channel" text DEFAULT 'sms',
  ADD COLUMN IF NOT EXISTS "campaign_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "label" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- link_click_events
CREATE TABLE IF NOT EXISTS "link_click_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "tracked_link_id" integer NOT NULL,
  "lead_id" integer,
  "campaign_id" integer,
  "channel" text,
  "user_agent" text,
  "referer" text,
  "ip_hash" text,
  "is_bot" boolean NOT NULL DEFAULT false,
  "bot_reason" text,
  "is_prefetch" boolean NOT NULL DEFAULT false,
  "clicked_at" timestamp NOT NULL DEFAULT now(),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "link_click_events"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "tracked_link_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "campaign_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text,
  ADD COLUMN IF NOT EXISTS "user_agent" text,
  ADD COLUMN IF NOT EXISTS "referer" text,
  ADD COLUMN IF NOT EXISTS "ip_hash" text,
  ADD COLUMN IF NOT EXISTS "is_bot" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "bot_reason" text,
  ADD COLUMN IF NOT EXISTS "is_prefetch" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "clicked_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- conversation_sla_policies
CREATE TABLE IF NOT EXISTS "conversation_sla_policies" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "channel" text NOT NULL DEFAULT 'any',
  "first_response_minutes" integer NOT NULL DEFAULT 15,
  "escalation_after_minutes" integer,
  "is_active" boolean NOT NULL DEFAULT true,
  "is_default" boolean NOT NULL DEFAULT false,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "conversation_sla_policies"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "channel" text DEFAULT 'any',
  ADD COLUMN IF NOT EXISTS "first_response_minutes" integer DEFAULT 15,
  ADD COLUMN IF NOT EXISTS "escalation_after_minutes" integer,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "is_default" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- conversation_sla_timers
CREATE TABLE IF NOT EXISTS "conversation_sla_timers" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "conversation_key" text NOT NULL,
  "lead_id" integer,
  "channel" text NOT NULL DEFAULT 'sms',
  "policy_id" integer,
  "assigned_user_id" integer,
  "status" text NOT NULL DEFAULT 'pending',
  "started_at" timestamp NOT NULL DEFAULT now(),
  "due_at" timestamp NOT NULL,
  "last_inbound_at" timestamp,
  "first_response_at" timestamp,
  "responded_by_user_id" integer,
  "breached_at" timestamp,
  "escalated_at" timestamp,
  "escalation_level" integer NOT NULL DEFAULT 0,
  "closed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "conversation_sla_timers"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "conversation_key" text,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text DEFAULT 'sms',
  ADD COLUMN IF NOT EXISTS "policy_id" integer,
  ADD COLUMN IF NOT EXISTS "assigned_user_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "started_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "due_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_inbound_at" timestamp,
  ADD COLUMN IF NOT EXISTS "first_response_at" timestamp,
  ADD COLUMN IF NOT EXISTS "responded_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "breached_at" timestamp,
  ADD COLUMN IF NOT EXISTS "escalated_at" timestamp,
  ADD COLUMN IF NOT EXISTS "escalation_level" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "closed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sophia_config_versions
CREATE TABLE IF NOT EXISTS "sophia_config_versions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "version" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "prompt" text NOT NULL DEFAULT '',
  "voice" text,
  "knowledge_refs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "tools" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "disclosure_script" text,
  "disclosure_required" boolean NOT NULL DEFAULT true,
  "amd_policy" text NOT NULL DEFAULT 'hangup',
  "voicemail_drop_script" text,
  "eval_gate_required" boolean NOT NULL DEFAULT false,
  "eval_pass_threshold_percent" integer,
  "notes" text,
  "created_by_user_id" integer,
  "published_by_user_id" integer,
  "published_at" timestamp,
  "superseded_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sophia_config_versions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "version" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "prompt" text DEFAULT '',
  ADD COLUMN IF NOT EXISTS "voice" text,
  ADD COLUMN IF NOT EXISTS "knowledge_refs" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "tools" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "disclosure_script" text,
  ADD COLUMN IF NOT EXISTS "disclosure_required" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "amd_policy" text DEFAULT 'hangup',
  ADD COLUMN IF NOT EXISTS "voicemail_drop_script" text,
  ADD COLUMN IF NOT EXISTS "eval_gate_required" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "eval_pass_threshold_percent" integer,
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "published_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "published_at" timestamp,
  ADD COLUMN IF NOT EXISTS "superseded_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sophia_eval_cases
CREATE TABLE IF NOT EXISTS "sophia_eval_cases" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "input" text NOT NULL,
  "expected" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sophia_eval_cases"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "input" text,
  ADD COLUMN IF NOT EXISTS "expected" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sophia_eval_runs
CREATE TABLE IF NOT EXISTS "sophia_eval_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "config_version_id" integer NOT NULL,
  "config_version" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'unavailable',
  "provider_name" text,
  "total_cases" integer NOT NULL DEFAULT 0,
  "passed_cases" integer NOT NULL DEFAULT 0,
  "score_percent" integer,
  "latency_ms" integer,
  "barge_in_count" integer,
  "error" text,
  "created_by_user_id" integer,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sophia_eval_runs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "config_version_id" integer,
  ADD COLUMN IF NOT EXISTS "config_version" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'unavailable',
  ADD COLUMN IF NOT EXISTS "provider_name" text,
  ADD COLUMN IF NOT EXISTS "total_cases" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "passed_cases" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "score_percent" integer,
  ADD COLUMN IF NOT EXISTS "latency_ms" integer,
  ADD COLUMN IF NOT EXISTS "barge_in_count" integer,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sophia_eval_case_results
CREATE TABLE IF NOT EXISTS "sophia_eval_case_results" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "eval_run_id" integer NOT NULL,
  "eval_case_id" integer,
  "case_name" text,
  "status" text NOT NULL DEFAULT 'unavailable',
  "response_text" text,
  "checks" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "latency_ms" integer,
  "barge_metrics" jsonb,
  "error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sophia_eval_case_results"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "eval_run_id" integer,
  ADD COLUMN IF NOT EXISTS "eval_case_id" integer,
  ADD COLUMN IF NOT EXISTS "case_name" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'unavailable',
  ADD COLUMN IF NOT EXISTS "response_text" text,
  ADD COLUMN IF NOT EXISTS "checks" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "latency_ms" integer,
  ADD COLUMN IF NOT EXISTS "barge_metrics" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- call_disclosure_logs
CREATE TABLE IF NOT EXISTS "call_disclosure_logs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "call_ref_type" text NOT NULL,
  "call_ref_id" text NOT NULL,
  "lead_id" integer,
  "disclosed" boolean NOT NULL DEFAULT false,
  "disclosed_at" timestamp,
  "script_version" integer,
  "script_text" text,
  "required" boolean NOT NULL DEFAULT true,
  "source" text NOT NULL DEFAULT 'sophia_sync',
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "call_disclosure_logs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "call_ref_type" text,
  ADD COLUMN IF NOT EXISTS "call_ref_id" text,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "disclosed" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "disclosed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "script_version" integer,
  ADD COLUMN IF NOT EXISTS "script_text" text,
  ADD COLUMN IF NOT EXISTS "required" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'sophia_sync',
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- amd_decisions
CREATE TABLE IF NOT EXISTS "amd_decisions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "dialer_item_id" integer,
  "lead_id" integer,
  "provider_call_id" text,
  "amd_result" text NOT NULL,
  "policy" text NOT NULL DEFAULT 'hangup',
  "action_taken" text NOT NULL DEFAULT 'none',
  "voicemail_drop_status" text NOT NULL DEFAULT 'not_attempted',
  "config_version" integer,
  "detail" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "amd_decisions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "dialer_item_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "provider_call_id" text,
  ADD COLUMN IF NOT EXISTS "amd_result" text,
  ADD COLUMN IF NOT EXISTS "policy" text DEFAULT 'hangup',
  ADD COLUMN IF NOT EXISTS "action_taken" text DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS "voicemail_drop_status" text DEFAULT 'not_attempted',
  ADD COLUMN IF NOT EXISTS "config_version" integer,
  ADD COLUMN IF NOT EXISTS "detail" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- human_handoff_requests
CREATE TABLE IF NOT EXISTS "human_handoff_requests" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "inbound_call_id" uuid,
  "dialer_item_id" integer,
  "conversation_key" text,
  "reason" text,
  "priority" text NOT NULL DEFAULT 'normal',
  "status" text NOT NULL DEFAULT 'queued',
  "requested_by_label" text,
  "assigned_user_id" integer,
  "accepted_by_user_id" integer,
  "accepted_at" timestamp,
  "outcome" text,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "human_handoff_requests"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "inbound_call_id" uuid,
  ADD COLUMN IF NOT EXISTS "dialer_item_id" integer,
  ADD COLUMN IF NOT EXISTS "conversation_key" text,
  ADD COLUMN IF NOT EXISTS "reason" text,
  ADD COLUMN IF NOT EXISTS "priority" text DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "requested_by_label" text,
  ADD COLUMN IF NOT EXISTS "assigned_user_id" integer,
  ADD COLUMN IF NOT EXISTS "accepted_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "accepted_at" timestamp,
  ADD COLUMN IF NOT EXISTS "outcome" text,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- qa_reviews
CREATE TABLE IF NOT EXISTS "qa_reviews" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "call_ref_type" text NOT NULL,
  "call_ref_id" text NOT NULL,
  "lead_id" integer,
  "config_version" integer,
  "sample_reason" text NOT NULL DEFAULT 'manual',
  "status" text NOT NULL DEFAULT 'pending',
  "reviewer_user_id" integer,
  "rubric" jsonb,
  "overall_score" double precision,
  "notes" text,
  "reviewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "qa_reviews"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "call_ref_type" text,
  ADD COLUMN IF NOT EXISTS "call_ref_id" text,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "config_version" integer,
  ADD COLUMN IF NOT EXISTS "sample_reason" text DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "reviewer_user_id" integer,
  ADD COLUMN IF NOT EXISTS "rubric" jsonb,
  ADD COLUMN IF NOT EXISTS "overall_score" double precision,
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- server_agents
CREATE TABLE IF NOT EXISTS "server_agents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "agent_key" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "allowed_tools" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "max_steps" integer NOT NULL DEFAULT 10,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "server_agents"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "agent_key" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "allowed_tools" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "max_steps" integer DEFAULT 10,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- agent_runs
CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "server_agent_id" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "input" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "current_step" integer NOT NULL DEFAULT 0,
  "job_id" integer,
  "idempotency_key" text NOT NULL,
  "result" jsonb,
  "error" text,
  "created_by_user_id" integer,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "server_agent_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "input" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "current_step" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- agent_run_steps
CREATE TABLE IF NOT EXISTS "agent_run_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "agent_run_id" integer NOT NULL,
  "step_index" integer NOT NULL,
  "tool" text NOT NULL,
  "args" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "approval_id" integer,
  "external_job_id" integer,
  "result" jsonb,
  "error" text,
  "attempts" integer NOT NULL DEFAULT 0,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "agent_run_steps"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "agent_run_id" integer,
  ADD COLUMN IF NOT EXISTS "step_index" integer,
  ADD COLUMN IF NOT EXISTS "tool" text,
  ADD COLUMN IF NOT EXISTS "args" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "approval_id" integer,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- agent_approval_requests
CREATE TABLE IF NOT EXISTS "agent_approval_requests" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "agent_run_id" integer NOT NULL,
  "agent_run_step_id" integer,
  "server_agent_id" integer NOT NULL,
  "tool" text NOT NULL,
  "action_type" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "requested_at" timestamp NOT NULL DEFAULT now(),
  "expires_at" timestamp,
  "decided_by_user_id" integer,
  "decided_at" timestamp,
  "decision_note" text,
  "external_job_id" integer,
  "execution_result" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "agent_approval_requests"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "agent_run_id" integer,
  ADD COLUMN IF NOT EXISTS "agent_run_step_id" integer,
  ADD COLUMN IF NOT EXISTS "server_agent_id" integer,
  ADD COLUMN IF NOT EXISTS "tool" text,
  ADD COLUMN IF NOT EXISTS "action_type" text,
  ADD COLUMN IF NOT EXISTS "payload" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "requested_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decided_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "decided_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decision_note" text,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "execution_result" jsonb,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_sms_settings
CREATE TABLE IF NOT EXISTS "ai_sms_settings" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "mode" text NOT NULL DEFAULT 'off',
  "auto_confidence_threshold_percent" integer NOT NULL DEFAULT 85,
  "qa_sample_rate_percent" integer NOT NULL DEFAULT 10,
  "system_prompt" text,
  "knowledge_refs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "ai_disclosure_text" text NOT NULL DEFAULT 'Sent by our AI assistant.',
  "config_version" integer NOT NULL DEFAULT 1,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_sms_settings"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "mode" text DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "auto_confidence_threshold_percent" integer DEFAULT 85,
  ADD COLUMN IF NOT EXISTS "qa_sample_rate_percent" integer DEFAULT 10,
  ADD COLUMN IF NOT EXISTS "system_prompt" text,
  ADD COLUMN IF NOT EXISTS "knowledge_refs" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "ai_disclosure_text" text DEFAULT 'Sent by our AI assistant.',
  ADD COLUMN IF NOT EXISTS "config_version" integer DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_sms_drafts
CREATE TABLE IF NOT EXISTS "ai_sms_drafts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer,
  "mode" text NOT NULL,
  "status" text NOT NULL DEFAULT 'suggested',
  "inbound_text" text,
  "draft_text" text,
  "intent" text,
  "confidence_percent" integer,
  "knowledge_refs_used" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "ungrounded_refs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "prompt_trace" text,
  "provider_name" text,
  "model" text,
  "config_version" integer NOT NULL,
  "auto_threshold_percent" integer,
  "gate_code" text,
  "gate_reason" text,
  "park_reason" text,
  "external_job_id" integer,
  "decided_by_user_id" integer,
  "decided_at" timestamp,
  "decision_note" text,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_sms_drafts"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "mode" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'suggested',
  ADD COLUMN IF NOT EXISTS "inbound_text" text,
  ADD COLUMN IF NOT EXISTS "draft_text" text,
  ADD COLUMN IF NOT EXISTS "intent" text,
  ADD COLUMN IF NOT EXISTS "confidence_percent" integer,
  ADD COLUMN IF NOT EXISTS "knowledge_refs_used" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "ungrounded_refs" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "prompt_trace" text,
  ADD COLUMN IF NOT EXISTS "provider_name" text,
  ADD COLUMN IF NOT EXISTS "model" text,
  ADD COLUMN IF NOT EXISTS "config_version" integer,
  ADD COLUMN IF NOT EXISTS "auto_threshold_percent" integer,
  ADD COLUMN IF NOT EXISTS "gate_code" text,
  ADD COLUMN IF NOT EXISTS "gate_reason" text,
  ADD COLUMN IF NOT EXISTS "park_reason" text,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "decided_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "decided_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decision_note" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_sms_qa_samples
CREATE TABLE IF NOT EXISTS "ai_sms_qa_samples" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "draft_id" integer NOT NULL,
  "lead_id" integer,
  "sample_reason" text NOT NULL DEFAULT 'rate_sample',
  "status" text NOT NULL DEFAULT 'pending',
  "score" integer,
  "notes" text,
  "reviewer_user_id" integer,
  "reviewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_sms_qa_samples"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "draft_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "sample_reason" text DEFAULT 'rate_sample',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "score" integer,
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "reviewer_user_id" integer,
  ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sequences
CREATE TABLE IF NOT EXISTS "sequences" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "exit_on_reply" boolean NOT NULL DEFAULT true,
  "exit_on_opt_out" boolean NOT NULL DEFAULT true,
  "exit_dispositions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "goal" jsonb,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sequences"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "exit_on_reply" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "exit_on_opt_out" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "exit_dispositions" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "goal" jsonb,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sequence_steps
CREATE TABLE IF NOT EXISTS "sequence_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "sequence_id" integer NOT NULL,
  "step_index" integer NOT NULL,
  "step_type" text NOT NULL,
  "delay_minutes" integer NOT NULL DEFAULT 0,
  "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sequence_steps"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "sequence_id" integer,
  ADD COLUMN IF NOT EXISTS "step_index" integer,
  ADD COLUMN IF NOT EXISTS "step_type" text,
  ADD COLUMN IF NOT EXISTS "delay_minutes" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "config" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sequence_enrolments
CREATE TABLE IF NOT EXISTS "sequence_enrolments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "sequence_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'active',
  "current_step_index" integer NOT NULL DEFAULT 0,
  "source" text NOT NULL DEFAULT 'manual',
  "segment_id" integer,
  "exit_reason" text,
  "job_id" integer,
  "enrolled_by_user_id" integer,
  "enrolled_at" timestamp NOT NULL DEFAULT now(),
  "next_step_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sequence_enrolments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "sequence_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "current_step_index" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS "segment_id" integer,
  ADD COLUMN IF NOT EXISTS "exit_reason" text,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "enrolled_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "enrolled_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "next_step_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- sequence_step_runs
CREATE TABLE IF NOT EXISTS "sequence_step_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "enrolment_id" integer NOT NULL,
  "sequence_id" integer NOT NULL,
  "lead_id" integer,
  "step_index" integer NOT NULL,
  "step_type" text NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "gate_code" text,
  "gate_reason" text,
  "external_job_id" integer,
  "task_id" integer,
  "result" jsonb,
  "job_id" integer,
  "ran_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sequence_step_runs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "enrolment_id" integer,
  ADD COLUMN IF NOT EXISTS "sequence_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "step_index" integer,
  ADD COLUMN IF NOT EXISTS "step_type" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "gate_code" text,
  ADD COLUMN IF NOT EXISTS "gate_reason" text,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "task_id" integer,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "ran_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- inbox_conversations
CREATE TABLE IF NOT EXISTS "inbox_conversations" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "lead_id" integer NOT NULL,
  "assigned_user_id" integer,
  "status" text NOT NULL DEFAULT 'open',
  "last_item_at" timestamp,
  "last_inbound_at" timestamp,
  "last_outbound_at" timestamp,
  "last_channel" text,
  "last_preview" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "inbox_conversations"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "assigned_user_id" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "last_item_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_inbound_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_outbound_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_channel" text,
  ADD COLUMN IF NOT EXISTS "last_preview" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- inbox_items
CREATE TABLE IF NOT EXISTS "inbox_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "conversation_id" integer NOT NULL,
  "lead_id" integer,
  "channel" text NOT NULL,
  "direction" text NOT NULL,
  "source_type" text NOT NULL,
  "source_id" text NOT NULL,
  "subject" text,
  "body" text,
  "status" text,
  "occurred_at" timestamp NOT NULL DEFAULT now(),
  "read_at" timestamp,
  "read_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "inbox_items"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "conversation_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "channel" text,
  ADD COLUMN IF NOT EXISTS "direction" text,
  ADD COLUMN IF NOT EXISTS "source_type" text,
  ADD COLUMN IF NOT EXISTS "source_id" text,
  ADD COLUMN IF NOT EXISTS "subject" text,
  ADD COLUMN IF NOT EXISTS "body" text,
  ADD COLUMN IF NOT EXISTS "status" text,
  ADD COLUMN IF NOT EXISTS "occurred_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "read_at" timestamp,
  ADD COLUMN IF NOT EXISTS "read_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- workflows
CREATE TABLE IF NOT EXISTS "workflows" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "workflows"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- workflow_versions
CREATE TABLE IF NOT EXISTS "workflow_versions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "workflow_id" integer NOT NULL,
  "version" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "definition" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "notes" text,
  "created_by_user_id" integer,
  "published_by_user_id" integer,
  "published_at" timestamp,
  "superseded_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "workflow_versions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_id" integer,
  ADD COLUMN IF NOT EXISTS "version" integer,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS "definition" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "notes" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "published_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "published_at" timestamp,
  ADD COLUMN IF NOT EXISTS "superseded_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- workflow_runs
CREATE TABLE IF NOT EXISTS "workflow_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "workflow_id" integer NOT NULL,
  "workflow_version_id" integer,
  "version" integer,
  "lead_id" integer,
  "trigger_type" text NOT NULL,
  "trigger_context" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "idempotency_key" text NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "dry_run" boolean NOT NULL DEFAULT false,
  "job_id" integer,
  "result" jsonb,
  "error" text,
  "created_by_user_id" integer,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "workflow_runs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_version_id" integer,
  ADD COLUMN IF NOT EXISTS "version" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "trigger_type" text,
  ADD COLUMN IF NOT EXISTS "trigger_context" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS "dry_run" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- workflow_run_steps
CREATE TABLE IF NOT EXISTS "workflow_run_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "workflow_run_id" integer NOT NULL,
  "step_index" integer NOT NULL,
  "action_type" text NOT NULL,
  "status" text NOT NULL DEFAULT 'planned',
  "approval_id" integer,
  "external_job_id" integer,
  "result" jsonb,
  "error" text,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "workflow_run_steps"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_run_id" integer,
  ADD COLUMN IF NOT EXISTS "step_index" integer,
  ADD COLUMN IF NOT EXISTS "action_type" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'planned',
  ADD COLUMN IF NOT EXISTS "approval_id" integer,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- workflow_approvals
CREATE TABLE IF NOT EXISTS "workflow_approvals" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "workflow_run_id" integer NOT NULL,
  "workflow_run_step_id" integer,
  "workflow_id" integer NOT NULL,
  "action_type" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "requested_at" timestamp NOT NULL DEFAULT now(),
  "expires_at" timestamp,
  "decided_by_user_id" integer,
  "decided_at" timestamp,
  "decision_note" text,
  "external_job_id" integer,
  "execution_result" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "workflow_approvals"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_run_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_run_step_id" integer,
  ADD COLUMN IF NOT EXISTS "workflow_id" integer,
  ADD COLUMN IF NOT EXISTS "action_type" text,
  ADD COLUMN IF NOT EXISTS "payload" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "requested_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decided_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "decided_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decision_note" text,
  ADD COLUMN IF NOT EXISTS "external_job_id" integer,
  ADD COLUMN IF NOT EXISTS "execution_result" jsonb,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ===========================================================================
-- Phase 1.5: inbound_calls UUID alignment (guarded; see header note)
-- ===========================================================================

DO $mca$
-- MCA_UUID_ALIGNMENT
DECLARE
  inbound_id_type text;
  ref record;
  ref_type text;
  has_values boolean;
  fk record;
BEGIN
  -- Referencing columns first: convert integer -> uuid only when the
  -- column holds no values. Non-null integer values are NEVER
  -- destroyed: warn by name and leave the column (phase 3 then warns
  -- again on the FK, which is the operator's signal to reconcile).
  FOR ref IN
    SELECT unnest(ARRAY[
      'voicemail_messages', 'call_followup_tasks', 'agent_call_syncs',
      'call_disposition_records', 'human_handoff_requests'
    ]) AS table_name
  LOOP
    BEGIN
      SELECT format_type(a.atttypid, a.atttypmod) INTO ref_type
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ref.table_name
         AND a.attname = 'inbound_call_id' AND NOT a.attisdropped;
      IF ref_type = 'uuid' THEN
        NULL; -- already aligned
      ELSIF ref_type IN ('integer', 'bigint', 'smallint') THEN
        EXECUTE format(
          'SELECT EXISTS (SELECT 1 FROM %I WHERE "inbound_call_id" IS NOT NULL)',
          ref.table_name
        ) INTO has_values;
        IF has_values THEN
          RAISE NOTICE 'MCA_MIGRATION_WARNING: %.inbound_call_id left as %: non-null integer values exist and will not be destroyed; reconcile manually, then re-run', ref.table_name, ref_type;
        ELSE
          FOR fk IN
            SELECT con.conname
              FROM pg_constraint con
              JOIN pg_class c ON c.oid = con.conrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              JOIN pg_attribute a
                ON a.attrelid = c.oid AND a.attnum = ANY (con.conkey)
             WHERE n.nspname = 'public' AND c.relname = ref.table_name
               AND con.contype = 'f' AND a.attname = 'inbound_call_id'
          LOOP
            EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I',
              ref.table_name, fk.conname);
          END LOOP;
          EXECUTE format(
            'ALTER TABLE %I ALTER COLUMN "inbound_call_id" TYPE uuid USING NULL::uuid',
            ref.table_name
          );
        END IF;
      ELSE
        RAISE NOTICE 'MCA_MIGRATION_WARNING: %.inbound_call_id left unchanged: unexpected type % (expected uuid)', ref.table_name, ref_type;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: %.inbound_call_id uuid conversion skipped: %', ref.table_name, SQLERRM;
    END;
  END LOOP;

  -- inbound_calls.id itself: legacy/production uuid is never
  -- converted, dropped or rewritten. An integer id from the earlier
  -- 0013 fresh shape converts only when no row carries an id.
  BEGIN
    SELECT format_type(a.atttypid, a.atttypmod) INTO inbound_id_type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'inbound_calls'
       AND a.attname = 'id' AND NOT a.attisdropped;
    IF inbound_id_type = 'uuid' THEN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_attrdef d
          JOIN pg_attribute a
            ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'inbound_calls'
           AND a.attname = 'id'
      ) THEN
        BEGIN
          ALTER TABLE "inbound_calls"
            ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.id gen_random_uuid() default not set: %', SQLERRM;
        END;
      END IF;
    ELSIF inbound_id_type IN ('integer', 'bigint', 'smallint') THEN
      SELECT EXISTS (
        SELECT 1 FROM "inbound_calls" WHERE "id" IS NOT NULL
      ) INTO has_values;
      IF has_values THEN
        RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.id left as %: rows with ids exist and will not be converted or rewritten; reconcile manually, then re-run', inbound_id_type;
      ELSE
        ALTER TABLE "inbound_calls" ALTER COLUMN "id" DROP DEFAULT;
        ALTER TABLE "inbound_calls"
          ALTER COLUMN "id" TYPE uuid USING NULL::uuid;
        BEGIN
          ALTER TABLE "inbound_calls"
            ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.id gen_random_uuid() default not set: %', SQLERRM;
        END;
      END IF;
    ELSE
      RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.id left unchanged: unexpected type % (expected uuid)', inbound_id_type;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.id uuid alignment skipped: %', SQLERRM;
  END;
END
$mca$;

-- ===========================================================================
-- Phase 2: backfill + SET NOT NULL (defaulted columns) + primary keys
-- ===========================================================================

-- sophia_agents
DO $mca$
BEGIN
  BEGIN
    UPDATE "sophia_agents" SET "status" = 'registered' WHERE "status" IS NULL;
    ALTER TABLE "sophia_agents" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_agents.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_agents" SET "capabilities" = '{}'::jsonb WHERE "capabilities" IS NULL;
    ALTER TABLE "sophia_agents" ALTER COLUMN "capabilities" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_agents.capabilities backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_agents" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sophia_agents" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_agents.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_agents" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sophia_agents" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_agents.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sophia_agents'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sophia_agents" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_agents primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbound_routing_configs
DO $mca$
BEGIN
  BEGIN
    UPDATE "inbound_routing_configs" SET "menu_options" = '[]'::jsonb WHERE "menu_options" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "menu_options" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.menu_options backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "business_hours" = '{}'::jsonb WHERE "business_hours" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "business_hours" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.business_hours backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "timezone" = 'America/New_York' WHERE "timezone" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "timezone" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.timezone backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "route_to_sophia" = true WHERE "route_to_sophia" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "route_to_sophia" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.route_to_sophia backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "voicemail_enabled" = true WHERE "voicemail_enabled" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "voicemail_enabled" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.voicemail_enabled backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_routing_configs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "inbound_routing_configs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inbound_routing_configs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "inbound_routing_configs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_routing_configs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbound_calls
DO $mca$
BEGIN
  BEGIN
    UPDATE "inbound_calls" SET "status" = 'ringing' WHERE "status" IS NULL;
    ALTER TABLE "inbound_calls" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_calls" SET "routing_decision" = 'unrouted' WHERE "routing_decision" IS NULL;
    ALTER TABLE "inbound_calls" ALTER COLUMN "routing_decision" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.routing_decision backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_calls" SET "transcript_status" = 'none' WHERE "transcript_status" IS NULL;
    ALTER TABLE "inbound_calls" ALTER COLUMN "transcript_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.transcript_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_calls" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "inbound_calls" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbound_calls" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "inbound_calls" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inbound_calls'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "inbound_calls" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: inbound_calls primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- voicemail_messages
DO $mca$
BEGIN
  BEGIN
    UPDATE "voicemail_messages" SET "status" = 'new' WHERE "status" IS NULL;
    ALTER TABLE "voicemail_messages" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: voicemail_messages.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "voicemail_messages" SET "transcript_status" = 'none' WHERE "transcript_status" IS NULL;
    ALTER TABLE "voicemail_messages" ALTER COLUMN "transcript_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: voicemail_messages.transcript_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "voicemail_messages" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "voicemail_messages" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: voicemail_messages.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "voicemail_messages" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "voicemail_messages" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: voicemail_messages.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'voicemail_messages'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "voicemail_messages" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: voicemail_messages primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_followup_tasks
DO $mca$
BEGIN
  BEGIN
    UPDATE "call_followup_tasks" SET "status" = 'open' WHERE "status" IS NULL;
    ALTER TABLE "call_followup_tasks" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_followup_tasks.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_followup_tasks" SET "priority" = 'high' WHERE "priority" IS NULL;
    ALTER TABLE "call_followup_tasks" ALTER COLUMN "priority" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_followup_tasks.priority backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_followup_tasks" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "call_followup_tasks" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_followup_tasks.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_followup_tasks" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "call_followup_tasks" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_followup_tasks.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'call_followup_tasks'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: call_followup_tasks primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_notifications
DO $mca$
BEGIN
  BEGIN
    UPDATE "call_notifications" SET "status" = 'unread' WHERE "status" IS NULL;
    ALTER TABLE "call_notifications" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_notifications.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_notifications" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "call_notifications" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_notifications.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_notifications" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "call_notifications" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_notifications.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'call_notifications'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "call_notifications" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: call_notifications primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_call_syncs
DO $mca$
BEGIN
  BEGIN
    UPDATE "agent_call_syncs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "agent_call_syncs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_call_syncs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_call_syncs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "agent_call_syncs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_call_syncs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'agent_call_syncs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "agent_call_syncs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_call_syncs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_pools
DO $mca$
BEGIN
  BEGIN
    UPDATE "number_pools" SET "purpose" = 'voice' WHERE "purpose" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "purpose" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.purpose backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pools" SET "rotation_strategy" = 'round_robin' WHERE "rotation_strategy" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "rotation_strategy" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.rotation_strategy backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pools" SET "local_presence" = true WHERE "local_presence" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "local_presence" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.local_presence backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pools" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pools" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pools" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "number_pools" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'number_pools'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "number_pools" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pools primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_pool_members
DO $mca$
BEGIN
  BEGIN
    UPDATE "number_pool_members" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "reputation_status" = 'unknown' WHERE "reputation_status" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "reputation_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.reputation_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "reputation_source" = 'unknown' WHERE "reputation_source" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "reputation_source" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.reputation_source backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "selections_today" = 0 WHERE "selections_today" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "selections_today" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.selections_today backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "total_selections" = 0 WHERE "total_selections" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "total_selections" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.total_selections backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_pool_members" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "number_pool_members" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'number_pool_members'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "number_pool_members" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: number_pool_members primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_reputation_events
DO $mca$
BEGIN
  BEGIN
    UPDATE "number_reputation_events" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "number_reputation_events" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_reputation_events.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "number_reputation_events" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "number_reputation_events" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: number_reputation_events.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'number_reputation_events'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "number_reputation_events" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: number_reputation_events primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- dialer_sessions
DO $mca$
BEGIN
  BEGIN
    UPDATE "dialer_sessions" SET "status" = 'draft' WHERE "status" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "audience_type" = 'lead_ids' WHERE "audience_type" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "audience_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.audience_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "lead_ids" = '[]'::jsonb WHERE "lead_ids" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "lead_ids" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.lead_ids backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "concurrency_cap" = 1 WHERE "concurrency_cap" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "concurrency_cap" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.concurrency_cap backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "agent_ready" = false WHERE "agent_ready" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "agent_ready" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.agent_ready backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_sessions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "dialer_sessions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dialer_sessions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "dialer_sessions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_sessions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- dialer_queue_items
DO $mca$
BEGIN
  BEGIN
    UPDATE "dialer_queue_items" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "dialer_queue_items" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_queue_items.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_queue_items" SET "attempts" = 0 WHERE "attempts" IS NULL;
    ALTER TABLE "dialer_queue_items" ALTER COLUMN "attempts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_queue_items.attempts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_queue_items" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "dialer_queue_items" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_queue_items.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "dialer_queue_items" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "dialer_queue_items" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_queue_items.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dialer_queue_items'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "dialer_queue_items" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: dialer_queue_items primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_disposition_records
DO $mca$
BEGIN
  BEGIN
    UPDATE "call_disposition_records" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "call_disposition_records" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disposition_records.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_disposition_records" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "call_disposition_records" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disposition_records.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'call_disposition_records'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disposition_records primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- tracked_links
DO $mca$
BEGIN
  BEGIN
    UPDATE "tracked_links" SET "channel" = 'sms' WHERE "channel" IS NULL;
    ALTER TABLE "tracked_links" ALTER COLUMN "channel" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: tracked_links.channel backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "tracked_links" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "tracked_links" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: tracked_links.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "tracked_links" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "tracked_links" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: tracked_links.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "tracked_links" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "tracked_links" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: tracked_links.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'tracked_links'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "tracked_links" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: tracked_links primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- link_click_events
DO $mca$
BEGIN
  BEGIN
    UPDATE "link_click_events" SET "is_bot" = false WHERE "is_bot" IS NULL;
    ALTER TABLE "link_click_events" ALTER COLUMN "is_bot" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events.is_bot backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "link_click_events" SET "is_prefetch" = false WHERE "is_prefetch" IS NULL;
    ALTER TABLE "link_click_events" ALTER COLUMN "is_prefetch" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events.is_prefetch backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "link_click_events" SET "clicked_at" = now() WHERE "clicked_at" IS NULL;
    ALTER TABLE "link_click_events" ALTER COLUMN "clicked_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events.clicked_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "link_click_events" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "link_click_events" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "link_click_events" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "link_click_events" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'link_click_events'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "link_click_events" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: link_click_events primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- conversation_sla_policies
DO $mca$
BEGIN
  BEGIN
    UPDATE "conversation_sla_policies" SET "channel" = 'any' WHERE "channel" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "channel" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.channel backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_policies" SET "first_response_minutes" = 15 WHERE "first_response_minutes" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "first_response_minutes" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.first_response_minutes backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_policies" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_policies" SET "is_default" = false WHERE "is_default" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "is_default" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.is_default backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_policies" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_policies" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "conversation_sla_policies" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'conversation_sla_policies'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "conversation_sla_policies" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_policies primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- conversation_sla_timers
DO $mca$
BEGIN
  BEGIN
    UPDATE "conversation_sla_timers" SET "channel" = 'sms' WHERE "channel" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "channel" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.channel backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_timers" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_timers" SET "started_at" = now() WHERE "started_at" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "started_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.started_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_timers" SET "escalation_level" = 0 WHERE "escalation_level" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "escalation_level" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.escalation_level backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_timers" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "conversation_sla_timers" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "conversation_sla_timers" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'conversation_sla_timers'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: conversation_sla_timers primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_config_versions
DO $mca$
BEGIN
  BEGIN
    UPDATE "sophia_config_versions" SET "status" = 'draft' WHERE "status" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "prompt" = '' WHERE "prompt" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "prompt" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.prompt backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "knowledge_refs" = '[]'::jsonb WHERE "knowledge_refs" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "knowledge_refs" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.knowledge_refs backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "tools" = '[]'::jsonb WHERE "tools" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "tools" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.tools backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "disclosure_required" = true WHERE "disclosure_required" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "disclosure_required" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.disclosure_required backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "amd_policy" = 'hangup' WHERE "amd_policy" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "amd_policy" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.amd_policy backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "eval_gate_required" = false WHERE "eval_gate_required" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "eval_gate_required" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.eval_gate_required backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_config_versions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sophia_config_versions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sophia_config_versions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sophia_config_versions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_config_versions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_cases
DO $mca$
BEGIN
  BEGIN
    UPDATE "sophia_eval_cases" SET "expected" = '{}'::jsonb WHERE "expected" IS NULL;
    ALTER TABLE "sophia_eval_cases" ALTER COLUMN "expected" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_cases.expected backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_cases" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "sophia_eval_cases" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_cases.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_cases" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sophia_eval_cases" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_cases.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_cases" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sophia_eval_cases" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_cases.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sophia_eval_cases'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sophia_eval_cases" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_cases primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_runs
DO $mca$
BEGIN
  BEGIN
    UPDATE "sophia_eval_runs" SET "status" = 'unavailable' WHERE "status" IS NULL;
    ALTER TABLE "sophia_eval_runs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_runs" SET "total_cases" = 0 WHERE "total_cases" IS NULL;
    ALTER TABLE "sophia_eval_runs" ALTER COLUMN "total_cases" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs.total_cases backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_runs" SET "passed_cases" = 0 WHERE "passed_cases" IS NULL;
    ALTER TABLE "sophia_eval_runs" ALTER COLUMN "passed_cases" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs.passed_cases backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_runs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sophia_eval_runs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_runs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sophia_eval_runs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sophia_eval_runs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sophia_eval_runs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_runs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_case_results
DO $mca$
BEGIN
  BEGIN
    UPDATE "sophia_eval_case_results" SET "status" = 'unavailable' WHERE "status" IS NULL;
    ALTER TABLE "sophia_eval_case_results" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_case_results.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_case_results" SET "checks" = '[]'::jsonb WHERE "checks" IS NULL;
    ALTER TABLE "sophia_eval_case_results" ALTER COLUMN "checks" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_case_results.checks backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_case_results" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sophia_eval_case_results" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_case_results.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sophia_eval_case_results" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sophia_eval_case_results" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_case_results.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sophia_eval_case_results'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sophia_eval_case_results" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sophia_eval_case_results primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_disclosure_logs
DO $mca$
BEGIN
  BEGIN
    UPDATE "call_disclosure_logs" SET "disclosed" = false WHERE "disclosed" IS NULL;
    ALTER TABLE "call_disclosure_logs" ALTER COLUMN "disclosed" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs.disclosed backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_disclosure_logs" SET "required" = true WHERE "required" IS NULL;
    ALTER TABLE "call_disclosure_logs" ALTER COLUMN "required" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs.required backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_disclosure_logs" SET "source" = 'sophia_sync' WHERE "source" IS NULL;
    ALTER TABLE "call_disclosure_logs" ALTER COLUMN "source" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs.source backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_disclosure_logs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "call_disclosure_logs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "call_disclosure_logs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "call_disclosure_logs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'call_disclosure_logs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "call_disclosure_logs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: call_disclosure_logs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- amd_decisions
DO $mca$
BEGIN
  BEGIN
    UPDATE "amd_decisions" SET "policy" = 'hangup' WHERE "policy" IS NULL;
    ALTER TABLE "amd_decisions" ALTER COLUMN "policy" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions.policy backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "amd_decisions" SET "action_taken" = 'none' WHERE "action_taken" IS NULL;
    ALTER TABLE "amd_decisions" ALTER COLUMN "action_taken" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions.action_taken backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "amd_decisions" SET "voicemail_drop_status" = 'not_attempted' WHERE "voicemail_drop_status" IS NULL;
    ALTER TABLE "amd_decisions" ALTER COLUMN "voicemail_drop_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions.voicemail_drop_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "amd_decisions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "amd_decisions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "amd_decisions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "amd_decisions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'amd_decisions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "amd_decisions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: amd_decisions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- human_handoff_requests
DO $mca$
BEGIN
  BEGIN
    UPDATE "human_handoff_requests" SET "priority" = 'normal' WHERE "priority" IS NULL;
    ALTER TABLE "human_handoff_requests" ALTER COLUMN "priority" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: human_handoff_requests.priority backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "human_handoff_requests" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "human_handoff_requests" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: human_handoff_requests.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "human_handoff_requests" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "human_handoff_requests" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: human_handoff_requests.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "human_handoff_requests" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "human_handoff_requests" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: human_handoff_requests.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'human_handoff_requests'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: human_handoff_requests primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- qa_reviews
DO $mca$
BEGIN
  BEGIN
    UPDATE "qa_reviews" SET "sample_reason" = 'manual' WHERE "sample_reason" IS NULL;
    ALTER TABLE "qa_reviews" ALTER COLUMN "sample_reason" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: qa_reviews.sample_reason backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "qa_reviews" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "qa_reviews" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: qa_reviews.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "qa_reviews" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "qa_reviews" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: qa_reviews.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "qa_reviews" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "qa_reviews" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: qa_reviews.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'qa_reviews'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "qa_reviews" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: qa_reviews primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- server_agents
DO $mca$
BEGIN
  BEGIN
    UPDATE "server_agents" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "server_agents" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "server_agents" SET "allowed_tools" = '[]'::jsonb WHERE "allowed_tools" IS NULL;
    ALTER TABLE "server_agents" ALTER COLUMN "allowed_tools" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents.allowed_tools backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "server_agents" SET "max_steps" = 10 WHERE "max_steps" IS NULL;
    ALTER TABLE "server_agents" ALTER COLUMN "max_steps" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents.max_steps backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "server_agents" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "server_agents" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "server_agents" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "server_agents" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'server_agents'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "server_agents" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: server_agents primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_runs
DO $mca$
BEGIN
  BEGIN
    UPDATE "agent_runs" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "agent_runs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_runs" SET "input" = '{}'::jsonb WHERE "input" IS NULL;
    ALTER TABLE "agent_runs" ALTER COLUMN "input" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs.input backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_runs" SET "current_step" = 0 WHERE "current_step" IS NULL;
    ALTER TABLE "agent_runs" ALTER COLUMN "current_step" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs.current_step backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_runs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "agent_runs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_runs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "agent_runs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'agent_runs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "agent_runs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_runs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_run_steps
DO $mca$
BEGIN
  BEGIN
    UPDATE "agent_run_steps" SET "args" = '{}'::jsonb WHERE "args" IS NULL;
    ALTER TABLE "agent_run_steps" ALTER COLUMN "args" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps.args backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_run_steps" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "agent_run_steps" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_run_steps" SET "attempts" = 0 WHERE "attempts" IS NULL;
    ALTER TABLE "agent_run_steps" ALTER COLUMN "attempts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps.attempts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_run_steps" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "agent_run_steps" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_run_steps" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "agent_run_steps" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'agent_run_steps'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "agent_run_steps" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_run_steps primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_approval_requests
DO $mca$
BEGIN
  BEGIN
    UPDATE "agent_approval_requests" SET "payload" = '{}'::jsonb WHERE "payload" IS NULL;
    ALTER TABLE "agent_approval_requests" ALTER COLUMN "payload" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests.payload backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_approval_requests" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "agent_approval_requests" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_approval_requests" SET "requested_at" = now() WHERE "requested_at" IS NULL;
    ALTER TABLE "agent_approval_requests" ALTER COLUMN "requested_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests.requested_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_approval_requests" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "agent_approval_requests" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "agent_approval_requests" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "agent_approval_requests" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'agent_approval_requests'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: agent_approval_requests primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_settings
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_sms_settings" SET "mode" = 'off' WHERE "mode" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "mode" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.mode backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "auto_confidence_threshold_percent" = 85 WHERE "auto_confidence_threshold_percent" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "auto_confidence_threshold_percent" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.auto_confidence_threshold_percent backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "qa_sample_rate_percent" = 10 WHERE "qa_sample_rate_percent" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "qa_sample_rate_percent" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.qa_sample_rate_percent backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "knowledge_refs" = '[]'::jsonb WHERE "knowledge_refs" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "knowledge_refs" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.knowledge_refs backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "ai_disclosure_text" = 'Sent by our AI assistant.' WHERE "ai_disclosure_text" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "ai_disclosure_text" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.ai_disclosure_text backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "config_version" = 1 WHERE "config_version" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "config_version" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.config_version backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_settings" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_sms_settings" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_sms_settings'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_sms_settings" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_settings primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_drafts
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_sms_drafts" SET "status" = 'suggested' WHERE "status" IS NULL;
    ALTER TABLE "ai_sms_drafts" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_drafts" SET "knowledge_refs_used" = '[]'::jsonb WHERE "knowledge_refs_used" IS NULL;
    ALTER TABLE "ai_sms_drafts" ALTER COLUMN "knowledge_refs_used" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts.knowledge_refs_used backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_drafts" SET "ungrounded_refs" = '[]'::jsonb WHERE "ungrounded_refs" IS NULL;
    ALTER TABLE "ai_sms_drafts" ALTER COLUMN "ungrounded_refs" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts.ungrounded_refs backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_drafts" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_sms_drafts" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_drafts" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_sms_drafts" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_sms_drafts'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_sms_drafts" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_drafts primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_qa_samples
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_sms_qa_samples" SET "sample_reason" = 'rate_sample' WHERE "sample_reason" IS NULL;
    ALTER TABLE "ai_sms_qa_samples" ALTER COLUMN "sample_reason" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_qa_samples.sample_reason backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_qa_samples" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "ai_sms_qa_samples" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_qa_samples.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_qa_samples" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_sms_qa_samples" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_qa_samples.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_sms_qa_samples" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_sms_qa_samples" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_qa_samples.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_sms_qa_samples'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_sms_qa_samples" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_sms_qa_samples primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequences
DO $mca$
BEGIN
  BEGIN
    UPDATE "sequences" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequences" SET "exit_on_reply" = true WHERE "exit_on_reply" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "exit_on_reply" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.exit_on_reply backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequences" SET "exit_on_opt_out" = true WHERE "exit_on_opt_out" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "exit_on_opt_out" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.exit_on_opt_out backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequences" SET "exit_dispositions" = '[]'::jsonb WHERE "exit_dispositions" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "exit_dispositions" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.exit_dispositions backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequences" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequences" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sequences" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sequences'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sequences" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sequences primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_steps
DO $mca$
BEGIN
  BEGIN
    UPDATE "sequence_steps" SET "delay_minutes" = 0 WHERE "delay_minutes" IS NULL;
    ALTER TABLE "sequence_steps" ALTER COLUMN "delay_minutes" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_steps.delay_minutes backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_steps" SET "config" = '{}'::jsonb WHERE "config" IS NULL;
    ALTER TABLE "sequence_steps" ALTER COLUMN "config" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_steps.config backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_steps" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sequence_steps" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_steps.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_steps" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sequence_steps" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_steps.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sequence_steps'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sequence_steps" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_steps primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_enrolments
DO $mca$
BEGIN
  BEGIN
    UPDATE "sequence_enrolments" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_enrolments" SET "current_step_index" = 0 WHERE "current_step_index" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "current_step_index" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.current_step_index backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_enrolments" SET "source" = 'manual' WHERE "source" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "source" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.source backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_enrolments" SET "enrolled_at" = now() WHERE "enrolled_at" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "enrolled_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.enrolled_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_enrolments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_enrolments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sequence_enrolments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sequence_enrolments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sequence_enrolments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_enrolments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_step_runs
DO $mca$
BEGIN
  BEGIN
    UPDATE "sequence_step_runs" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "sequence_step_runs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_step_runs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_step_runs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sequence_step_runs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_step_runs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sequence_step_runs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sequence_step_runs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_step_runs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sequence_step_runs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sequence_step_runs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sequence_step_runs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbox_conversations
DO $mca$
BEGIN
  BEGIN
    UPDATE "inbox_conversations" SET "status" = 'open' WHERE "status" IS NULL;
    ALTER TABLE "inbox_conversations" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_conversations.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbox_conversations" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "inbox_conversations" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_conversations.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbox_conversations" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "inbox_conversations" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_conversations.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inbox_conversations'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "inbox_conversations" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_conversations primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbox_items
DO $mca$
BEGIN
  BEGIN
    UPDATE "inbox_items" SET "occurred_at" = now() WHERE "occurred_at" IS NULL;
    ALTER TABLE "inbox_items" ALTER COLUMN "occurred_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_items.occurred_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbox_items" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "inbox_items" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_items.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "inbox_items" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "inbox_items" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_items.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inbox_items'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "inbox_items" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: inbox_items primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflows
DO $mca$
BEGIN
  BEGIN
    UPDATE "workflows" SET "status" = 'active' WHERE "status" IS NULL;
    ALTER TABLE "workflows" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflows.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflows" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "workflows" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflows.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflows" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "workflows" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflows.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflows'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "workflows" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: workflows primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_versions
DO $mca$
BEGIN
  BEGIN
    UPDATE "workflow_versions" SET "status" = 'draft' WHERE "status" IS NULL;
    ALTER TABLE "workflow_versions" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_versions.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_versions" SET "definition" = '{}'::jsonb WHERE "definition" IS NULL;
    ALTER TABLE "workflow_versions" ALTER COLUMN "definition" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_versions.definition backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_versions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "workflow_versions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_versions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_versions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "workflow_versions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_versions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflow_versions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "workflow_versions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_versions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_runs
DO $mca$
BEGIN
  BEGIN
    UPDATE "workflow_runs" SET "trigger_context" = '{}'::jsonb WHERE "trigger_context" IS NULL;
    ALTER TABLE "workflow_runs" ALTER COLUMN "trigger_context" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs.trigger_context backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_runs" SET "status" = 'queued' WHERE "status" IS NULL;
    ALTER TABLE "workflow_runs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_runs" SET "dry_run" = false WHERE "dry_run" IS NULL;
    ALTER TABLE "workflow_runs" ALTER COLUMN "dry_run" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs.dry_run backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_runs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "workflow_runs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_runs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "workflow_runs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflow_runs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_runs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_run_steps
DO $mca$
BEGIN
  BEGIN
    UPDATE "workflow_run_steps" SET "status" = 'planned' WHERE "status" IS NULL;
    ALTER TABLE "workflow_run_steps" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_run_steps.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_run_steps" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "workflow_run_steps" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_run_steps.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_run_steps" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "workflow_run_steps" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_run_steps.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflow_run_steps'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "workflow_run_steps" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_run_steps primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_approvals
DO $mca$
BEGIN
  BEGIN
    UPDATE "workflow_approvals" SET "payload" = '{}'::jsonb WHERE "payload" IS NULL;
    ALTER TABLE "workflow_approvals" ALTER COLUMN "payload" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals.payload backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_approvals" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "workflow_approvals" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_approvals" SET "requested_at" = now() WHERE "requested_at" IS NULL;
    ALTER TABLE "workflow_approvals" ALTER COLUMN "requested_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals.requested_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_approvals" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "workflow_approvals" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "workflow_approvals" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "workflow_approvals" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'workflow_approvals'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: workflow_approvals primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ===========================================================================
-- Phase 3: foreign keys (guarded; orphans warn, never abort)
-- ===========================================================================

-- sophia_agents
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_agents'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_agents" ADD CONSTRAINT "sophia_agents_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_agents.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_agents'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_agents" ADD CONSTRAINT "sophia_agents_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_agents.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbound_routing_configs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbound_routing_configs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbound_routing_configs" ADD CONSTRAINT "inbound_routing_configs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbound_routing_configs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbound_routing_configs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbound_routing_configs" ADD CONSTRAINT "inbound_routing_configs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbound_routing_configs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbound_calls
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbound_calls'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbound_calls" ADD CONSTRAINT "inbound_calls_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbound_calls.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbound_calls'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbound_calls" ADD CONSTRAINT "inbound_calls_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbound_calls.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbound_calls'::regclass AND con.contype = 'f' AND att.attname = 'agent_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbound_calls" ADD CONSTRAINT "inbound_calls_agent_id_fk"
        FOREIGN KEY ("agent_id") REFERENCES "sophia_agents"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbound_calls.agent_id -> sophia_agents.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- voicemail_messages
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'voicemail_messages'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "voicemail_messages" ADD CONSTRAINT "voicemail_messages_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key voicemail_messages.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'voicemail_messages'::regclass AND con.contype = 'f' AND att.attname = 'inbound_call_id'
  ) THEN
    BEGIN
      ALTER TABLE "voicemail_messages" ADD CONSTRAINT "voicemail_messages_inbound_call_id_fk"
        FOREIGN KEY ("inbound_call_id") REFERENCES "inbound_calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key voicemail_messages.inbound_call_id -> inbound_calls.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'voicemail_messages'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "voicemail_messages" ADD CONSTRAINT "voicemail_messages_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key voicemail_messages.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'voicemail_messages'::regclass AND con.contype = 'f' AND att.attname = 'listened_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "voicemail_messages" ADD CONSTRAINT "voicemail_messages_listened_by_user_id_fk"
        FOREIGN KEY ("listened_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key voicemail_messages.listened_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_followup_tasks
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'inbound_call_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_inbound_call_id_fk"
        FOREIGN KEY ("inbound_call_id") REFERENCES "inbound_calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.inbound_call_id -> inbound_calls.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'voicemail_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_voicemail_id_fk"
        FOREIGN KEY ("voicemail_id") REFERENCES "voicemail_messages"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.voicemail_id -> voicemail_messages.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'assigned_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_assigned_user_id_fk"
        FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.assigned_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_followup_tasks'::regclass AND con.contype = 'f' AND att.attname = 'completed_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_followup_tasks" ADD CONSTRAINT "call_followup_tasks_completed_by_user_id_fk"
        FOREIGN KEY ("completed_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_followup_tasks.completed_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_notifications
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_notifications'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_notifications" ADD CONSTRAINT "call_notifications_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_notifications.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_notifications'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_notifications" ADD CONSTRAINT "call_notifications_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_notifications.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_call_syncs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_call_syncs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_call_syncs" ADD CONSTRAINT "agent_call_syncs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_call_syncs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_call_syncs'::regclass AND con.contype = 'f' AND att.attname = 'agent_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_call_syncs" ADD CONSTRAINT "agent_call_syncs_agent_id_fk"
        FOREIGN KEY ("agent_id") REFERENCES "sophia_agents"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_call_syncs.agent_id -> sophia_agents.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_call_syncs'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_call_syncs" ADD CONSTRAINT "agent_call_syncs_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_call_syncs.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_call_syncs'::regclass AND con.contype = 'f' AND att.attname = 'inbound_call_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_call_syncs" ADD CONSTRAINT "agent_call_syncs_inbound_call_id_fk"
        FOREIGN KEY ("inbound_call_id") REFERENCES "inbound_calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_call_syncs.inbound_call_id -> inbound_calls.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_pools
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_pools'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_pools" ADD CONSTRAINT "number_pools_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_pools.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_pools'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_pools" ADD CONSTRAINT "number_pools_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_pools.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_pool_members
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_pool_members'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_pool_members" ADD CONSTRAINT "number_pool_members_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_pool_members.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_pool_members'::regclass AND con.contype = 'f' AND att.attname = 'pool_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_pool_members" ADD CONSTRAINT "number_pool_members_pool_id_fk"
        FOREIGN KEY ("pool_id") REFERENCES "number_pools"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_pool_members.pool_id -> number_pools.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_pool_members'::regclass AND con.contype = 'f' AND att.attname = 'sender_identity_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_pool_members" ADD CONSTRAINT "number_pool_members_sender_identity_id_fk"
        FOREIGN KEY ("sender_identity_id") REFERENCES "sender_identities"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_pool_members.sender_identity_id -> sender_identities.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- number_reputation_events
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_reputation_events'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_reputation_events" ADD CONSTRAINT "number_reputation_events_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_reputation_events.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_reputation_events'::regclass AND con.contype = 'f' AND att.attname = 'pool_member_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_reputation_events" ADD CONSTRAINT "number_reputation_events_pool_member_id_fk"
        FOREIGN KEY ("pool_member_id") REFERENCES "number_pool_members"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_reputation_events.pool_member_id -> number_pool_members.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'number_reputation_events'::regclass AND con.contype = 'f' AND att.attname = 'recorded_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "number_reputation_events" ADD CONSTRAINT "number_reputation_events_recorded_by_user_id_fk"
        FOREIGN KEY ("recorded_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key number_reputation_events.recorded_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- dialer_sessions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_sessions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_sessions" ADD CONSTRAINT "dialer_sessions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_sessions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_sessions'::regclass AND con.contype = 'f' AND att.attname = 'segment_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_sessions" ADD CONSTRAINT "dialer_sessions_segment_id_fk"
        FOREIGN KEY ("segment_id") REFERENCES "lead_segments"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_sessions.segment_id -> lead_segments.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_sessions'::regclass AND con.contype = 'f' AND att.attname = 'pool_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_sessions" ADD CONSTRAINT "dialer_sessions_pool_id_fk"
        FOREIGN KEY ("pool_id") REFERENCES "number_pools"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_sessions.pool_id -> number_pools.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_sessions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_sessions" ADD CONSTRAINT "dialer_sessions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_sessions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- dialer_queue_items
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_queue_items'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_queue_items" ADD CONSTRAINT "dialer_queue_items_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_queue_items.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_queue_items'::regclass AND con.contype = 'f' AND att.attname = 'session_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_queue_items" ADD CONSTRAINT "dialer_queue_items_session_id_fk"
        FOREIGN KEY ("session_id") REFERENCES "dialer_sessions"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_queue_items.session_id -> dialer_sessions.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_queue_items'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_queue_items" ADD CONSTRAINT "dialer_queue_items_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_queue_items.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'dialer_queue_items'::regclass AND con.contype = 'f' AND att.attname = 'pool_member_id'
  ) THEN
    BEGIN
      ALTER TABLE "dialer_queue_items" ADD CONSTRAINT "dialer_queue_items_pool_member_id_fk"
        FOREIGN KEY ("pool_member_id") REFERENCES "number_pool_members"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key dialer_queue_items.pool_member_id -> number_pool_members.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_disposition_records
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disposition_records'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD CONSTRAINT "call_disposition_records_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disposition_records.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disposition_records'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD CONSTRAINT "call_disposition_records_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disposition_records.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disposition_records'::regclass AND con.contype = 'f' AND att.attname = 'inbound_call_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD CONSTRAINT "call_disposition_records_inbound_call_id_fk"
        FOREIGN KEY ("inbound_call_id") REFERENCES "inbound_calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disposition_records.inbound_call_id -> inbound_calls.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disposition_records'::regclass AND con.contype = 'f' AND att.attname = 'dialer_item_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD CONSTRAINT "call_disposition_records_dialer_item_id_fk"
        FOREIGN KEY ("dialer_item_id") REFERENCES "dialer_queue_items"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disposition_records.dialer_item_id -> dialer_queue_items.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disposition_records'::regclass AND con.contype = 'f' AND att.attname = 'recorded_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disposition_records" ADD CONSTRAINT "call_disposition_records_recorded_by_user_id_fk"
        FOREIGN KEY ("recorded_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disposition_records.recorded_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- tracked_links
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'tracked_links'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "tracked_links" ADD CONSTRAINT "tracked_links_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key tracked_links.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'tracked_links'::regclass AND con.contype = 'f' AND att.attname = 'campaign_id'
  ) THEN
    BEGIN
      ALTER TABLE "tracked_links" ADD CONSTRAINT "tracked_links_campaign_id_fk"
        FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key tracked_links.campaign_id -> campaigns.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'tracked_links'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "tracked_links" ADD CONSTRAINT "tracked_links_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key tracked_links.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'tracked_links'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "tracked_links" ADD CONSTRAINT "tracked_links_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key tracked_links.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- link_click_events
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'link_click_events'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "link_click_events" ADD CONSTRAINT "link_click_events_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key link_click_events.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'link_click_events'::regclass AND con.contype = 'f' AND att.attname = 'tracked_link_id'
  ) THEN
    BEGIN
      ALTER TABLE "link_click_events" ADD CONSTRAINT "link_click_events_tracked_link_id_fk"
        FOREIGN KEY ("tracked_link_id") REFERENCES "tracked_links"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key link_click_events.tracked_link_id -> tracked_links.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'link_click_events'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "link_click_events" ADD CONSTRAINT "link_click_events_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key link_click_events.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'link_click_events'::regclass AND con.contype = 'f' AND att.attname = 'campaign_id'
  ) THEN
    BEGIN
      ALTER TABLE "link_click_events" ADD CONSTRAINT "link_click_events_campaign_id_fk"
        FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key link_click_events.campaign_id -> campaigns.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- conversation_sla_policies
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_policies'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_policies" ADD CONSTRAINT "conversation_sla_policies_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_policies.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_policies'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_policies" ADD CONSTRAINT "conversation_sla_policies_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_policies.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- conversation_sla_timers
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_timers'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD CONSTRAINT "conversation_sla_timers_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_timers.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_timers'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD CONSTRAINT "conversation_sla_timers_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_timers.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_timers'::regclass AND con.contype = 'f' AND att.attname = 'policy_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD CONSTRAINT "conversation_sla_timers_policy_id_fk"
        FOREIGN KEY ("policy_id") REFERENCES "conversation_sla_policies"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_timers.policy_id -> conversation_sla_policies.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_timers'::regclass AND con.contype = 'f' AND att.attname = 'assigned_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD CONSTRAINT "conversation_sla_timers_assigned_user_id_fk"
        FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_timers.assigned_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'conversation_sla_timers'::regclass AND con.contype = 'f' AND att.attname = 'responded_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "conversation_sla_timers" ADD CONSTRAINT "conversation_sla_timers_responded_by_user_id_fk"
        FOREIGN KEY ("responded_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key conversation_sla_timers.responded_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_config_versions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_config_versions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_config_versions" ADD CONSTRAINT "sophia_config_versions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_config_versions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_config_versions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_config_versions" ADD CONSTRAINT "sophia_config_versions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_config_versions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_config_versions'::regclass AND con.contype = 'f' AND att.attname = 'published_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_config_versions" ADD CONSTRAINT "sophia_config_versions_published_by_user_id_fk"
        FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_config_versions.published_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_cases
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_cases'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_cases" ADD CONSTRAINT "sophia_eval_cases_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_cases.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_cases'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_cases" ADD CONSTRAINT "sophia_eval_cases_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_cases.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_runs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_runs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_runs" ADD CONSTRAINT "sophia_eval_runs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_runs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_runs'::regclass AND con.contype = 'f' AND att.attname = 'config_version_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_runs" ADD CONSTRAINT "sophia_eval_runs_config_version_id_fk"
        FOREIGN KEY ("config_version_id") REFERENCES "sophia_config_versions"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_runs.config_version_id -> sophia_config_versions.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_runs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_runs" ADD CONSTRAINT "sophia_eval_runs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_runs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sophia_eval_case_results
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_case_results'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_case_results" ADD CONSTRAINT "sophia_eval_case_results_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_case_results.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_case_results'::regclass AND con.contype = 'f' AND att.attname = 'eval_run_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_case_results" ADD CONSTRAINT "sophia_eval_case_results_eval_run_id_fk"
        FOREIGN KEY ("eval_run_id") REFERENCES "sophia_eval_runs"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_case_results.eval_run_id -> sophia_eval_runs.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sophia_eval_case_results'::regclass AND con.contype = 'f' AND att.attname = 'eval_case_id'
  ) THEN
    BEGIN
      ALTER TABLE "sophia_eval_case_results" ADD CONSTRAINT "sophia_eval_case_results_eval_case_id_fk"
        FOREIGN KEY ("eval_case_id") REFERENCES "sophia_eval_cases"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sophia_eval_case_results.eval_case_id -> sophia_eval_cases.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- call_disclosure_logs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disclosure_logs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disclosure_logs" ADD CONSTRAINT "call_disclosure_logs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disclosure_logs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'call_disclosure_logs'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "call_disclosure_logs" ADD CONSTRAINT "call_disclosure_logs_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key call_disclosure_logs.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- amd_decisions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'amd_decisions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "amd_decisions" ADD CONSTRAINT "amd_decisions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key amd_decisions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'amd_decisions'::regclass AND con.contype = 'f' AND att.attname = 'dialer_item_id'
  ) THEN
    BEGIN
      ALTER TABLE "amd_decisions" ADD CONSTRAINT "amd_decisions_dialer_item_id_fk"
        FOREIGN KEY ("dialer_item_id") REFERENCES "dialer_queue_items"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key amd_decisions.dialer_item_id -> dialer_queue_items.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'amd_decisions'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "amd_decisions" ADD CONSTRAINT "amd_decisions_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key amd_decisions.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- human_handoff_requests
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'inbound_call_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_inbound_call_id_fk"
        FOREIGN KEY ("inbound_call_id") REFERENCES "inbound_calls"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.inbound_call_id -> inbound_calls.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'dialer_item_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_dialer_item_id_fk"
        FOREIGN KEY ("dialer_item_id") REFERENCES "dialer_queue_items"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.dialer_item_id -> dialer_queue_items.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'assigned_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_assigned_user_id_fk"
        FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.assigned_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'human_handoff_requests'::regclass AND con.contype = 'f' AND att.attname = 'accepted_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "human_handoff_requests" ADD CONSTRAINT "human_handoff_requests_accepted_by_user_id_fk"
        FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key human_handoff_requests.accepted_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- qa_reviews
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'qa_reviews'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "qa_reviews" ADD CONSTRAINT "qa_reviews_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key qa_reviews.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'qa_reviews'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "qa_reviews" ADD CONSTRAINT "qa_reviews_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key qa_reviews.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'qa_reviews'::regclass AND con.contype = 'f' AND att.attname = 'reviewer_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "qa_reviews" ADD CONSTRAINT "qa_reviews_reviewer_user_id_fk"
        FOREIGN KEY ("reviewer_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key qa_reviews.reviewer_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- server_agents
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'server_agents'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "server_agents" ADD CONSTRAINT "server_agents_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key server_agents.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'server_agents'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "server_agents" ADD CONSTRAINT "server_agents_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key server_agents.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_runs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_runs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_runs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_runs'::regclass AND con.contype = 'f' AND att.attname = 'server_agent_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_server_agent_id_fk"
        FOREIGN KEY ("server_agent_id") REFERENCES "server_agents"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_runs.server_agent_id -> server_agents.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_runs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_runs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_run_steps
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_run_steps'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_run_steps.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_run_steps'::regclass AND con.contype = 'f' AND att.attname = 'agent_run_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_run_steps" ADD CONSTRAINT "agent_run_steps_agent_run_id_fk"
        FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_run_steps.agent_run_id -> agent_runs.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- agent_approval_requests
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_approval_requests'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD CONSTRAINT "agent_approval_requests_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_approval_requests.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_approval_requests'::regclass AND con.contype = 'f' AND att.attname = 'agent_run_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD CONSTRAINT "agent_approval_requests_agent_run_id_fk"
        FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_approval_requests.agent_run_id -> agent_runs.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_approval_requests'::regclass AND con.contype = 'f' AND att.attname = 'agent_run_step_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD CONSTRAINT "agent_approval_requests_agent_run_step_id_fk"
        FOREIGN KEY ("agent_run_step_id") REFERENCES "agent_run_steps"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_approval_requests.agent_run_step_id -> agent_run_steps.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_approval_requests'::regclass AND con.contype = 'f' AND att.attname = 'server_agent_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD CONSTRAINT "agent_approval_requests_server_agent_id_fk"
        FOREIGN KEY ("server_agent_id") REFERENCES "server_agents"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_approval_requests.server_agent_id -> server_agents.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'agent_approval_requests'::regclass AND con.contype = 'f' AND att.attname = 'decided_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "agent_approval_requests" ADD CONSTRAINT "agent_approval_requests_decided_by_user_id_fk"
        FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key agent_approval_requests.decided_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_settings
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_settings'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_settings" ADD CONSTRAINT "ai_sms_settings_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_settings.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_settings'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_settings" ADD CONSTRAINT "ai_sms_settings_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_settings.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_drafts
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_drafts'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_drafts" ADD CONSTRAINT "ai_sms_drafts_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_drafts.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_drafts'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_drafts" ADD CONSTRAINT "ai_sms_drafts_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_drafts.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_drafts'::regclass AND con.contype = 'f' AND att.attname = 'decided_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_drafts" ADD CONSTRAINT "ai_sms_drafts_decided_by_user_id_fk"
        FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_drafts.decided_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_drafts'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_drafts" ADD CONSTRAINT "ai_sms_drafts_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_drafts.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_sms_qa_samples
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_qa_samples'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_qa_samples" ADD CONSTRAINT "ai_sms_qa_samples_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_qa_samples.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_qa_samples'::regclass AND con.contype = 'f' AND att.attname = 'draft_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_qa_samples" ADD CONSTRAINT "ai_sms_qa_samples_draft_id_fk"
        FOREIGN KEY ("draft_id") REFERENCES "ai_sms_drafts"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_qa_samples.draft_id -> ai_sms_drafts.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_qa_samples'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_qa_samples" ADD CONSTRAINT "ai_sms_qa_samples_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_qa_samples.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_sms_qa_samples'::regclass AND con.contype = 'f' AND att.attname = 'reviewer_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_sms_qa_samples" ADD CONSTRAINT "ai_sms_qa_samples_reviewer_user_id_fk"
        FOREIGN KEY ("reviewer_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_sms_qa_samples.reviewer_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequences
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequences'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequences" ADD CONSTRAINT "sequences_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequences.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequences'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequences" ADD CONSTRAINT "sequences_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequences.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_steps
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_steps'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_steps" ADD CONSTRAINT "sequence_steps_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_steps.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_steps'::regclass AND con.contype = 'f' AND att.attname = 'sequence_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_steps" ADD CONSTRAINT "sequence_steps_sequence_id_fk"
        FOREIGN KEY ("sequence_id") REFERENCES "sequences"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_steps.sequence_id -> sequences.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_enrolments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_enrolments" ADD CONSTRAINT "sequence_enrolments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_enrolments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'sequence_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_enrolments" ADD CONSTRAINT "sequence_enrolments_sequence_id_fk"
        FOREIGN KEY ("sequence_id") REFERENCES "sequences"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_enrolments.sequence_id -> sequences.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_enrolments" ADD CONSTRAINT "sequence_enrolments_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_enrolments.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'enrolled_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_enrolments" ADD CONSTRAINT "sequence_enrolments_enrolled_by_user_id_fk"
        FOREIGN KEY ("enrolled_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_enrolments.enrolled_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- sequence_step_runs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_step_runs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_step_runs" ADD CONSTRAINT "sequence_step_runs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_step_runs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_step_runs'::regclass AND con.contype = 'f' AND att.attname = 'enrolment_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_step_runs" ADD CONSTRAINT "sequence_step_runs_enrolment_id_fk"
        FOREIGN KEY ("enrolment_id") REFERENCES "sequence_enrolments"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_step_runs.enrolment_id -> sequence_enrolments.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_step_runs'::regclass AND con.contype = 'f' AND att.attname = 'sequence_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_step_runs" ADD CONSTRAINT "sequence_step_runs_sequence_id_fk"
        FOREIGN KEY ("sequence_id") REFERENCES "sequences"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_step_runs.sequence_id -> sequences.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sequence_step_runs'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "sequence_step_runs" ADD CONSTRAINT "sequence_step_runs_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sequence_step_runs.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbox_conversations
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_conversations'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_conversations" ADD CONSTRAINT "inbox_conversations_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_conversations.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_conversations'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_conversations" ADD CONSTRAINT "inbox_conversations_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_conversations.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_conversations'::regclass AND con.contype = 'f' AND att.attname = 'assigned_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_conversations" ADD CONSTRAINT "inbox_conversations_assigned_user_id_fk"
        FOREIGN KEY ("assigned_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_conversations.assigned_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- inbox_items
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_items'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_items.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_items'::regclass AND con.contype = 'f' AND att.attname = 'conversation_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_conversation_id_fk"
        FOREIGN KEY ("conversation_id") REFERENCES "inbox_conversations"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_items.conversation_id -> inbox_conversations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_items'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_items.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'inbox_items'::regclass AND con.contype = 'f' AND att.attname = 'read_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_read_by_user_id_fk"
        FOREIGN KEY ("read_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key inbox_items.read_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflows
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflows'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflows" ADD CONSTRAINT "workflows_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflows.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflows'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflows" ADD CONSTRAINT "workflows_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflows.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_versions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_versions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_versions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_versions'::regclass AND con.contype = 'f' AND att.attname = 'workflow_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workflow_id_fk"
        FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_versions.workflow_id -> workflows.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_versions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_versions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_versions'::regclass AND con.contype = 'f' AND att.attname = 'published_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_published_by_user_id_fk"
        FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_versions.published_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_runs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_runs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_runs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_runs'::regclass AND con.contype = 'f' AND att.attname = 'workflow_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_fk"
        FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_runs.workflow_id -> workflows.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_runs'::regclass AND con.contype = 'f' AND att.attname = 'workflow_version_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_version_id_fk"
        FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_versions"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_runs.workflow_version_id -> workflow_versions.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_runs'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_runs.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_runs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_runs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_run_steps
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_run_steps'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_run_steps" ADD CONSTRAINT "workflow_run_steps_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_run_steps.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_run_steps'::regclass AND con.contype = 'f' AND att.attname = 'workflow_run_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_run_steps" ADD CONSTRAINT "workflow_run_steps_workflow_run_id_fk"
        FOREIGN KEY ("workflow_run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_run_steps.workflow_run_id -> workflow_runs.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- workflow_approvals
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_approvals'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_approvals.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_approvals'::regclass AND con.contype = 'f' AND att.attname = 'workflow_run_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_workflow_run_id_fk"
        FOREIGN KEY ("workflow_run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_approvals.workflow_run_id -> workflow_runs.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_approvals'::regclass AND con.contype = 'f' AND att.attname = 'workflow_run_step_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_workflow_run_step_id_fk"
        FOREIGN KEY ("workflow_run_step_id") REFERENCES "workflow_run_steps"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_approvals.workflow_run_step_id -> workflow_run_steps.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_approvals'::regclass AND con.contype = 'f' AND att.attname = 'workflow_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_workflow_id_fk"
        FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_approvals.workflow_id -> workflows.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'workflow_approvals'::regclass AND con.contype = 'f' AND att.attname = 'decided_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_decided_by_user_id_fk"
        FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key workflow_approvals.decided_by_user_id -> users.id not added: %', SQLERRM;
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
    CREATE UNIQUE INDEX IF NOT EXISTS "sophia_agents_org_key_uniq"
      ON "sophia_agents" ("organization_id", "agent_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index sophia_agents_org_key_uniq on sophia_agents not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "sophia_agents_org_heartbeat_idx"
  ON "sophia_agents" ("organization_id", "last_heartbeat_at");

CREATE INDEX IF NOT EXISTS "inbound_routing_configs_org_number_idx"
  ON "inbound_routing_configs" ("organization_id", "called_number_e164", "is_active");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "inbound_calls_org_call_control_uniq"
      ON "inbound_calls" ("organization_id", "call_control_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index inbound_calls_org_call_control_uniq on inbound_calls not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "inbound_calls_org_started_idx"
  ON "inbound_calls" ("organization_id", "started_at", "id");

CREATE INDEX IF NOT EXISTS "inbound_calls_org_lead_idx"
  ON "inbound_calls" ("organization_id", "lead_id", "id");

CREATE INDEX IF NOT EXISTS "voicemail_messages_org_status_idx"
  ON "voicemail_messages" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "voicemail_messages_org_call_control_idx"
  ON "voicemail_messages" ("organization_id", "call_control_id");

CREATE INDEX IF NOT EXISTS "call_followup_tasks_org_status_idx"
  ON "call_followup_tasks" ("organization_id", "status", "due_at", "id");

CREATE INDEX IF NOT EXISTS "call_notifications_org_status_idx"
  ON "call_notifications" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "agent_call_syncs_org_idempotency_uniq"
      ON "agent_call_syncs" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index agent_call_syncs_org_idempotency_uniq on agent_call_syncs not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "number_pools_org_active_idx"
  ON "number_pools" ("organization_id", "is_active", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "number_pool_members_org_pool_phone_uniq"
      ON "number_pool_members" ("organization_id", "pool_id", "phone_e164");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index number_pool_members_org_pool_phone_uniq on number_pool_members not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "number_pool_members_org_pool_status_idx"
  ON "number_pool_members" ("organization_id", "pool_id", "status");

CREATE INDEX IF NOT EXISTS "number_reputation_events_org_member_idx"
  ON "number_reputation_events" ("organization_id", "pool_member_id", "id");

CREATE INDEX IF NOT EXISTS "dialer_sessions_org_status_idx"
  ON "dialer_sessions" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "dialer_queue_items_org_idempotency_uniq"
      ON "dialer_queue_items" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index dialer_queue_items_org_idempotency_uniq on dialer_queue_items not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "dialer_queue_items_org_session_lead_uniq"
      ON "dialer_queue_items" ("organization_id", "session_id", "lead_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index dialer_queue_items_org_session_lead_uniq on dialer_queue_items not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "dialer_queue_items_org_session_status_idx"
  ON "dialer_queue_items" ("organization_id", "session_id", "status", "id");

CREATE INDEX IF NOT EXISTS "call_disposition_records_org_lead_idx"
  ON "call_disposition_records" ("organization_id", "lead_id", "id");

CREATE INDEX IF NOT EXISTS "call_disposition_records_org_disposition_idx"
  ON "call_disposition_records" ("organization_id", "disposition", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "tracked_links_code_uniq"
      ON "tracked_links" ("code");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index tracked_links_code_uniq on tracked_links not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "tracked_links_org_campaign_idx"
  ON "tracked_links" ("organization_id", "campaign_id", "id");

CREATE INDEX IF NOT EXISTS "tracked_links_org_lead_idx"
  ON "tracked_links" ("organization_id", "lead_id", "id");

CREATE INDEX IF NOT EXISTS "link_click_events_org_link_idx"
  ON "link_click_events" ("organization_id", "tracked_link_id", "id");

CREATE INDEX IF NOT EXISTS "link_click_events_org_campaign_idx"
  ON "link_click_events" ("organization_id", "campaign_id", "id");

CREATE INDEX IF NOT EXISTS "link_click_events_org_lead_idx"
  ON "link_click_events" ("organization_id", "lead_id", "id");

CREATE INDEX IF NOT EXISTS "conversation_sla_policies_org_active_idx"
  ON "conversation_sla_policies" ("organization_id", "is_active", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "conversation_sla_timers_org_key_uniq"
      ON "conversation_sla_timers" ("organization_id", "conversation_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index conversation_sla_timers_org_key_uniq on conversation_sla_timers not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "conversation_sla_timers_org_status_due_idx"
  ON "conversation_sla_timers" ("organization_id", "status", "due_at", "id");

CREATE INDEX IF NOT EXISTS "conversation_sla_timers_org_assigned_idx"
  ON "conversation_sla_timers" ("organization_id", "assigned_user_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "sophia_config_versions_org_version_uniq"
      ON "sophia_config_versions" ("organization_id", "version");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index sophia_config_versions_org_version_uniq on sophia_config_versions not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "sophia_config_versions_org_status_idx"
  ON "sophia_config_versions" ("organization_id", "status", "version");

CREATE INDEX IF NOT EXISTS "sophia_eval_cases_org_active_idx"
  ON "sophia_eval_cases" ("organization_id", "is_active", "id");

CREATE INDEX IF NOT EXISTS "sophia_eval_runs_org_config_idx"
  ON "sophia_eval_runs" ("organization_id", "config_version_id", "id");

CREATE INDEX IF NOT EXISTS "sophia_eval_case_results_org_run_idx"
  ON "sophia_eval_case_results" ("organization_id", "eval_run_id", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "call_disclosure_logs_org_ref_uniq"
      ON "call_disclosure_logs" ("organization_id", "call_ref_type", "call_ref_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index call_disclosure_logs_org_ref_uniq on call_disclosure_logs not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "call_disclosure_logs_org_disclosed_idx"
  ON "call_disclosure_logs" ("organization_id", "disclosed", "id");

CREATE INDEX IF NOT EXISTS "amd_decisions_org_item_idx"
  ON "amd_decisions" ("organization_id", "dialer_item_id", "id");

CREATE INDEX IF NOT EXISTS "amd_decisions_org_result_idx"
  ON "amd_decisions" ("organization_id", "amd_result", "id");

CREATE INDEX IF NOT EXISTS "human_handoff_requests_org_status_idx"
  ON "human_handoff_requests" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "qa_reviews_org_ref_uniq"
      ON "qa_reviews" ("organization_id", "call_ref_type", "call_ref_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index qa_reviews_org_ref_uniq on qa_reviews not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "qa_reviews_org_status_idx"
  ON "qa_reviews" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "server_agents_org_key_uniq"
      ON "server_agents" ("organization_id", "agent_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index server_agents_org_key_uniq on server_agents not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "server_agents_org_status_idx"
  ON "server_agents" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_org_idempotency_uniq"
      ON "agent_runs" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index agent_runs_org_idempotency_uniq on agent_runs not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "agent_runs_org_agent_status_idx"
  ON "agent_runs" ("organization_id", "server_agent_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "agent_run_steps_org_run_step_uniq"
      ON "agent_run_steps" ("organization_id", "agent_run_id", "step_index");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index agent_run_steps_org_run_step_uniq on agent_run_steps not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "agent_run_steps_org_run_idx"
  ON "agent_run_steps" ("organization_id", "agent_run_id", "step_index");

CREATE INDEX IF NOT EXISTS "agent_approval_requests_org_status_idx"
  ON "agent_approval_requests" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "agent_approval_requests_org_run_idx"
  ON "agent_approval_requests" ("organization_id", "agent_run_id", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "ai_sms_settings_org_uniq"
      ON "ai_sms_settings" ("organization_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index ai_sms_settings_org_uniq on ai_sms_settings not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "ai_sms_drafts_org_status_idx"
  ON "ai_sms_drafts" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "ai_sms_drafts_org_lead_idx"
  ON "ai_sms_drafts" ("organization_id", "lead_id", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "ai_sms_qa_samples_org_draft_uniq"
      ON "ai_sms_qa_samples" ("organization_id", "draft_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index ai_sms_qa_samples_org_draft_uniq on ai_sms_qa_samples not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "ai_sms_qa_samples_org_status_idx"
  ON "ai_sms_qa_samples" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "sequences_org_status_idx"
  ON "sequences" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "sequence_steps_org_seq_index_uniq"
      ON "sequence_steps" ("organization_id", "sequence_id", "step_index");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index sequence_steps_org_seq_index_uniq on sequence_steps not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "sequence_enrolments_org_status_idx"
  ON "sequence_enrolments" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "sequence_enrolments_org_lead_idx"
  ON "sequence_enrolments" ("organization_id", "lead_id", "status");

CREATE INDEX IF NOT EXISTS "sequence_step_runs_org_enrolment_idx"
  ON "sequence_step_runs" ("organization_id", "enrolment_id", "step_index");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "inbox_conversations_org_lead_uniq"
      ON "inbox_conversations" ("organization_id", "lead_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index inbox_conversations_org_lead_uniq on inbox_conversations not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "inbox_conversations_org_last_idx"
  ON "inbox_conversations" ("organization_id", "last_item_at", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "inbox_items_org_source_uniq"
      ON "inbox_items" ("organization_id", "source_type", "source_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index inbox_items_org_source_uniq on inbox_items not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "inbox_items_org_conversation_idx"
  ON "inbox_items" ("organization_id", "conversation_id", "occurred_at", "id");

CREATE INDEX IF NOT EXISTS "inbox_items_org_unread_idx"
  ON "inbox_items" ("organization_id", "direction", "read_at");

CREATE INDEX IF NOT EXISTS "workflows_org_status_idx"
  ON "workflows" ("organization_id", "status", "id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "workflow_versions_org_workflow_version_uniq"
      ON "workflow_versions" ("organization_id", "workflow_id", "version");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index workflow_versions_org_workflow_version_uniq on workflow_versions not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "workflow_versions_org_status_idx"
  ON "workflow_versions" ("organization_id", "workflow_id", "status");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "workflow_runs_org_idempotency_uniq"
      ON "workflow_runs" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index workflow_runs_org_idempotency_uniq on workflow_runs not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "workflow_runs_org_workflow_idx"
  ON "workflow_runs" ("organization_id", "workflow_id", "id");

CREATE INDEX IF NOT EXISTS "workflow_run_steps_org_run_idx"
  ON "workflow_run_steps" ("organization_id", "workflow_run_id", "step_index");

CREATE INDEX IF NOT EXISTS "workflow_approvals_org_status_idx"
  ON "workflow_approvals" ("organization_id", "status", "id");

CREATE INDEX IF NOT EXISTS "inbound_routing_configs_org_sip_destination_idx"
  ON "inbound_routing_configs" ("organization_id", "sip_destination", "is_active");

CREATE INDEX IF NOT EXISTS "inbound_calls_org_transport_started_idx"
  ON "inbound_calls" ("organization_id", "transport", "started_at", "id");

-- ===========================================================================
-- Phase 5: row level security (FORCE + tenant_isolation, every table)
-- ===========================================================================

-- sophia_agents
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sophia_agents" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sophia_agents" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_agents"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sophia_agents"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- inbound_routing_configs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "inbound_routing_configs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "inbound_routing_configs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "inbound_routing_configs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "inbound_routing_configs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- inbound_calls
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "inbound_calls" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "inbound_calls" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "inbound_calls"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "inbound_calls"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- voicemail_messages
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "voicemail_messages" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "voicemail_messages" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "voicemail_messages"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "voicemail_messages"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- call_followup_tasks
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "call_followup_tasks" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "call_followup_tasks" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "call_followup_tasks"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "call_followup_tasks"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- call_notifications
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "call_notifications" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "call_notifications" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "call_notifications"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "call_notifications"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- agent_call_syncs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "agent_call_syncs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "agent_call_syncs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "agent_call_syncs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "agent_call_syncs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- number_pools
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "number_pools" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "number_pools" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "number_pools"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "number_pools"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- number_pool_members
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "number_pool_members" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "number_pool_members" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "number_pool_members"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "number_pool_members"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- number_reputation_events
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "number_reputation_events" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "number_reputation_events" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "number_reputation_events"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "number_reputation_events"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- dialer_sessions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "dialer_sessions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "dialer_sessions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "dialer_sessions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "dialer_sessions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- dialer_queue_items
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "dialer_queue_items" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "dialer_queue_items" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "dialer_queue_items"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "dialer_queue_items"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- call_disposition_records
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "call_disposition_records" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "call_disposition_records" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "call_disposition_records"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "call_disposition_records"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- tracked_links
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "tracked_links" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "tracked_links" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "tracked_links"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "tracked_links"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- link_click_events
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "link_click_events" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "link_click_events" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "link_click_events"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "link_click_events"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- conversation_sla_policies
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "conversation_sla_policies" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "conversation_sla_policies" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "conversation_sla_policies"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "conversation_sla_policies"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- conversation_sla_timers
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "conversation_sla_timers" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "conversation_sla_timers" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "conversation_sla_timers"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "conversation_sla_timers"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sophia_config_versions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sophia_config_versions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sophia_config_versions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_config_versions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sophia_config_versions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sophia_eval_cases
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sophia_eval_cases" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sophia_eval_cases" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_cases"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sophia_eval_cases"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sophia_eval_runs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sophia_eval_runs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sophia_eval_runs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_runs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sophia_eval_runs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sophia_eval_case_results
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sophia_eval_case_results" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sophia_eval_case_results" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_case_results"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sophia_eval_case_results"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- call_disclosure_logs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "call_disclosure_logs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "call_disclosure_logs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "call_disclosure_logs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "call_disclosure_logs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- amd_decisions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "amd_decisions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "amd_decisions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "amd_decisions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "amd_decisions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- human_handoff_requests
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "human_handoff_requests" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "human_handoff_requests" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "human_handoff_requests"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "human_handoff_requests"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- qa_reviews
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "qa_reviews" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "qa_reviews" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "qa_reviews"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "qa_reviews"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- server_agents
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "server_agents" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "server_agents" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "server_agents"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "server_agents"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- agent_runs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "agent_runs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "agent_runs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "agent_runs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "agent_runs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- agent_run_steps
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "agent_run_steps" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "agent_run_steps" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "agent_run_steps"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "agent_run_steps"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- agent_approval_requests
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "agent_approval_requests" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "agent_approval_requests" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "agent_approval_requests"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "agent_approval_requests"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_sms_settings
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_sms_settings" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_sms_settings" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_settings"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_sms_settings"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_sms_drafts
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_sms_drafts" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_sms_drafts" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_drafts"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_sms_drafts"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_sms_qa_samples
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_sms_qa_samples" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_sms_qa_samples" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_qa_samples"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_sms_qa_samples"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sequences
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sequences" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sequences" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sequences"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sequences"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sequence_steps
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sequence_steps" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sequence_steps" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_steps"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sequence_steps"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sequence_enrolments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sequence_enrolments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sequence_enrolments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_enrolments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sequence_enrolments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- sequence_step_runs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sequence_step_runs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sequence_step_runs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_step_runs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sequence_step_runs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- inbox_conversations
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "inbox_conversations" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "inbox_conversations" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "inbox_conversations"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "inbox_conversations"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- inbox_items
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "inbox_items" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "inbox_items" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "inbox_items"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "inbox_items"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- workflows
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "workflows" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "workflows" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "workflows"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "workflows"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- workflow_versions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "workflow_versions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "workflow_versions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_versions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "workflow_versions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- workflow_runs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "workflow_runs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "workflow_runs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_runs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "workflow_runs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- workflow_run_steps
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "workflow_run_steps" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "workflow_run_steps" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_run_steps"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "workflow_run_steps"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- workflow_approvals
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "workflow_approvals" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "workflow_approvals" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_approvals"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "workflow_approvals"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;
