-- Migration 0014: Sprint 6 API / portal (MCA-044 AI cost ledger +
-- budgets + model routing + PII redaction policy, MCA-051
-- attribution report definitions/snapshots, MCA-049 public API keys
-- + OAuth clients + webhook subscriptions/deliveries, MCA-050
-- calendar/CRM connector configs + sync logs + calendar events,
-- MCA-052 server-side client portal, MCA-054 support tickets).
-- 23 tables. Additive only and idempotent; re-running the whole
-- file is safe. Apply via the server-side migration runner
-- (Settings -> Database Migrations, director-only, confirm
-- "APPLY 0014") on staging first; do not paste into the Neon SQL
-- editor (pastes truncated mid-file in Sprint 5).
--
-- HARDENED FROM THE START, same phased shape as 0012/0013, so it
-- completes against ANY pre-existing partial/legacy version of
-- its 23 tables (none of these names existed before Sprint 6, but
-- a stopped/truncated first run must still resume cleanly):
--
-- Phase 1 (per table, dependency order): create the table if
--   absent (full fresh-install shape, no inline foreign keys),
--   then ONE ALTER TABLE adding EVERY column with ADD COLUMN IF
--   NOT EXISTS (type + default, never NOT NULL, never an inline
--   foreign key). A partial table missing columns gains them all
--   here, before anything references them.
--   - Columns whose fresh shape is NOT NULL WITH a default are
--     added with that default (existing rows are filled by it).
--   - NOT NULL columns WITHOUT a default (e.g. organization_id,
--     name, token_hash) are added NULLABLE on a partial table: no
--     sentinel values are fabricated and no organisation is
--     invented for legacy rows. The app always writes these
--     columns; legacy rows with NULL organization_id stay
--     invisible to org RLS contexts (service context only).
-- Phase 2 (per table, DO block): backfill NULLs from the default
--   and SET NOT NULL for defaulted NOT NULL columns, and add the
--   primary key on "id" if the table has none. Each step is
--   exception-guarded: a failure raises an MCA_MIGRATION_WARNING
--   notice (surfaced by the runner in the result + audit) instead
--   of aborting the migration.
-- Phase 3 (per table, DO block): foreign keys are added as named
--   constraints (<table>_<column>_fk), skipped if any FK already
--   covers the column. Orphan legacy rows / missing referenced
--   tables / type mismatches raise MCA_MIGRATION_WARNING naming
--   the FK and leave that one FK unadded — clean the data and
--   re-run to add it. On a fresh install every FK is added.
--   Referenced legacy tables (organizations, users, leads,
--   usage_records) all have serial integer primary keys, and
--   every referencing column here is integer, so no UUID hazard
--   exists in this migration (unlike inbound_calls in 0013); a
--   type mismatch can only come from a hand-altered legacy table
--   and warn-skips as above. job_id columns (webhook_deliveries,
--   connector_sync_logs) are plain integers with NO foreign key,
--   matching 0012/0013: outbound_jobs rows are operational queue
--   state, not a referential parent.
-- Phase 4: indexes. Plain indexes run directly (all columns exist
--   by now). UNIQUE indexes are exception-guarded DO blocks:
--   legacy duplicate rows raise MCA_MIGRATION_WARNING naming the
--   index instead of aborting; dedupe and re-run to create it.
--   (Until then ON CONFLICT inserts relying on that index will
--   error at runtime — the warning is the signal to fix the data,
--   uniqueness is never silently dropped on a fresh install.)
--   The unique indexes are exactly the ON CONFLICT targets the
--   repositories use: ai_cost_entries (organization_id,
--   usage_record_id), ai_budget_alerts (organization_id,
--   budget_id, period_key, threshold_percent),
--   ai_model_routing_policies (organization_id, task_type),
--   pii_redaction_policies (organization_id), oauth_clients
--   (client_id), webhook_deliveries (organization_id,
--   idempotency_key), calendar_events (organization_id,
--   source_type, source_id).
-- Phase 5 (per table, DO block): ENABLE + FORCE row level
--   security and the tenant_isolation policy keyed on
--   app.current_organization_id ('service' bypass for service
--   bookkeeping only; unset = fail closed), matching 0008-0013.
--   The 'service' allowance is what the pre-organisation auth
--   lookups use — api_keys by key_prefix, oauth_clients by
--   client_id, portal_invites / portal_sessions by token_hash
--   resolve the organisation from the credential itself, exactly
--   like the sophia_agents lookup in 0013; every subsequent query
--   is re-scoped to that organisation. App-level organisation
--   filtering remains primary.
--
-- Design notes:
-- - Secrets are never stored plain: api_keys.key_hash and
--   oauth_clients.client_secret_hash are SHA-256 hashes;
--   portal_invites.token_hash / portal_sessions.token_hash are
--   SHA-256 hashes; webhook_subscriptions.secret_encrypted and
--   connector_configs.secret_encrypted are AES-256-GCM ciphertext
--   under the env master key (creation fails closed without it).
-- - NULL cost in ai_cost_entries means "operator rate not
--   configured", never an estimate; attribution snapshots are
--   delivery_status='not_sent' until a gated email path sends.
-- - Timestamps are plain "timestamp" like every 0012/0013 table
--   (the Sprint 6 notes originally said timestamptz; code writes
--   JS Dates and compares in JS, and consistency with the rest of
--   the schema wins — notes corrected in Batch D).
-- - Pre-migration the API reads degrade with storeAvailable=false
--   and mutations/auth fail closed (coded 503s); nothing here is
--   required for core CRM.

-- ===========================================================================
-- Phase 1: create tables + add every column (legacy-table proof)
-- ===========================================================================

