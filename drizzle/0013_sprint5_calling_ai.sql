-- Migration 0013: Sprint 5 calling + AI (batch A: MCA-036 inbound voice
-- routing/IVR/voicemail with the Sophia agent on the operator's LOCAL
-- HOME PC, MCA-037 number pools + reputation, MCA-038 power dialer +
-- dispositions). Later Sprint 5 batches append sections to this file.
-- Prepared as file only; DO NOT APPLY without staging verification +
-- user approval. Additive only and idempotent (IF NOT EXISTS
-- throughout; DROP POLICY IF EXISTS only on the new tables below), so
-- re-running the whole file is safe.
--
-- Every new tenant table carries organization_id NOT NULL + FORCE RLS
-- tenant_isolation policy keyed on app.current_organization_id
-- ('service' bypass for service bookkeeping only; unset = fail
-- closed), matching migrations 0008-0012. App-level organisation
-- filtering remains primary.
--
-- Design notes:
-- - Sophia runs on a local home PC: sophia_agents stores only a token
--   HASH (never the token), heartbeat freshness and capabilities. The
--   PC agent polls/heartbeats OUTBOUND; no inbound port is opened.
-- - Voicemail audio stays at Telnyx (metadata/reference only, same
--   rule as call_recordings in 0012): no audio/blob/download-URL
--   column anywhere below.
-- - Number reputation defaults to 'unknown'; a spam flag is recorded
--   only from a provider signal or a named manual attestation, never
--   fabricated by the app.
-- - Pre-migration the API reads degrade to empty lists with
--   storeAvailable=false and mutations fail closed (503
--   CALLING_STORE_UNAVAILABLE); inbound webhooks keep their existing
--   behaviour and never dead-air a caller because routing storage is
--   unavailable (the routing decision is still computed and logged).

-- ---------------------------------------------------------------------------
-- MCA-036: home-PC Sophia agent registry + inbound routing / IVR / voicemail
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "sophia_agents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "agent_key" text NOT NULL,
  "token_hash" text,
  "status" text NOT NULL DEFAULT 'registered',
  "capabilities" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "agent_version" text,
  "last_heartbeat_at" timestamp,
  "registered_at" timestamp,
  "revoked_at" timestamp,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "sophia_agents_org_key_uniq"
  ON "sophia_agents" ("organization_id", "agent_key");
CREATE INDEX IF NOT EXISTS "sophia_agents_org_heartbeat_idx"
  ON "sophia_agents" ("organization_id", "last_heartbeat_at");

CREATE TABLE IF NOT EXISTS "inbound_routing_configs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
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
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "inbound_routing_configs_org_number_idx"
  ON "inbound_routing_configs" ("organization_id", "called_number_e164", "is_active");

CREATE TABLE IF NOT EXISTS "inbound_calls" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "call_control_id" text NOT NULL,
  "call_session_id" text,
  "call_leg_id" text,
  "from_number" text,
  "to_number" text,
  "lead_id" integer REFERENCES "leads"("id"),
  "agent_id" integer REFERENCES "sophia_agents"("id"),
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
CREATE UNIQUE INDEX IF NOT EXISTS "inbound_calls_org_call_control_uniq"
  ON "inbound_calls" ("organization_id", "call_control_id");
CREATE INDEX IF NOT EXISTS "inbound_calls_org_started_idx"
  ON "inbound_calls" ("organization_id", "started_at", "id");
CREATE INDEX IF NOT EXISTS "inbound_calls_org_lead_idx"
  ON "inbound_calls" ("organization_id", "lead_id", "id");

-- Voicemail: metadata/reference only; Telnyx holds the audio.
CREATE TABLE IF NOT EXISTS "voicemail_messages" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "inbound_call_id" integer REFERENCES "inbound_calls"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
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
  "listened_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "voicemail_messages_org_status_idx"
  ON "voicemail_messages" ("organization_id", "status", "id");
CREATE INDEX IF NOT EXISTS "voicemail_messages_org_call_control_idx"
  ON "voicemail_messages" ("organization_id", "call_control_id");

CREATE TABLE IF NOT EXISTS "call_followup_tasks" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "inbound_call_id" integer REFERENCES "inbound_calls"("id"),
  "voicemail_id" integer REFERENCES "voicemail_messages"("id"),
  "title" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'open',
  "priority" text NOT NULL DEFAULT 'high',
  "due_at" timestamp,
  "assigned_user_id" integer REFERENCES "users"("id"),
  "completed_at" timestamp,
  "completed_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "call_followup_tasks_org_status_idx"
  ON "call_followup_tasks" ("organization_id", "status", "due_at", "id");

CREATE TABLE IF NOT EXISTS "call_notifications" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "user_id" integer REFERENCES "users"("id"),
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
CREATE INDEX IF NOT EXISTS "call_notifications_org_status_idx"
  ON "call_notifications" ("organization_id", "status", "id");

-- Idempotent post-call sync from the home-PC agent (outcome /
-- disposition / transcript / summary / recording metadata).
CREATE TABLE IF NOT EXISTS "agent_call_syncs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "agent_id" integer REFERENCES "sophia_agents"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "inbound_call_id" integer REFERENCES "inbound_calls"("id"),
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
CREATE UNIQUE INDEX IF NOT EXISTS "agent_call_syncs_org_idempotency_uniq"
  ON "agent_call_syncs" ("organization_id", "idempotency_key");