-- ai_cost_entries
CREATE TABLE IF NOT EXISTS "ai_cost_entries" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "period_key" text NOT NULL,
  "metric" text NOT NULL,
  "provider" text,
  "model" text,
  "agent_key" text,
  "quantity" numeric NOT NULL,
  "unit" text NOT NULL,
  "unit_rate_usd" numeric,
  "cost_usd" numeric,
  "currency" text NOT NULL DEFAULT 'USD',
  "usage_record_id" integer,
  "source_type" text,
  "source_id" text,
  "idempotency_key" text,
  "rate_source" text NOT NULL,
  "metadata" jsonb,
  "occurred_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_cost_entries"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "period_key" text,
  ADD COLUMN IF NOT EXISTS "metric" text,
  ADD COLUMN IF NOT EXISTS "provider" text,
  ADD COLUMN IF NOT EXISTS "model" text,
  ADD COLUMN IF NOT EXISTS "agent_key" text,
  ADD COLUMN IF NOT EXISTS "quantity" numeric,
  ADD COLUMN IF NOT EXISTS "unit" text,
  ADD COLUMN IF NOT EXISTS "unit_rate_usd" numeric,
  ADD COLUMN IF NOT EXISTS "cost_usd" numeric,
  ADD COLUMN IF NOT EXISTS "currency" text DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS "usage_record_id" integer,
  ADD COLUMN IF NOT EXISTS "source_type" text,
  ADD COLUMN IF NOT EXISTS "source_id" text,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "rate_source" text,
  ADD COLUMN IF NOT EXISTS "metadata" jsonb,
  ADD COLUMN IF NOT EXISTS "occurred_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_budgets
CREATE TABLE IF NOT EXISTS "ai_budgets" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "period_type" text NOT NULL DEFAULT 'monthly',
  "monthly_limit_usd" numeric NOT NULL,
  "alert_threshold_percent" integer NOT NULL DEFAULT 80,
  "enforcement" text NOT NULL DEFAULT 'block_ai',
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_budgets"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "period_type" text DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS "monthly_limit_usd" numeric,
  ADD COLUMN IF NOT EXISTS "alert_threshold_percent" integer DEFAULT 80,
  ADD COLUMN IF NOT EXISTS "enforcement" text DEFAULT 'block_ai',
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_budget_alerts
CREATE TABLE IF NOT EXISTS "ai_budget_alerts" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "budget_id" integer NOT NULL,
  "period_key" text NOT NULL,
  "threshold_percent" integer NOT NULL,
  "spent_usd" numeric NOT NULL,
  "limit_usd" numeric NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_budget_alerts"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "budget_id" integer,
  ADD COLUMN IF NOT EXISTS "period_key" text,
  ADD COLUMN IF NOT EXISTS "threshold_percent" integer,
  ADD COLUMN IF NOT EXISTS "spent_usd" numeric,
  ADD COLUMN IF NOT EXISTS "limit_usd" numeric,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ai_model_routing_policies
CREATE TABLE IF NOT EXISTS "ai_model_routing_policies" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "task_type" text NOT NULL,
  "preferred_provider" text,
  "preferred_model" text,
  "fallback_model" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "ai_model_routing_policies"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "task_type" text,
  ADD COLUMN IF NOT EXISTS "preferred_provider" text,
  ADD COLUMN IF NOT EXISTS "preferred_model" text,
  ADD COLUMN IF NOT EXISTS "fallback_model" text,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- pii_redaction_policies
CREATE TABLE IF NOT EXISTS "pii_redaction_policies" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "fields" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "apply_to_logs" boolean NOT NULL DEFAULT true,
  "apply_to_exports" boolean NOT NULL DEFAULT false,
  "apply_to_prompts" boolean NOT NULL DEFAULT true,
  "mask_style" text NOT NULL DEFAULT 'full',
  "is_active" boolean NOT NULL DEFAULT true,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "pii_redaction_policies"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "fields" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "apply_to_logs" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "apply_to_exports" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "apply_to_prompts" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "mask_style" text DEFAULT 'full',
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- attribution_report_definitions
CREATE TABLE IF NOT EXISTS "attribution_report_definitions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "period_type" text NOT NULL DEFAULT 'monthly',
  "schedule_cron" text,
  "recipients" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "attribution_report_definitions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "period_type" text DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS "schedule_cron" text,
  ADD COLUMN IF NOT EXISTS "recipients" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- attribution_report_snapshots
CREATE TABLE IF NOT EXISTS "attribution_report_snapshots" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "definition_id" integer,
  "period_key" text NOT NULL,
  "payload" jsonb NOT NULL,
  "delivery_status" text NOT NULL DEFAULT 'not_sent',
  "delivery_note" text,
  "generated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "attribution_report_snapshots"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "definition_id" integer,
  ADD COLUMN IF NOT EXISTS "period_key" text,
  ADD COLUMN IF NOT EXISTS "payload" jsonb,
  ADD COLUMN IF NOT EXISTS "delivery_status" text DEFAULT 'not_sent',
  ADD COLUMN IF NOT EXISTS "delivery_note" text,
  ADD COLUMN IF NOT EXISTS "generated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- api_keys
CREATE TABLE IF NOT EXISTS "api_keys" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "key_prefix" text NOT NULL,
  "key_hash" text NOT NULL,
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "rate_limit_per_minute" integer NOT NULL DEFAULT 120,
  "expires_at" timestamp,
  "revoked_at" timestamp,
  "last_used_at" timestamp,
  "last_used_ip" text,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "api_keys"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "key_prefix" text,
  ADD COLUMN IF NOT EXISTS "key_hash" text,
  ADD COLUMN IF NOT EXISTS "scopes" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "rate_limit_per_minute" integer DEFAULT 120,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_used_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_used_ip" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- oauth_clients
CREATE TABLE IF NOT EXISTS "oauth_clients" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "client_id" text NOT NULL,
  "client_secret_hash" text NOT NULL,
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "rate_limit_per_minute" integer NOT NULL DEFAULT 120,
  "expires_at" timestamp,
  "revoked_at" timestamp,
  "last_used_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "oauth_clients"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "client_id" text,
  ADD COLUMN IF NOT EXISTS "client_secret_hash" text,
  ADD COLUMN IF NOT EXISTS "scopes" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "rate_limit_per_minute" integer DEFAULT 120,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_used_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- webhook_subscriptions
CREATE TABLE IF NOT EXISTS "webhook_subscriptions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "events" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "secret_encrypted" text NOT NULL,
  "secret_prefix" text NOT NULL,
  "is_active" boolean NOT NULL DEFAULT true,
  "last_delivery_at" timestamp,
  "last_delivery_status" text,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "webhook_subscriptions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "url" text,
  ADD COLUMN IF NOT EXISTS "events" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "secret_encrypted" text,
  ADD COLUMN IF NOT EXISTS "secret_prefix" text,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "last_delivery_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_delivery_status" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- webhook_deliveries
CREATE TABLE IF NOT EXISTS "webhook_deliveries" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "subscription_id" integer NOT NULL,
  "event_type" text NOT NULL,
  "event_id" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 5,
  "next_attempt_at" timestamp,
  "last_attempt_at" timestamp,
  "response_status" integer,
  "last_error" text,
  "job_id" integer,
  "delivered_at" timestamp,
  "idempotency_key" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "subscription_id" integer,
  ADD COLUMN IF NOT EXISTS "event_type" text,
  ADD COLUMN IF NOT EXISTS "event_id" text,
  ADD COLUMN IF NOT EXISTS "payload" jsonb,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_attempts" integer DEFAULT 5,
  ADD COLUMN IF NOT EXISTS "next_attempt_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_attempt_at" timestamp,
  ADD COLUMN IF NOT EXISTS "response_status" integer,
  ADD COLUMN IF NOT EXISTS "last_error" text,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "delivered_at" timestamp,
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- connector_configs
CREATE TABLE IF NOT EXISTS "connector_configs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "connector_type" text NOT NULL,
  "name" text NOT NULL,
  "status" text NOT NULL DEFAULT 'not_configured',
  "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "secret_encrypted" text,
  "secret_prefix" text,
  "last_sync_at" timestamp,
  "last_sync_status" text,
  "last_error" text,
  "created_by_user_id" integer,
  "archived_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "connector_configs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "connector_type" text,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'not_configured',
  ADD COLUMN IF NOT EXISTS "config" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "secret_encrypted" text,
  ADD COLUMN IF NOT EXISTS "secret_prefix" text,
  ADD COLUMN IF NOT EXISTS "last_sync_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_sync_status" text,
  ADD COLUMN IF NOT EXISTS "last_error" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "archived_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- connector_sync_logs
CREATE TABLE IF NOT EXISTS "connector_sync_logs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "connector_config_id" integer,
  "connector_type" text NOT NULL,
  "direction" text NOT NULL,
  "entity_type" text NOT NULL,
  "entity_id" text,
  "action" text NOT NULL,
  "status" text NOT NULL,
  "conflict" jsonb,
  "detail" jsonb,
  "error" text,
  "job_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "connector_sync_logs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "connector_config_id" integer,
  ADD COLUMN IF NOT EXISTS "connector_type" text,
  ADD COLUMN IF NOT EXISTS "direction" text,
  ADD COLUMN IF NOT EXISTS "entity_type" text,
  ADD COLUMN IF NOT EXISTS "entity_id" text,
  ADD COLUMN IF NOT EXISTS "action" text,
  ADD COLUMN IF NOT EXISTS "status" text,
  ADD COLUMN IF NOT EXISTS "conflict" jsonb,
  ADD COLUMN IF NOT EXISTS "detail" jsonb,
  ADD COLUMN IF NOT EXISTS "error" text,
  ADD COLUMN IF NOT EXISTS "job_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- calendar_events
CREATE TABLE IF NOT EXISTS "calendar_events" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "connector_config_id" integer,
  "lead_id" integer,
  "source_type" text NOT NULL,
  "source_id" text NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "starts_at" timestamp NOT NULL,
  "ends_at" timestamp NOT NULL,
  "timezone" text,
  "attendees" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "external_event_id" text,
  "external_calendar_id" text,
  "status" text NOT NULL DEFAULT 'pending_sync',
  "last_synced_at" timestamp,
  "sync_error" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "calendar_events"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "connector_config_id" integer,
  ADD COLUMN IF NOT EXISTS "lead_id" integer,
  ADD COLUMN IF NOT EXISTS "source_type" text,
  ADD COLUMN IF NOT EXISTS "source_id" text,
  ADD COLUMN IF NOT EXISTS "title" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "starts_at" timestamp,
  ADD COLUMN IF NOT EXISTS "ends_at" timestamp,
  ADD COLUMN IF NOT EXISTS "timezone" text,
  ADD COLUMN IF NOT EXISTS "attendees" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "external_event_id" text,
  ADD COLUMN IF NOT EXISTS "external_calendar_id" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending_sync',
  ADD COLUMN IF NOT EXISTS "last_synced_at" timestamp,
  ADD COLUMN IF NOT EXISTS "sync_error" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_clients
CREATE TABLE IF NOT EXISTS "portal_clients" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL,
  "status" text NOT NULL DEFAULT 'invited',
  "last_seen_at" timestamp,
  "revoked_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_clients"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "email" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'invited',
  ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_invites
CREATE TABLE IF NOT EXISTS "portal_invites" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "portal_client_id" integer NOT NULL,
  "email" text NOT NULL,
  "token_hash" text NOT NULL,
  "token_prefix" text NOT NULL,
  "grants" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "expires_at" timestamp NOT NULL,
  "accepted_at" timestamp,
  "revoked_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_invites"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "portal_client_id" integer,
  ADD COLUMN IF NOT EXISTS "email" text,
  ADD COLUMN IF NOT EXISTS "token_hash" text,
  ADD COLUMN IF NOT EXISTS "token_prefix" text,
  ADD COLUMN IF NOT EXISTS "grants" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "accepted_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_grants
CREATE TABLE IF NOT EXISTS "portal_grants" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "portal_client_id" integer NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text,
  "label" text,
  "can_approve" boolean NOT NULL DEFAULT false,
  "granted_by_user_id" integer,
  "revoked_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_grants"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "portal_client_id" integer,
  ADD COLUMN IF NOT EXISTS "resource_type" text,
  ADD COLUMN IF NOT EXISTS "resource_id" text,
  ADD COLUMN IF NOT EXISTS "label" text,
  ADD COLUMN IF NOT EXISTS "can_approve" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "granted_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_sessions
CREATE TABLE IF NOT EXISTS "portal_sessions" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "portal_client_id" integer NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamp NOT NULL,
  "revoked_at" timestamp,
  "last_seen_at" timestamp,
  "ip_address" text,
  "user_agent" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_sessions"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "portal_client_id" integer,
  ADD COLUMN IF NOT EXISTS "token_hash" text,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp,
  ADD COLUMN IF NOT EXISTS "ip_address" text,
  ADD COLUMN IF NOT EXISTS "user_agent" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_approval_items