-- ---------------------------------------------------------------------------
-- MCA-037: number pools + reputation / quarantine
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "number_pools" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "purpose" text NOT NULL DEFAULT 'voice',
  "rotation_strategy" text NOT NULL DEFAULT 'round_robin',
  "local_presence" boolean NOT NULL DEFAULT true,
  "daily_cap_per_number" integer,
  "is_active" boolean NOT NULL DEFAULT true,
  "last_selected_member_id" integer,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "number_pools_org_active_idx"
  ON "number_pools" ("organization_id", "is_active", "id");

CREATE TABLE IF NOT EXISTS "number_pool_members" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "pool_id" integer NOT NULL REFERENCES "number_pools"("id") ON DELETE CASCADE,
  "sender_identity_id" integer REFERENCES "sender_identities"("id"),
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
CREATE UNIQUE INDEX IF NOT EXISTS "number_pool_members_org_pool_phone_uniq"
  ON "number_pool_members" ("organization_id", "pool_id", "phone_e164");
CREATE INDEX IF NOT EXISTS "number_pool_members_org_pool_status_idx"
  ON "number_pool_members" ("organization_id", "pool_id", "status");

CREATE TABLE IF NOT EXISTS "number_reputation_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "pool_member_id" integer NOT NULL REFERENCES "number_pool_members"("id") ON DELETE CASCADE,
  "phone_e164" text NOT NULL,
  "signal" text NOT NULL,
  "source" text NOT NULL,
  "detail" text,
  "recorded_by_user_id" integer REFERENCES "users"("id"),
  "recorded_by_label" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "number_reputation_events_org_member_idx"
  ON "number_reputation_events" ("organization_id", "pool_member_id", "id");

-- ---------------------------------------------------------------------------
-- MCA-038: power dialer sessions / queue / dispositions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "dialer_sessions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "audience_type" text NOT NULL DEFAULT 'lead_ids',
  "segment_id" integer REFERENCES "lead_segments"("id"),
  "lead_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "pool_id" integer REFERENCES "number_pools"("id"),
  "concurrency_cap" integer NOT NULL DEFAULT 1,
  "agent_ready" boolean NOT NULL DEFAULT false,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "started_at" timestamp,
  "paused_at" timestamp,
  "completed_at" timestamp,
  "cancelled_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "dialer_sessions_org_status_idx"
  ON "dialer_sessions" ("organization_id", "status", "id");

CREATE TABLE IF NOT EXISTS "dialer_queue_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "session_id" integer NOT NULL REFERENCES "dialer_sessions"("id") ON DELETE CASCADE,
  "lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "phone_e164" text,
  "status" text NOT NULL DEFAULT 'queued',
  "block_code" text,
  "block_reason" text,
  "job_id" integer,
  "pool_member_id" integer REFERENCES "number_pool_members"("id"),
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
CREATE UNIQUE INDEX IF NOT EXISTS "dialer_queue_items_org_idempotency_uniq"
  ON "dialer_queue_items" ("organization_id", "idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "dialer_queue_items_org_session_lead_uniq"
  ON "dialer_queue_items" ("organization_id", "session_id", "lead_id");
CREATE INDEX IF NOT EXISTS "dialer_queue_items_org_session_status_idx"
  ON "dialer_queue_items" ("organization_id", "session_id", "status", "id");

CREATE TABLE IF NOT EXISTS "call_disposition_records" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "inbound_call_id" integer REFERENCES "inbound_calls"("id"),
  "dialer_item_id" integer REFERENCES "dialer_queue_items"("id"),
  "disposition" text NOT NULL,
  "note" text,
  "recorded_by_user_id" integer REFERENCES "users"("id"),
  "recorded_by_label" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "call_disposition_records_org_lead_idx"
  ON "call_disposition_records" ("organization_id", "lead_id", "id");
CREATE INDEX IF NOT EXISTS "call_disposition_records_org_disposition_idx"
  ON "call_disposition_records" ("organization_id", "disposition", "id");

-- ---------------------------------------------------------------------------
-- Row level security: FORCE + tenant_isolation on every new table
-- ---------------------------------------------------------------------------

ALTER TABLE "sophia_agents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sophia_agents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_agents";
CREATE POLICY "tenant_isolation" ON "sophia_agents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "inbound_routing_configs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbound_routing_configs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "inbound_routing_configs";
CREATE POLICY "tenant_isolation" ON "inbound_routing_configs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "inbound_calls" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbound_calls" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "inbound_calls";
CREATE POLICY "tenant_isolation" ON "inbound_calls"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "voicemail_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "voicemail_messages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "voicemail_messages";
CREATE POLICY "tenant_isolation" ON "voicemail_messages"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "call_followup_tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_followup_tasks" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_followup_tasks";
CREATE POLICY "tenant_isolation" ON "call_followup_tasks"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "call_notifications" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_notifications" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_notifications";
CREATE POLICY "tenant_isolation" ON "call_notifications"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "agent_call_syncs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_call_syncs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agent_call_syncs";
CREATE POLICY "tenant_isolation" ON "agent_call_syncs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "number_pools" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "number_pools" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "number_pools";
CREATE POLICY "tenant_isolation" ON "number_pools"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "number_pool_members" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "number_pool_members" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "number_pool_members";
CREATE POLICY "tenant_isolation" ON "number_pool_members"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "number_reputation_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "number_reputation_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "number_reputation_events";
CREATE POLICY "tenant_isolation" ON "number_reputation_events"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "dialer_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dialer_sessions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "dialer_sessions";
CREATE POLICY "tenant_isolation" ON "dialer_sessions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "dialer_queue_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dialer_queue_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "dialer_queue_items";
CREATE POLICY "tenant_isolation" ON "dialer_queue_items"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "call_disposition_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_disposition_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_disposition_records";
CREATE POLICY "tenant_isolation" ON "call_disposition_records"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- Sprint 5 batch B (MCA-040 link tracking + conversation SLA,
-- MCA-041 Sophia config versioning + evals, MCA-042 AI disclosure /
-- AMD policy / human handoff / QA, MCA-043 server agent runtime +
-- approvals). Appended to migration 0013; same rules as batch A:
-- additive, idempotent, organization_id NOT NULL + FORCE RLS on every
-- new tenant table, DROP POLICY IF EXISTS only on the new tables.
-- Honesty rules carried through: click bot/prefetch flags are recorded
-- (never silently dropped), eval scores exist only when the configured
-- provider actually ran, disclosure/AMD/QA rows record what happened
-- (including "not disclosed" / "unknown"), and agent external actions
-- exist only behind a recorded human approval.
-- ---------------------------------------------------------------------------

-- MCA-040: tracked short links for SMS/email. The code resolves
-- publicly at /l/{code} (service-context lookup by code, immediately
-- re-scoped to the owning org); creation is authenticated + org-scoped.
CREATE TABLE IF NOT EXISTS "tracked_links" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "code" text NOT NULL,
  "destination_url" text NOT NULL,
  "channel" text NOT NULL DEFAULT 'sms',
  "campaign_id" integer REFERENCES "campaigns"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "label" text,
  "status" text NOT NULL DEFAULT 'active',
  "expires_at" timestamp,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "tracked_links_code_uniq"
  ON "tracked_links" ("code");
CREATE INDEX IF NOT EXISTS "tracked_links_org_campaign_idx"
  ON "tracked_links" ("organization_id", "campaign_id", "id");
CREATE INDEX IF NOT EXISTS "tracked_links_org_lead_idx"
  ON "tracked_links" ("organization_id", "lead_id", "id");

-- Click events: org-scoped via the link. IP is stored only as a
-- SHA-256 hash. Bot/prefetch heuristics flag the event; flagged
-- clicks are reported separately, never deleted or counted as human.
CREATE TABLE IF NOT EXISTS "link_click_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "tracked_link_id" integer NOT NULL REFERENCES "tracked_links"("id") ON DELETE CASCADE,
  "lead_id" integer REFERENCES "leads"("id"),
  "campaign_id" integer REFERENCES "campaigns"("id"),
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
CREATE INDEX IF NOT EXISTS "link_click_events_org_link_idx"
  ON "link_click_events" ("organization_id", "tracked_link_id", "id");
CREATE INDEX IF NOT EXISTS "link_click_events_org_campaign_idx"
  ON "link_click_events" ("organization_id", "campaign_id", "id");
CREATE INDEX IF NOT EXISTS "link_click_events_org_lead_idx"
  ON "link_click_events" ("organization_id", "lead_id", "id");

-- MCA-040: conversation first-response SLA.
CREATE TABLE IF NOT EXISTS "conversation_sla_policies" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "channel" text NOT NULL DEFAULT 'any',
  "first_response_minutes" integer NOT NULL DEFAULT 15,
  "escalation_after_minutes" integer,
  "is_active" boolean NOT NULL DEFAULT true,
  "is_default" boolean NOT NULL DEFAULT false,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "conversation_sla_policies_org_active_idx"
  ON "conversation_sla_policies" ("organization_id", "is_active", "id");

CREATE TABLE IF NOT EXISTS "conversation_sla_timers" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "conversation_key" text NOT NULL,
  "lead_id" integer REFERENCES "leads"("id"),
  "channel" text NOT NULL DEFAULT 'sms',
  "policy_id" integer REFERENCES "conversation_sla_policies"("id"),
  "assigned_user_id" integer REFERENCES "users"("id"),
  "status" text NOT NULL DEFAULT 'pending',
  "started_at" timestamp NOT NULL DEFAULT now(),
  "due_at" timestamp NOT NULL,
  "last_inbound_at" timestamp,
  "first_response_at" timestamp,
  "responded_by_user_id" integer REFERENCES "users"("id"),
  "breached_at" timestamp,
  "escalated_at" timestamp,
  "escalation_level" integer NOT NULL DEFAULT 0,
  "closed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "conversation_sla_timers_org_key_uniq"
  ON "conversation_sla_timers" ("organization_id", "conversation_key");
CREATE INDEX IF NOT EXISTS "conversation_sla_timers_org_status_due_idx"
  ON "conversation_sla_timers" ("organization_id", "status", "due_at", "id");
CREATE INDEX IF NOT EXISTS "conversation_sla_timers_org_assigned_idx"
  ON "conversation_sla_timers" ("organization_id", "assigned_user_id", "status", "id");

-- MCA-041: versioned Sophia configuration per org. Draft -> publish
-- (previous published becomes superseded) -> rollback re-publishes a
-- superseded version. The active version number is stamped on every
-- AI call sync / inbound call / dialer item (columns added below).
CREATE TABLE IF NOT EXISTS "sophia_config_versions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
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
  "created_by_user_id" integer REFERENCES "users"("id"),
  "published_by_user_id" integer REFERENCES "users"("id"),
  "published_at" timestamp,
  "superseded_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "sophia_config_versions_org_version_uniq"
  ON "sophia_config_versions" ("organization_id", "version");
CREATE INDEX IF NOT EXISTS "sophia_config_versions_org_status_idx"
  ON "sophia_config_versions" ("organization_id", "status", "version");

CREATE TABLE IF NOT EXISTS "sophia_eval_cases" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "input" text NOT NULL,
  "expected" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "sophia_eval_cases_org_active_idx"
  ON "sophia_eval_cases" ("organization_id", "is_active", "id");

-- Eval runs: status 'unavailable' (score NULL) when no provider is
-- configured — scores are never fabricated. latency_ms /
-- barge_in_count are recorded only when the provider reports them.
CREATE TABLE IF NOT EXISTS "sophia_eval_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "config_version_id" integer NOT NULL REFERENCES "sophia_config_versions"("id"),
  "config_version" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'unavailable',
  "provider_name" text,
  "total_cases" integer NOT NULL DEFAULT 0,
  "passed_cases" integer NOT NULL DEFAULT 0,
  "score_percent" integer,
  "latency_ms" integer,
  "barge_in_count" integer,
  "error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "sophia_eval_runs_org_config_idx"
  ON "sophia_eval_runs" ("organization_id", "config_version_id", "id");

CREATE TABLE IF NOT EXISTS "sophia_eval_case_results" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "eval_run_id" integer NOT NULL REFERENCES "sophia_eval_runs"("id") ON DELETE CASCADE,
  "eval_case_id" integer REFERENCES "sophia_eval_cases"("id"),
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
CREATE INDEX IF NOT EXISTS "sophia_eval_case_results_org_run_idx"
  ON "sophia_eval_case_results" ("organization_id", "eval_run_id", "id");

-- MCA-042: AI disclosure log, one row per call reference. Records
-- disclosed true/false exactly as reported; a required-but-missing
-- disclosure is a recorded violation, not silently assumed.
CREATE TABLE IF NOT EXISTS "call_disclosure_logs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "call_ref_type" text NOT NULL,
  "call_ref_id" text NOT NULL,
  "lead_id" integer REFERENCES "leads"("id"),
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
CREATE UNIQUE INDEX IF NOT EXISTS "call_disclosure_logs_org_ref_uniq"
  ON "call_disclosure_logs" ("organization_id", "call_ref_type", "call_ref_id");
CREATE INDEX IF NOT EXISTS "call_disclosure_logs_org_disclosed_idx"
  ON "call_disclosure_logs" ("organization_id", "disclosed", "id");

-- MCA-042: AMD decisions. 'unknown' is never treated as human; a
-- machine result follows the active config policy (hangup or
-- voicemail-drop) and the provider outcome is recorded honestly
-- (sent / unavailable / failed — never assumed).
CREATE TABLE IF NOT EXISTS "amd_decisions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "dialer_item_id" integer REFERENCES "dialer_queue_items"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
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
CREATE INDEX IF NOT EXISTS "amd_decisions_org_item_idx"
  ON "amd_decisions" ("organization_id", "dialer_item_id", "id");
CREATE INDEX IF NOT EXISTS "amd_decisions_org_result_idx"
  ON "amd_decisions" ("organization_id", "amd_result", "id");

CREATE TABLE IF NOT EXISTS "human_handoff_requests" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
  "inbound_call_id" integer REFERENCES "inbound_calls"("id"),
  "dialer_item_id" integer REFERENCES "dialer_queue_items"("id"),
  "conversation_key" text,
  "reason" text,
  "priority" text NOT NULL DEFAULT 'normal',
  "status" text NOT NULL DEFAULT 'queued',
  "requested_by_label" text,
  "assigned_user_id" integer REFERENCES "users"("id"),
  "accepted_by_user_id" integer REFERENCES "users"("id"),
  "accepted_at" timestamp,
  "outcome" text,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "human_handoff_requests_org_status_idx"
  ON "human_handoff_requests" ("organization_id", "status", "id");

-- MCA-042: QA review queue with a fixed rubric (1-5 per dimension,
-- overall computed server-side from the rubric, never client-typed).
CREATE TABLE IF NOT EXISTS "qa_reviews" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "call_ref_type" text NOT NULL,
  "call_ref_id" text NOT NULL,
  "lead_id" integer REFERENCES "leads"("id"),
  "config_version" integer,
  "sample_reason" text NOT NULL DEFAULT 'manual',
  "status" text NOT NULL DEFAULT 'pending',
  "reviewer_user_id" integer REFERENCES "users"("id"),
  "rubric" jsonb,
  "overall_score" double precision,
  "notes" text,
  "reviewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "qa_reviews_org_ref_uniq"
  ON "qa_reviews" ("organization_id", "call_ref_type", "call_ref_id");
CREATE INDEX IF NOT EXISTS "qa_reviews_org_status_idx"
  ON "qa_reviews" ("organization_id", "status", "id");

-- MCA-043: server agent runtime. Agents carry a scoped tool
-- allowlist (subset of the code-defined tool catalogue). Runs execute
-- as durable jobQueue jobs ('agent_run') so they survive restarts;
-- external tools (send SMS/email, place AI call) NEVER execute
-- directly — they create an approval request and park the run.
CREATE TABLE IF NOT EXISTS "server_agents" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "agent_key" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "allowed_tools" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "max_steps" integer NOT NULL DEFAULT 10,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "server_agents_org_key_uniq"
  ON "server_agents" ("organization_id", "agent_key");
CREATE INDEX IF NOT EXISTS "server_agents_org_status_idx"
  ON "server_agents" ("organization_id", "status", "id");

CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "server_agent_id" integer NOT NULL REFERENCES "server_agents"("id"),
  "status" text NOT NULL DEFAULT 'queued',
  "input" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "current_step" integer NOT NULL DEFAULT 0,
  "job_id" integer,
  "idempotency_key" text NOT NULL,
  "result" jsonb,
  "error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "agent_runs_org_idempotency_uniq"
  ON "agent_runs" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "agent_runs_org_agent_status_idx"
  ON "agent_runs" ("organization_id", "server_agent_id", "status", "id");

CREATE TABLE IF NOT EXISTS "agent_run_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "agent_run_id" integer NOT NULL REFERENCES "agent_runs"("id") ON DELETE CASCADE,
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
CREATE UNIQUE INDEX IF NOT EXISTS "agent_run_steps_org_run_step_uniq"
  ON "agent_run_steps" ("organization_id", "agent_run_id", "step_index");
CREATE INDEX IF NOT EXISTS "agent_run_steps_org_run_idx"
  ON "agent_run_steps" ("organization_id", "agent_run_id", "step_index");

CREATE TABLE IF NOT EXISTS "agent_approval_requests" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "agent_run_id" integer NOT NULL REFERENCES "agent_runs"("id") ON DELETE CASCADE,
  "agent_run_step_id" integer REFERENCES "agent_run_steps"("id"),
  "server_agent_id" integer NOT NULL REFERENCES "server_agents"("id"),
  "tool" text NOT NULL,
  "action_type" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "requested_at" timestamp NOT NULL DEFAULT now(),
  "expires_at" timestamp,
  "decided_by_user_id" integer REFERENCES "users"("id"),
  "decided_at" timestamp,
  "decision_note" text,
  "external_job_id" integer,
  "execution_result" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "agent_approval_requests_org_status_idx"
  ON "agent_approval_requests" ("organization_id", "status", "id");
CREATE INDEX IF NOT EXISTS "agent_approval_requests_org_run_idx"
  ON "agent_approval_requests" ("organization_id", "agent_run_id", "id");

-- MCA-041/042 stamps on batch A call records (additive columns only).
-- latency_ms / barge_in_count stay NULL unless the provider/agent
-- actually reports them; sophia_config_version is the published
-- config version active when the call was handled.
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "sophia_config_version_id" integer;
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer;
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "latency_ms" integer;
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "barge_in_count" integer;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer;
ALTER TABLE "dialer_queue_items"
  ADD COLUMN IF NOT EXISTS "sophia_config_version" integer;

-- Row level security: FORCE + tenant_isolation on every batch B table

ALTER TABLE "tracked_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tracked_links" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "tracked_links";
CREATE POLICY "tenant_isolation" ON "tracked_links"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "link_click_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "link_click_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "link_click_events";
CREATE POLICY "tenant_isolation" ON "link_click_events"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "conversation_sla_policies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "conversation_sla_policies" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "conversation_sla_policies";
CREATE POLICY "tenant_isolation" ON "conversation_sla_policies"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "conversation_sla_timers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "conversation_sla_timers" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "conversation_sla_timers";
CREATE POLICY "tenant_isolation" ON "conversation_sla_timers"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sophia_config_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sophia_config_versions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_config_versions";
CREATE POLICY "tenant_isolation" ON "sophia_config_versions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sophia_eval_cases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sophia_eval_cases" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_cases";
CREATE POLICY "tenant_isolation" ON "sophia_eval_cases"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sophia_eval_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sophia_eval_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_runs";
CREATE POLICY "tenant_isolation" ON "sophia_eval_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sophia_eval_case_results" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sophia_eval_case_results" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sophia_eval_case_results";
CREATE POLICY "tenant_isolation" ON "sophia_eval_case_results"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "call_disclosure_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "call_disclosure_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "call_disclosure_logs";
CREATE POLICY "tenant_isolation" ON "call_disclosure_logs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "amd_decisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "amd_decisions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "amd_decisions";
CREATE POLICY "tenant_isolation" ON "amd_decisions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "human_handoff_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "human_handoff_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "human_handoff_requests";
CREATE POLICY "tenant_isolation" ON "human_handoff_requests"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "qa_reviews" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "qa_reviews" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "qa_reviews";
CREATE POLICY "tenant_isolation" ON "qa_reviews"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "server_agents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "server_agents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "server_agents";
CREATE POLICY "tenant_isolation" ON "server_agents"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "agent_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agent_runs";
CREATE POLICY "tenant_isolation" ON "agent_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "agent_run_steps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_run_steps" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agent_run_steps";
CREATE POLICY "tenant_isolation" ON "agent_run_steps"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "agent_approval_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_approval_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "agent_approval_requests";
CREATE POLICY "tenant_isolation" ON "agent_approval_requests"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- Sprint 5 batch C (MCA-045 AI SMS governance modes, MCA-047 sequences
-- + unified inbox, MCA-048 native workflow builder). Appended to
-- migration 0013; same rules as batches A/B: additive, idempotent,
-- organization_id NOT NULL + FORCE RLS on every new tenant table,
-- DROP POLICY IF EXISTS only on the new tables below.
-- Honesty rules: an AI draft exists only when the env-configured
-- provider actually returned one (unconfigured = recorded unavailable,
-- never a fabricated draft); auto-send still passes consent +
-- compliance (quiet hours/caps) + disclosure gates; sequence steps
-- re-check gates at execution and stop on reply/opt-out; workflow
-- external actions run via a recorded approval or the same gates,
-- dry-runs have no effects, and webhook-out is HMAC-signed or refused.
-- The SIP-trunk MCA-036 fit batch follows batch C (see
-- SPRINT-5-NOTES.md); nothing here changes the inbound voice path.
-- ---------------------------------------------------------------------------

-- MCA-045: per-org AI SMS governance. Default mode is OFF; config
-- version increments on every settings change and is stamped (with
-- prompt/model) on every draft for a full trace.
CREATE TABLE IF NOT EXISTS "ai_sms_settings" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "mode" text NOT NULL DEFAULT 'off',
  "auto_confidence_threshold_percent" integer NOT NULL DEFAULT 85,
  "qa_sample_rate_percent" integer NOT NULL DEFAULT 10,
  "system_prompt" text,
  "knowledge_refs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "ai_disclosure_text" text NOT NULL DEFAULT 'Sent by our AI assistant.',
  "config_version" integer NOT NULL DEFAULT 1,
  "updated_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "ai_sms_settings_org_uniq"
  ON "ai_sms_settings" ("organization_id");

-- One row per draft attempt, including blocked/unavailable ones.
-- confidence/threshold are integer percents (0-100).
CREATE TABLE IF NOT EXISTS "ai_sms_drafts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer REFERENCES "leads"("id"),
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
  "decided_by_user_id" integer REFERENCES "users"("id"),
  "decided_at" timestamp,
  "decision_note" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ai_sms_drafts_org_status_idx"
  ON "ai_sms_drafts" ("organization_id", "status", "id");
CREATE INDEX IF NOT EXISTS "ai_sms_drafts_org_lead_idx"
  ON "ai_sms_drafts" ("organization_id", "lead_id", "id");

-- QA sampling queue over queued AI SMS drafts (rate-sampled or manual).
CREATE TABLE IF NOT EXISTS "ai_sms_qa_samples" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "draft_id" integer NOT NULL REFERENCES "ai_sms_drafts"("id") ON DELETE CASCADE,
  "lead_id" integer REFERENCES "leads"("id"),
  "sample_reason" text NOT NULL DEFAULT 'rate_sample',
  "status" text NOT NULL DEFAULT 'pending',
  "score" integer,
  "notes" text,
  "reviewer_user_id" integer REFERENCES "users"("id"),
  "reviewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "ai_sms_qa_samples_org_draft_uniq"
  ON "ai_sms_qa_samples" ("organization_id", "draft_id");
CREATE INDEX IF NOT EXISTS "ai_sms_qa_samples_org_status_idx"
  ON "ai_sms_qa_samples" ("organization_id", "status", "id");

-- MCA-047: multi-step sequences. Steps are rows (below) so each
-- step run re-checks its own gates; exit conditions live here.
CREATE TABLE IF NOT EXISTS "sequences" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "exit_on_reply" boolean NOT NULL DEFAULT true,
  "exit_on_opt_out" boolean NOT NULL DEFAULT true,
  "exit_dispositions" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "goal" jsonb,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "sequences_org_status_idx"
  ON "sequences" ("organization_id", "status", "id");
CREATE TABLE IF NOT EXISTS "sequence_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "sequence_id" integer NOT NULL REFERENCES "sequences"("id") ON DELETE CASCADE,
  "step_index" integer NOT NULL,
  "step_type" text NOT NULL,
  "delay_minutes" integer NOT NULL DEFAULT 0,
  "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "sequence_steps_org_seq_index_uniq"
  ON "sequence_steps" ("organization_id", "sequence_id", "step_index");

-- Enrolment from a segment or explicit leads; durable job per step.
CREATE TABLE IF NOT EXISTS "sequence_enrolments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "sequence_id" integer NOT NULL REFERENCES "sequences"("id") ON DELETE CASCADE,
  "lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "status" text NOT NULL DEFAULT 'active',
  "current_step_index" integer NOT NULL DEFAULT 0,
  "source" text NOT NULL DEFAULT 'manual',
  "segment_id" integer,
  "exit_reason" text,
  "job_id" integer,
  "enrolled_by_user_id" integer REFERENCES "users"("id"),
  "enrolled_at" timestamp NOT NULL DEFAULT now(),
  "next_step_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "sequence_enrolments_org_status_idx"
  ON "sequence_enrolments" ("organization_id", "status", "id");
CREATE INDEX IF NOT EXISTS "sequence_enrolments_org_lead_idx"
  ON "sequence_enrolments" ("organization_id", "lead_id", "status");
CREATE TABLE IF NOT EXISTS "sequence_step_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "enrolment_id" integer NOT NULL REFERENCES "sequence_enrolments"("id") ON DELETE CASCADE,
  "sequence_id" integer NOT NULL REFERENCES "sequences"("id") ON DELETE CASCADE,
  "lead_id" integer REFERENCES "leads"("id"),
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
CREATE INDEX IF NOT EXISTS "sequence_step_runs_org_enrolment_idx"
  ON "sequence_step_runs" ("organization_id", "enrolment_id", "step_index");

-- MCA-047 unified inbox: one threaded conversation per lead.
-- Items are a projection over SMS/email/call/voicemail sources
-- (deduplicated by source_type+source_id); unread counts are
-- server counts over inbox_items, never browser state.
CREATE TABLE IF NOT EXISTS "inbox_conversations" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "lead_id" integer NOT NULL REFERENCES "leads"("id"),
  "assigned_user_id" integer REFERENCES "users"("id"),
  "status" text NOT NULL DEFAULT 'open',
  "last_item_at" timestamp,
  "last_inbound_at" timestamp,
  "last_outbound_at" timestamp,
  "last_channel" text,
  "last_preview" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_conversations_org_lead_uniq"
  ON "inbox_conversations" ("organization_id", "lead_id");
CREATE INDEX IF NOT EXISTS "inbox_conversations_org_last_idx"
  ON "inbox_conversations" ("organization_id", "last_item_at", "id");
CREATE TABLE IF NOT EXISTS "inbox_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "conversation_id" integer NOT NULL REFERENCES "inbox_conversations"("id") ON DELETE CASCADE,
  "lead_id" integer REFERENCES "leads"("id"),
  "channel" text NOT NULL,
  "direction" text NOT NULL,
  "source_type" text NOT NULL,
  "source_id" text NOT NULL,
  "subject" text,
  "body" text,
  "status" text,
  "occurred_at" timestamp NOT NULL DEFAULT now(),
  "read_at" timestamp,
  "read_by_user_id" integer REFERENCES "users"("id"),
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_items_org_source_uniq"
  ON "inbox_items" ("organization_id", "source_type", "source_id");
CREATE INDEX IF NOT EXISTS "inbox_items_org_conversation_idx"
  ON "inbox_items" ("organization_id", "conversation_id", "occurred_at", "id");
CREATE INDEX IF NOT EXISTS "inbox_items_org_unread_idx"
  ON "inbox_items" ("organization_id", "direction", "read_at");

-- MCA-048: native workflow builder. Definitions are versioned
-- (draft/publish/supersede/rollback); published versions immutable.
CREATE TABLE IF NOT EXISTS "workflows" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "name" text NOT NULL,
  "description" text,
  "status" text NOT NULL DEFAULT 'active',
  "created_by_user_id" integer REFERENCES "users"("id"),
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "workflows_org_status_idx"
  ON "workflows" ("organization_id", "status", "id");
CREATE TABLE IF NOT EXISTS "workflow_versions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "workflow_id" integer NOT NULL REFERENCES "workflows"("id") ON DELETE CASCADE,
  "version" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "definition" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "notes" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "published_by_user_id" integer REFERENCES "users"("id"),
  "published_at" timestamp,
  "superseded_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_versions_org_workflow_version_uniq"
  ON "workflow_versions" ("organization_id", "workflow_id", "version");
CREATE INDEX IF NOT EXISTS "workflow_versions_org_status_idx"
  ON "workflow_versions" ("organization_id", "workflow_id", "status");

-- Idempotent trigger handling: unique (org, idempotency_key).
CREATE TABLE IF NOT EXISTS "workflow_runs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "workflow_id" integer NOT NULL REFERENCES "workflows"("id") ON DELETE CASCADE,
  "workflow_version_id" integer REFERENCES "workflow_versions"("id"),
  "version" integer,
  "lead_id" integer REFERENCES "leads"("id"),
  "trigger_type" text NOT NULL,
  "trigger_context" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "idempotency_key" text NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "dry_run" boolean NOT NULL DEFAULT false,
  "job_id" integer,
  "result" jsonb,
  "error" text,
  "created_by_user_id" integer REFERENCES "users"("id"),
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_runs_org_idempotency_uniq"
  ON "workflow_runs" ("organization_id", "idempotency_key");
CREATE INDEX IF NOT EXISTS "workflow_runs_org_workflow_idx"
  ON "workflow_runs" ("organization_id", "workflow_id", "id");
CREATE TABLE IF NOT EXISTS "workflow_run_steps" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "workflow_run_id" integer NOT NULL REFERENCES "workflow_runs"("id") ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS "workflow_run_steps_org_run_idx"
  ON "workflow_run_steps" ("organization_id", "workflow_run_id", "step_index");

-- External workflow actions park here until a manager decides
-- (unless the action is configured for gates-mode execution).
CREATE TABLE IF NOT EXISTS "workflow_approvals" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL REFERENCES "organizations"("id"),
  "workflow_run_id" integer NOT NULL REFERENCES "workflow_runs"("id") ON DELETE CASCADE,
  "workflow_run_step_id" integer REFERENCES "workflow_run_steps"("id"),
  "workflow_id" integer NOT NULL REFERENCES "workflows"("id") ON DELETE CASCADE,
  "action_type" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "requested_at" timestamp NOT NULL DEFAULT now(),
  "expires_at" timestamp,
  "decided_by_user_id" integer REFERENCES "users"("id"),
  "decided_at" timestamp,
  "decision_note" text,
  "external_job_id" integer,
  "execution_result" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "workflow_approvals_org_status_idx"
  ON "workflow_approvals" ("organization_id", "status", "id");

-- Row level security: FORCE + tenant_isolation on every batch C table

ALTER TABLE "ai_sms_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_sms_settings" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_settings";
CREATE POLICY "tenant_isolation" ON "ai_sms_settings"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "ai_sms_drafts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_sms_drafts" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_drafts";
CREATE POLICY "tenant_isolation" ON "ai_sms_drafts"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "ai_sms_qa_samples" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_sms_qa_samples" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "ai_sms_qa_samples";
CREATE POLICY "tenant_isolation" ON "ai_sms_qa_samples"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sequences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sequences" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sequences";
CREATE POLICY "tenant_isolation" ON "sequences"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sequence_steps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sequence_steps" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_steps";
CREATE POLICY "tenant_isolation" ON "sequence_steps"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sequence_enrolments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sequence_enrolments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_enrolments";
CREATE POLICY "tenant_isolation" ON "sequence_enrolments"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "sequence_step_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sequence_step_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sequence_step_runs";
CREATE POLICY "tenant_isolation" ON "sequence_step_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "inbox_conversations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbox_conversations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "inbox_conversations";
CREATE POLICY "tenant_isolation" ON "inbox_conversations"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "inbox_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbox_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "inbox_items";
CREATE POLICY "tenant_isolation" ON "inbox_items"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "workflows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflows" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "workflows";
CREATE POLICY "tenant_isolation" ON "workflows"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "workflow_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflow_versions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_versions";
CREATE POLICY "tenant_isolation" ON "workflow_versions"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "workflow_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflow_runs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_runs";
CREATE POLICY "tenant_isolation" ON "workflow_runs"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "workflow_run_steps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflow_run_steps" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_run_steps";
CREATE POLICY "tenant_isolation" ON "workflow_run_steps"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

ALTER TABLE "workflow_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workflow_approvals" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "workflow_approvals";
CREATE POLICY "tenant_isolation" ON "workflow_approvals"
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR "organization_id"::text = current_setting('app.current_organization_id', true));