CREATE TABLE IF NOT EXISTS "portal_approval_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "portal_client_id" integer NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "resource_type" text,
  "resource_id" text,
  "status" text NOT NULL DEFAULT 'pending',
  "decided_at" timestamp,
  "decision_note" text,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_approval_items"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "portal_client_id" integer,
  ADD COLUMN IF NOT EXISTS "title" text,
  ADD COLUMN IF NOT EXISTS "description" text,
  ADD COLUMN IF NOT EXISTS "resource_type" text,
  ADD COLUMN IF NOT EXISTS "resource_id" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "decided_at" timestamp,
  ADD COLUMN IF NOT EXISTS "decision_note" text,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_feedback
CREATE TABLE IF NOT EXISTS "portal_feedback" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "portal_client_id" integer NOT NULL,
  "resource_type" text,
  "resource_id" text,
  "kind" text NOT NULL DEFAULT 'comment',
  "body" text NOT NULL,
  "status" text NOT NULL DEFAULT 'open',
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_feedback"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "portal_client_id" integer,
  ADD COLUMN IF NOT EXISTS "resource_type" text,
  ADD COLUMN IF NOT EXISTS "resource_id" text,
  ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'comment',
  ADD COLUMN IF NOT EXISTS "body" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- portal_settings
CREATE TABLE IF NOT EXISTS "portal_settings" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "display_name" text,
  "logo_url" text,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "portal_settings"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "display_name" text,
  ADD COLUMN IF NOT EXISTS "logo_url" text,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- support_tickets
CREATE TABLE IF NOT EXISTS "support_tickets" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "subject" text NOT NULL,
  "category" text NOT NULL,
  "priority" text NOT NULL DEFAULT 'normal',
  "status" text NOT NULL DEFAULT 'open',
  "created_by_user_id" integer,
  "created_by_email" text,
  "assigned_to_user_id" integer,
  "resolved_at" timestamp,
  "closed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "support_tickets"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "subject" text,
  ADD COLUMN IF NOT EXISTS "category" text,
  ADD COLUMN IF NOT EXISTS "priority" text DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_by_email" text,
  ADD COLUMN IF NOT EXISTS "assigned_to_user_id" integer,
  ADD COLUMN IF NOT EXISTS "resolved_at" timestamp,
  ADD COLUMN IF NOT EXISTS "closed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- support_ticket_messages
CREATE TABLE IF NOT EXISTS "support_ticket_messages" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "ticket_id" integer NOT NULL,
  "author_user_id" integer,
  "author_email" text,
  "author_role" text,
  "body" text NOT NULL,
  "is_internal" boolean NOT NULL DEFAULT false,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "support_ticket_messages"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "ticket_id" integer,
  ADD COLUMN IF NOT EXISTS "author_user_id" integer,
  ADD COLUMN IF NOT EXISTS "author_email" text,
  ADD COLUMN IF NOT EXISTS "author_role" text,
  ADD COLUMN IF NOT EXISTS "body" text,
  ADD COLUMN IF NOT EXISTS "is_internal" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ===========================================================================
-- Phase 2: backfill + SET NOT NULL (defaulted columns) + primary keys
-- ===========================================================================

-- ai_cost_entries
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_cost_entries" SET "currency" = 'USD' WHERE "currency" IS NULL;
    ALTER TABLE "ai_cost_entries" ALTER COLUMN "currency" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_cost_entries.currency backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_cost_entries" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_cost_entries" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_cost_entries.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_cost_entries" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_cost_entries" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_cost_entries.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_cost_entries'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_cost_entries" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_cost_entries primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_budgets
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_budgets" SET "period_type" = 'monthly' WHERE "period_type" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "period_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.period_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budgets" SET "alert_threshold_percent" = 80 WHERE "alert_threshold_percent" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "alert_threshold_percent" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.alert_threshold_percent backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budgets" SET "enforcement" = 'block_ai' WHERE "enforcement" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "enforcement" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.enforcement backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budgets" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budgets" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budgets" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_budgets" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_budgets'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_budgets" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budgets primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_budget_alerts
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_budget_alerts" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_budget_alerts" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budget_alerts.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_budget_alerts" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_budget_alerts" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budget_alerts.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_budget_alerts'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_budget_alerts" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_budget_alerts primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_model_routing_policies
DO $mca$
BEGIN
  BEGIN
    UPDATE "ai_model_routing_policies" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "ai_model_routing_policies" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_model_routing_policies.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_model_routing_policies" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "ai_model_routing_policies" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_model_routing_policies.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "ai_model_routing_policies" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "ai_model_routing_policies" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_model_routing_policies.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'ai_model_routing_policies'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "ai_model_routing_policies" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: ai_model_routing_policies primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pii_redaction_policies
DO $mca$
BEGIN
  BEGIN
    UPDATE "pii_redaction_policies" SET "fields" = '[]'::jsonb WHERE "fields" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "fields" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.fields backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "apply_to_logs" = true WHERE "apply_to_logs" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "apply_to_logs" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.apply_to_logs backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "apply_to_exports" = false WHERE "apply_to_exports" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "apply_to_exports" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.apply_to_exports backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "apply_to_prompts" = true WHERE "apply_to_prompts" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "apply_to_prompts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.apply_to_prompts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "mask_style" = 'full' WHERE "mask_style" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "mask_style" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.mask_style backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "pii_redaction_policies" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "pii_redaction_policies" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'pii_redaction_policies'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "pii_redaction_policies" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: pii_redaction_policies primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- attribution_report_definitions
DO $mca$
BEGIN
  BEGIN
    UPDATE "attribution_report_definitions" SET "period_type" = 'monthly' WHERE "period_type" IS NULL;
    ALTER TABLE "attribution_report_definitions" ALTER COLUMN "period_type" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions.period_type backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_definitions" SET "recipients" = '[]'::jsonb WHERE "recipients" IS NULL;
    ALTER TABLE "attribution_report_definitions" ALTER COLUMN "recipients" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions.recipients backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_definitions" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "attribution_report_definitions" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_definitions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "attribution_report_definitions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_definitions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "attribution_report_definitions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'attribution_report_definitions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "attribution_report_definitions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_definitions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- attribution_report_snapshots