-- ---------------------------------------------------------------------------
-- Batch D (MCA-036 SIP-trunk fit): additive columns only, no new tables.
-- User-confirmed topology: Telnyx SIP trunk direct to the home-PC
-- Sophia. sip_destination is the SIP URI / registered endpoint
-- identifier as the trunk presents it; sip_trunk_id/name are plain
-- references for the operator. There is deliberately NO column for a
-- SIP credential/password anywhere in this schema: credentials live
-- only in Telnyx and on the home PC, never in this database.
-- transport stamps how a leg arrived ('sip_trunk' | 'call_control');
-- agent_online_at_routing records the heartbeat state the routing
-- decision was made with; hangup_cause / sip_response_code record the
-- no-answer evidence (e.g. 480/486/408/503) read from the webhook.
-- ---------------------------------------------------------------------------

ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_destination" text;
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_trunk_id" text;
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_trunk_name" text;
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_ring_timeout_seconds" integer;
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_fallback_mode" text;
ALTER TABLE "inbound_routing_configs"
  ADD COLUMN IF NOT EXISTS "sip_no_answer_action" text;
CREATE INDEX IF NOT EXISTS "inbound_routing_configs_org_sip_destination_idx"
  ON "inbound_routing_configs" ("organization_id", "sip_destination", "is_active");

ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "transport" text;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "sip_destination" text;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "sip_trunk_id" text;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "agent_online_at_routing" boolean;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "hangup_cause" text;
ALTER TABLE "inbound_calls"
  ADD COLUMN IF NOT EXISTS "sip_response_code" integer;
CREATE INDEX IF NOT EXISTS "inbound_calls_org_transport_started_idx"
  ON "inbound_calls" ("organization_id", "transport", "started_at", "id");

ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "transport" text;
ALTER TABLE "agent_call_syncs"
  ADD COLUMN IF NOT EXISTS "sip_destination" text;