DO $mca$
BEGIN
  BEGIN
    UPDATE "attribution_report_snapshots" SET "delivery_status" = 'not_sent' WHERE "delivery_status" IS NULL;
    ALTER TABLE "attribution_report_snapshots" ALTER COLUMN "delivery_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_snapshots.delivery_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_snapshots" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "attribution_report_snapshots" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_snapshots.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "attribution_report_snapshots" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "attribution_report_snapshots" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_snapshots.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'attribution_report_snapshots'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "attribution_report_snapshots" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: attribution_report_snapshots primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- api_keys
DO $mca$
BEGIN
  BEGIN
    UPDATE "api_keys" SET "scopes" = '[]'::jsonb WHERE "scopes" IS NULL;
    ALTER TABLE "api_keys" ALTER COLUMN "scopes" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: api_keys.scopes backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "api_keys" SET "rate_limit_per_minute" = 120 WHERE "rate_limit_per_minute" IS NULL;
    ALTER TABLE "api_keys" ALTER COLUMN "rate_limit_per_minute" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: api_keys.rate_limit_per_minute backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "api_keys" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "api_keys" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: api_keys.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "api_keys" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "api_keys" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: api_keys.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'api_keys'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "api_keys" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: api_keys primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- oauth_clients
DO $mca$
BEGIN
  BEGIN
    UPDATE "oauth_clients" SET "scopes" = '[]'::jsonb WHERE "scopes" IS NULL;
    ALTER TABLE "oauth_clients" ALTER COLUMN "scopes" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: oauth_clients.scopes backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "oauth_clients" SET "rate_limit_per_minute" = 120 WHERE "rate_limit_per_minute" IS NULL;
    ALTER TABLE "oauth_clients" ALTER COLUMN "rate_limit_per_minute" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: oauth_clients.rate_limit_per_minute backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "oauth_clients" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "oauth_clients" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: oauth_clients.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "oauth_clients" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "oauth_clients" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: oauth_clients.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'oauth_clients'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "oauth_clients" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: oauth_clients primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- webhook_subscriptions
DO $mca$
BEGIN
  BEGIN
    UPDATE "webhook_subscriptions" SET "events" = '[]'::jsonb WHERE "events" IS NULL;
    ALTER TABLE "webhook_subscriptions" ALTER COLUMN "events" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_subscriptions.events backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_subscriptions" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "webhook_subscriptions" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_subscriptions.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_subscriptions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "webhook_subscriptions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_subscriptions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_subscriptions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "webhook_subscriptions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_subscriptions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'webhook_subscriptions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "webhook_subscriptions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_subscriptions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- webhook_deliveries
DO $mca$
BEGIN
  BEGIN
    UPDATE "webhook_deliveries" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "webhook_deliveries" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_deliveries" SET "attempts" = 0 WHERE "attempts" IS NULL;
    ALTER TABLE "webhook_deliveries" ALTER COLUMN "attempts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries.attempts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_deliveries" SET "max_attempts" = 5 WHERE "max_attempts" IS NULL;
    ALTER TABLE "webhook_deliveries" ALTER COLUMN "max_attempts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries.max_attempts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_deliveries" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "webhook_deliveries" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "webhook_deliveries" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "webhook_deliveries" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'webhook_deliveries'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "webhook_deliveries" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: webhook_deliveries primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- connector_configs
DO $mca$
BEGIN
  BEGIN
    UPDATE "connector_configs" SET "status" = 'not_configured' WHERE "status" IS NULL;
    ALTER TABLE "connector_configs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_configs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "connector_configs" SET "config" = '{}'::jsonb WHERE "config" IS NULL;
    ALTER TABLE "connector_configs" ALTER COLUMN "config" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_configs.config backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "connector_configs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "connector_configs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_configs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "connector_configs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "connector_configs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_configs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'connector_configs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "connector_configs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_configs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- connector_sync_logs
DO $mca$
BEGIN
  BEGIN
    UPDATE "connector_sync_logs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "connector_sync_logs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_sync_logs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "connector_sync_logs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "connector_sync_logs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_sync_logs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'connector_sync_logs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "connector_sync_logs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: connector_sync_logs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- calendar_events
DO $mca$
BEGIN
  BEGIN
    UPDATE "calendar_events" SET "attendees" = '[]'::jsonb WHERE "attendees" IS NULL;
    ALTER TABLE "calendar_events" ALTER COLUMN "attendees" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: calendar_events.attendees backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "calendar_events" SET "status" = 'pending_sync' WHERE "status" IS NULL;
    ALTER TABLE "calendar_events" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: calendar_events.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "calendar_events" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "calendar_events" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: calendar_events.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "calendar_events" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "calendar_events" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: calendar_events.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'calendar_events'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "calendar_events" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: calendar_events primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_clients
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_clients" SET "status" = 'invited' WHERE "status" IS NULL;
    ALTER TABLE "portal_clients" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_clients.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_clients" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_clients" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_clients.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_clients" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_clients" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_clients.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_clients'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_clients" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_clients primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_invites
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_invites" SET "grants" = '[]'::jsonb WHERE "grants" IS NULL;
    ALTER TABLE "portal_invites" ALTER COLUMN "grants" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_invites.grants backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_invites" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "portal_invites" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_invites.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_invites" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_invites" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_invites.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_invites" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_invites" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_invites.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_invites'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_invites" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_invites primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_grants
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_grants" SET "can_approve" = false WHERE "can_approve" IS NULL;
    ALTER TABLE "portal_grants" ALTER COLUMN "can_approve" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_grants.can_approve backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_grants" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_grants" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_grants.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_grants" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_grants" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_grants.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_grants'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_grants" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_grants primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_sessions
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_sessions" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_sessions" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_sessions.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_sessions" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_sessions" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_sessions.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_sessions'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_sessions" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_sessions primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_approval_items
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_approval_items" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "portal_approval_items" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_approval_items.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_approval_items" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_approval_items" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_approval_items.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_approval_items" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_approval_items" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_approval_items.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_approval_items'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_approval_items" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_approval_items primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_feedback
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_feedback" SET "kind" = 'comment' WHERE "kind" IS NULL;
    ALTER TABLE "portal_feedback" ALTER COLUMN "kind" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_feedback.kind backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_feedback" SET "status" = 'open' WHERE "status" IS NULL;
    ALTER TABLE "portal_feedback" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_feedback.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_feedback" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_feedback" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_feedback.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_feedback" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_feedback" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_feedback.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_feedback'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_feedback" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_feedback primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_settings
DO $mca$
BEGIN
  BEGIN
    UPDATE "portal_settings" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "portal_settings" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_settings.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "portal_settings" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "portal_settings" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_settings.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'portal_settings'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "portal_settings" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: portal_settings primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- support_tickets
DO $mca$
BEGIN
  BEGIN
    UPDATE "support_tickets" SET "priority" = 'normal' WHERE "priority" IS NULL;
    ALTER TABLE "support_tickets" ALTER COLUMN "priority" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_tickets.priority backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "support_tickets" SET "status" = 'open' WHERE "status" IS NULL;
    ALTER TABLE "support_tickets" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_tickets.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "support_tickets" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "support_tickets" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_tickets.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "support_tickets" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "support_tickets" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_tickets.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'support_tickets'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "support_tickets" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: support_tickets primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- support_ticket_messages
DO $mca$
BEGIN
  BEGIN
    UPDATE "support_ticket_messages" SET "is_internal" = false WHERE "is_internal" IS NULL;
    ALTER TABLE "support_ticket_messages" ALTER COLUMN "is_internal" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_ticket_messages.is_internal backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "support_ticket_messages" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "support_ticket_messages" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_ticket_messages.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "support_ticket_messages" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "support_ticket_messages" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: support_ticket_messages.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'support_ticket_messages'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "support_ticket_messages" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: support_ticket_messages primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ===========================================================================
-- Phase 3: foreign keys (guarded; orphans warn, never abort)
-- ===========================================================================

-- ai_cost_entries
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_cost_entries'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_cost_entries" ADD CONSTRAINT "ai_cost_entries_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_cost_entries.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_cost_entries'::regclass AND con.contype = 'f' AND att.attname = 'usage_record_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_cost_entries" ADD CONSTRAINT "ai_cost_entries_usage_record_id_fk"
        FOREIGN KEY ("usage_record_id") REFERENCES "usage_records"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_cost_entries.usage_record_id -> usage_records.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_budgets
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_budgets'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_budgets" ADD CONSTRAINT "ai_budgets_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_budgets.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_budgets'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_budgets" ADD CONSTRAINT "ai_budgets_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_budgets.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_budget_alerts
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_budget_alerts'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_budget_alerts" ADD CONSTRAINT "ai_budget_alerts_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_budget_alerts.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_budget_alerts'::regclass AND con.contype = 'f' AND att.attname = 'budget_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_budget_alerts" ADD CONSTRAINT "ai_budget_alerts_budget_id_fk"
        FOREIGN KEY ("budget_id") REFERENCES "ai_budgets"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_budget_alerts.budget_id -> ai_budgets.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ai_model_routing_policies
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_model_routing_policies'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_model_routing_policies" ADD CONSTRAINT "ai_model_routing_policies_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_model_routing_policies.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'ai_model_routing_policies'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "ai_model_routing_policies" ADD CONSTRAINT "ai_model_routing_policies_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key ai_model_routing_policies.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- pii_redaction_policies
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pii_redaction_policies'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "pii_redaction_policies" ADD CONSTRAINT "pii_redaction_policies_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pii_redaction_policies.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'pii_redaction_policies'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "pii_redaction_policies" ADD CONSTRAINT "pii_redaction_policies_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key pii_redaction_policies.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- attribution_report_definitions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'attribution_report_definitions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "attribution_report_definitions" ADD CONSTRAINT "attribution_report_definitions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key attribution_report_definitions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'attribution_report_definitions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "attribution_report_definitions" ADD CONSTRAINT "attribution_report_definitions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key attribution_report_definitions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- attribution_report_snapshots
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'attribution_report_snapshots'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "attribution_report_snapshots" ADD CONSTRAINT "attribution_report_snapshots_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key attribution_report_snapshots.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'attribution_report_snapshots'::regclass AND con.contype = 'f' AND att.attname = 'definition_id'
  ) THEN
    BEGIN
      ALTER TABLE "attribution_report_snapshots" ADD CONSTRAINT "attribution_report_snapshots_definition_id_fk"
        FOREIGN KEY ("definition_id") REFERENCES "attribution_report_definitions"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key attribution_report_snapshots.definition_id -> attribution_report_definitions.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'attribution_report_snapshots'::regclass AND con.contype = 'f' AND att.attname = 'generated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "attribution_report_snapshots" ADD CONSTRAINT "attribution_report_snapshots_generated_by_user_id_fk"
        FOREIGN KEY ("generated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key attribution_report_snapshots.generated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- api_keys
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'api_keys'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key api_keys.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'api_keys'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key api_keys.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- oauth_clients
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'oauth_clients'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key oauth_clients.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'oauth_clients'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key oauth_clients.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- webhook_subscriptions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'webhook_subscriptions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key webhook_subscriptions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'webhook_subscriptions'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key webhook_subscriptions.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- webhook_deliveries
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'webhook_deliveries'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key webhook_deliveries.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'webhook_deliveries'::regclass AND con.contype = 'f' AND att.attname = 'subscription_id'
  ) THEN
    BEGIN
      ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_subscription_id_fk"
        FOREIGN KEY ("subscription_id") REFERENCES "webhook_subscriptions"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key webhook_deliveries.subscription_id -> webhook_subscriptions.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- connector_configs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'connector_configs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "connector_configs" ADD CONSTRAINT "connector_configs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key connector_configs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'connector_configs'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "connector_configs" ADD CONSTRAINT "connector_configs_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key connector_configs.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- connector_sync_logs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'connector_sync_logs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "connector_sync_logs" ADD CONSTRAINT "connector_sync_logs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key connector_sync_logs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'connector_sync_logs'::regclass AND con.contype = 'f' AND att.attname = 'connector_config_id'
  ) THEN
    BEGIN
      ALTER TABLE "connector_sync_logs" ADD CONSTRAINT "connector_sync_logs_connector_config_id_fk"
        FOREIGN KEY ("connector_config_id") REFERENCES "connector_configs"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key connector_sync_logs.connector_config_id -> connector_configs.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- calendar_events
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'calendar_events'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key calendar_events.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'calendar_events'::regclass AND con.contype = 'f' AND att.attname = 'connector_config_id'
  ) THEN
    BEGIN
      ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_connector_config_id_fk"
        FOREIGN KEY ("connector_config_id") REFERENCES "connector_configs"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key calendar_events.connector_config_id -> connector_configs.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'calendar_events'::regclass AND con.contype = 'f' AND att.attname = 'lead_id'
  ) THEN
    BEGIN
      ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_lead_id_fk"
        FOREIGN KEY ("lead_id") REFERENCES "leads"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key calendar_events.lead_id -> leads.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_clients
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_clients'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_clients" ADD CONSTRAINT "portal_clients_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_clients.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_clients'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_clients" ADD CONSTRAINT "portal_clients_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_clients.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_invites
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_invites'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_invites" ADD CONSTRAINT "portal_invites_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_invites.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_invites'::regclass AND con.contype = 'f' AND att.attname = 'portal_client_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_invites" ADD CONSTRAINT "portal_invites_portal_client_id_fk"
        FOREIGN KEY ("portal_client_id") REFERENCES "portal_clients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_invites.portal_client_id -> portal_clients.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_invites'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_invites" ADD CONSTRAINT "portal_invites_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_invites.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_grants
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_grants'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_grants" ADD CONSTRAINT "portal_grants_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_grants.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_grants'::regclass AND con.contype = 'f' AND att.attname = 'portal_client_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_grants" ADD CONSTRAINT "portal_grants_portal_client_id_fk"
        FOREIGN KEY ("portal_client_id") REFERENCES "portal_clients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_grants.portal_client_id -> portal_clients.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_grants'::regclass AND con.contype = 'f' AND att.attname = 'granted_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_grants" ADD CONSTRAINT "portal_grants_granted_by_user_id_fk"
        FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_grants.granted_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_sessions
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_sessions'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_sessions" ADD CONSTRAINT "portal_sessions_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_sessions.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_sessions'::regclass AND con.contype = 'f' AND att.attname = 'portal_client_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_sessions" ADD CONSTRAINT "portal_sessions_portal_client_id_fk"
        FOREIGN KEY ("portal_client_id") REFERENCES "portal_clients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_sessions.portal_client_id -> portal_clients.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_approval_items
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_approval_items'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_approval_items" ADD CONSTRAINT "portal_approval_items_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_approval_items.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_approval_items'::regclass AND con.contype = 'f' AND att.attname = 'portal_client_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_approval_items" ADD CONSTRAINT "portal_approval_items_portal_client_id_fk"
        FOREIGN KEY ("portal_client_id") REFERENCES "portal_clients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_approval_items.portal_client_id -> portal_clients.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_approval_items'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_approval_items" ADD CONSTRAINT "portal_approval_items_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_approval_items.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_feedback
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_feedback'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_feedback" ADD CONSTRAINT "portal_feedback_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_feedback.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_feedback'::regclass AND con.contype = 'f' AND att.attname = 'portal_client_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_feedback" ADD CONSTRAINT "portal_feedback_portal_client_id_fk"
        FOREIGN KEY ("portal_client_id") REFERENCES "portal_clients"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_feedback.portal_client_id -> portal_clients.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- portal_settings
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_settings'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_settings" ADD CONSTRAINT "portal_settings_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_settings.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'portal_settings'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "portal_settings" ADD CONSTRAINT "portal_settings_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key portal_settings.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- support_tickets
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_tickets'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_tickets.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_tickets'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_tickets.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_tickets'::regclass AND con.contype = 'f' AND att.attname = 'assigned_to_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assigned_to_user_id_fk"
        FOREIGN KEY ("assigned_to_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_tickets.assigned_to_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- support_ticket_messages
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_ticket_messages'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_ticket_messages" ADD CONSTRAINT "support_ticket_messages_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_ticket_messages.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_ticket_messages'::regclass AND con.contype = 'f' AND att.attname = 'ticket_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_ticket_messages" ADD CONSTRAINT "support_ticket_messages_ticket_id_fk"
        FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_ticket_messages.ticket_id -> support_tickets.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'support_ticket_messages'::regclass AND con.contype = 'f' AND att.attname = 'author_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "support_ticket_messages" ADD CONSTRAINT "support_ticket_messages_author_user_id_fk"
        FOREIGN KEY ("author_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key support_ticket_messages.author_user_id -> users.id not added: %', SQLERRM;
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
    CREATE UNIQUE INDEX IF NOT EXISTS "ai_cost_entries_org_usage_record_uniq"
      ON "ai_cost_entries" ("organization_id", "usage_record_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index ai_cost_entries_org_usage_record_uniq on ai_cost_entries not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "ai_cost_entries_org_period_idx"
  ON "ai_cost_entries" ("organization_id", "period_key");

CREATE INDEX IF NOT EXISTS "ai_budgets_org_active_idx"
  ON "ai_budgets" ("organization_id", "is_active");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "ai_budget_alerts_org_budget_period_threshold_uniq"
      ON "ai_budget_alerts" ("organization_id", "budget_id", "period_key", "threshold_percent");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index ai_budget_alerts_org_budget_period_threshold_uniq on ai_budget_alerts not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "ai_model_routing_policies_org_task_uniq"
      ON "ai_model_routing_policies" ("organization_id", "task_type");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index ai_model_routing_policies_org_task_uniq on ai_model_routing_policies not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "pii_redaction_policies_org_uniq"
      ON "pii_redaction_policies" ("organization_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index pii_redaction_policies_org_uniq on pii_redaction_policies not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "attribution_report_definitions_org_idx"
  ON "attribution_report_definitions" ("organization_id");

CREATE INDEX IF NOT EXISTS "attribution_report_snapshots_org_definition_idx"
  ON "attribution_report_snapshots" ("organization_id", "definition_id");

CREATE INDEX IF NOT EXISTS "api_keys_key_prefix_idx"
  ON "api_keys" ("key_prefix");

CREATE INDEX IF NOT EXISTS "api_keys_org_idx"
  ON "api_keys" ("organization_id");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "oauth_clients_client_id_uniq"
      ON "oauth_clients" ("client_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index oauth_clients_client_id_uniq on oauth_clients not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "oauth_clients_org_idx"
  ON "oauth_clients" ("organization_id");

CREATE INDEX IF NOT EXISTS "webhook_subscriptions_org_active_idx"
  ON "webhook_subscriptions" ("organization_id", "is_active");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "webhook_deliveries_org_idempotency_uniq"
      ON "webhook_deliveries" ("organization_id", "idempotency_key");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index webhook_deliveries_org_idempotency_uniq on webhook_deliveries not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "webhook_deliveries_org_subscription_idx"
  ON "webhook_deliveries" ("organization_id", "subscription_id");

CREATE INDEX IF NOT EXISTS "webhook_deliveries_org_status_idx"
  ON "webhook_deliveries" ("organization_id", "status");

CREATE INDEX IF NOT EXISTS "connector_configs_org_type_idx"
  ON "connector_configs" ("organization_id", "connector_type");

CREATE INDEX IF NOT EXISTS "connector_sync_logs_org_type_idx"
  ON "connector_sync_logs" ("organization_id", "connector_type");

CREATE INDEX IF NOT EXISTS "connector_sync_logs_org_status_idx"
  ON "connector_sync_logs" ("organization_id", "status");

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "calendar_events_org_source_uniq"
      ON "calendar_events" ("organization_id", "source_type", "source_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index calendar_events_org_source_uniq on calendar_events not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "calendar_events_org_starts_idx"
  ON "calendar_events" ("organization_id", "starts_at");

CREATE INDEX IF NOT EXISTS "portal_clients_org_email_idx"
  ON "portal_clients" ("organization_id", "email");

CREATE INDEX IF NOT EXISTS "portal_invites_token_hash_idx"
  ON "portal_invites" ("token_hash");

CREATE INDEX IF NOT EXISTS "portal_invites_org_client_idx"
  ON "portal_invites" ("organization_id", "portal_client_id");

CREATE INDEX IF NOT EXISTS "portal_grants_org_client_idx"
  ON "portal_grants" ("organization_id", "portal_client_id");

CREATE INDEX IF NOT EXISTS "portal_sessions_token_hash_idx"
  ON "portal_sessions" ("token_hash");

CREATE INDEX IF NOT EXISTS "portal_sessions_org_client_idx"
  ON "portal_sessions" ("organization_id", "portal_client_id");

CREATE INDEX IF NOT EXISTS "portal_approval_items_org_client_idx"
  ON "portal_approval_items" ("organization_id", "portal_client_id");

CREATE INDEX IF NOT EXISTS "portal_feedback_org_client_idx"
  ON "portal_feedback" ("organization_id", "portal_client_id");

CREATE INDEX IF NOT EXISTS "portal_settings_org_idx"
  ON "portal_settings" ("organization_id");

CREATE INDEX IF NOT EXISTS "support_tickets_org_status_idx"
  ON "support_tickets" ("organization_id", "status");

CREATE INDEX IF NOT EXISTS "support_tickets_org_creator_idx"
  ON "support_tickets" ("organization_id", "created_by_user_id");

CREATE INDEX IF NOT EXISTS "support_ticket_messages_org_ticket_idx"
  ON "support_ticket_messages" ("organization_id", "ticket_id");

-- ===========================================================================
-- Phase 5: row level security (FORCE + tenant_isolation, every table)
-- ===========================================================================

-- ai_cost_entries
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_cost_entries" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_cost_entries" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_cost_entries"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_cost_entries"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_budgets
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_budgets" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_budgets" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_budgets"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_budgets"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_budget_alerts
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_budget_alerts" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_budget_alerts" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_budget_alerts"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_budget_alerts"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- ai_model_routing_policies
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "ai_model_routing_policies" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "ai_model_routing_policies" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "ai_model_routing_policies"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "ai_model_routing_policies"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- pii_redaction_policies
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "pii_redaction_policies" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "pii_redaction_policies" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "pii_redaction_policies"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "pii_redaction_policies"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- attribution_report_definitions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "attribution_report_definitions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "attribution_report_definitions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "attribution_report_definitions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "attribution_report_definitions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- attribution_report_snapshots
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "attribution_report_snapshots" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "attribution_report_snapshots" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "attribution_report_snapshots"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "attribution_report_snapshots"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- api_keys
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "api_keys" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "api_keys" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "api_keys"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "api_keys"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- oauth_clients
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "oauth_clients" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "oauth_clients" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "oauth_clients"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "oauth_clients"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- webhook_subscriptions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "webhook_subscriptions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "webhook_subscriptions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "webhook_subscriptions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "webhook_subscriptions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- webhook_deliveries
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "webhook_deliveries" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "webhook_deliveries" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "webhook_deliveries"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "webhook_deliveries"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- connector_configs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "connector_configs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "connector_configs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "connector_configs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "connector_configs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- connector_sync_logs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "connector_sync_logs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "connector_sync_logs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "connector_sync_logs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "connector_sync_logs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- calendar_events
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "calendar_events" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "calendar_events" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "calendar_events"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "calendar_events"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_clients
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_clients" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_clients" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_clients"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_clients"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_invites
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_invites" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_invites" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_invites"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_invites"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_grants
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_grants" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_grants" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_grants"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_grants"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_sessions
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_sessions" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_sessions" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_sessions"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_sessions"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_approval_items
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_approval_items" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_approval_items" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_approval_items"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_approval_items"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_feedback
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_feedback" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_feedback" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_feedback"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_feedback"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- portal_settings
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "portal_settings" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "portal_settings" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "portal_settings"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "portal_settings"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- support_tickets
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "support_tickets" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "support_tickets" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "support_tickets"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "support_tickets"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- support_ticket_messages
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "support_ticket_messages" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "support_ticket_messages" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "support_ticket_messages"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "support_ticket_messages"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;
