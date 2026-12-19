-- Migration 0015: Sprint 7 security + compliance (MCA-057 SSO/SAML +
-- OIDC configuration, MFA TOTP enrolments/recovery codes/step-up
-- grants, per-org security policy, trusted devices; MCA-058 SOC 2
-- readiness control attestations, access reviews, audit export jobs,
-- vulnerability reports, subprocessor register).
-- 12 tables. Additive only and idempotent; re-running the whole
-- file is safe. Apply via the server-side migration runner
-- (Settings -> Database Migrations, director-only, confirm
-- "APPLY 0015") on staging first; do not paste into the Neon SQL
-- editor (pastes truncated mid-file in Sprint 5).
--
-- HARDENED FROM THE START, same phased shape as 0012-0014, so it
-- completes against ANY pre-existing partial/legacy version of its
-- 12 tables (none of these names existed before Sprint 7, but a
-- stopped/truncated first run must still resume cleanly):
--
-- Phase 1 (per table, dependency order): create the table if absent
--   (full fresh-install shape, no inline foreign keys), then ONE
--   ALTER TABLE adding EVERY column with ADD COLUMN IF NOT EXISTS
--   (type + default, never NOT NULL, never an inline foreign key).
--   NOT NULL columns WITHOUT a default (organization_id, user_id,
--   secret_encrypted, code_hash, ...) are added NULLABLE on a
--   partial table: no sentinel values are fabricated. Legacy rows
--   with NULL organization_id stay invisible to org RLS contexts.
-- Phase 2 (per table, DO block): backfill NULLs from the default
--   and SET NOT NULL for defaulted NOT NULL columns, and add the
--   primary key on "id" if the table has none. Each step is
--   exception-guarded: a failure raises an MCA_MIGRATION_WARNING
--   notice (surfaced by the runner) instead of aborting.
-- Phase 3 (per table, DO block): foreign keys as named constraints
--   (<table>_<column>_fk), skipped if any FK already covers the
--   column. Orphan legacy rows / missing referenced tables / type
--   mismatches raise MCA_MIGRATION_WARNING naming the FK and leave
--   that one FK unadded — clean the data and re-run to add it.
--   Referenced tables (organizations, users, mfa_enrolments,
--   access_reviews) all have serial integer primary keys and every
--   referencing column here is integer, so no UUID hazard exists in
--   this migration; a type mismatch can only come from a
--   hand-altered legacy table and warn-skips as above.
-- Phase 4: indexes. Plain indexes run directly. UNIQUE indexes are
--   exception-guarded DO blocks: legacy duplicates raise
--   MCA_MIGRATION_WARNING naming the index instead of aborting.
--   The unique indexes are exactly the ON CONFLICT targets the
--   repository uses: security_policies (organization_id),
--   mfa_enrolments (organization_id, user_id, method),
--   trusted_devices (organization_id, user_id, device_hash),
--   subprocessors (organization_id, name),
--   compliance_control_attestations (organization_id, control_id).
-- Phase 5 (per table, DO block): ENABLE + FORCE row level security
--   and the tenant_isolation policy keyed on
--   app.current_organization_id ('service' bypass for service
--   bookkeeping only; unset = fail closed), matching 0008-0014.
--   App-level organisation filtering remains primary.
--
-- Design notes:
-- - Secrets are never stored plain: mfa_enrolments.secret_encrypted
--   and sso_configurations.client_secret_encrypted are AES-256-GCM
--   ciphertext under MCA_ENCRYPTION_MASTER_KEY (creation fails
--   closed without it; a TOTP secret must be recoverable to
--   recompute codes, so hashing is not an option).
--   mfa_recovery_codes.code_hash, trusted_devices.device_hash and
--   step-up ip/user-agent hashes are SHA-256 hashes.
--   sso_configurations.idp_certificate is a PUBLIC certificate.
-- - security_policies.grandfathered_exempt defaults TRUE and no
--   policy row means MFA/SSO off: the legacy org/users are never
--   locked out by applying this migration. Enforcement requires a
--   director to clear the exemption, set required, and pass grace.
-- - Pre-migration the API reads degrade with storeAvailable=false
--   and security mutations fail closed (coded 503s); nothing here
--   is required for core CRM. Timestamps are plain "timestamp"
--   like every 0012-0014 table.


-- ===========================================================================
-- Phase 1: create tables + add every column (legacy-table proof)
-- ===========================================================================


-- sso_configurations
CREATE TABLE IF NOT EXISTS "sso_configurations" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "protocol" text NOT NULL,
  "name" text NOT NULL,
  "issuer" text,
  "entity_id" text,
  "metadata_url" text,
  "sso_url" text,
  "jwks_url" text,
  "authorization_endpoint" text,
  "token_endpoint" text,
  "client_id" text,
  "client_secret_encrypted" text,
  "audience" text,
  "idp_certificate" text,
  "attribute_mapping" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "captured_domains" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "enforcement" text NOT NULL DEFAULT 'optional',
  "is_active" boolean NOT NULL DEFAULT true,
  "verified_at" timestamp,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "sso_configurations"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "protocol" text,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "issuer" text,
  ADD COLUMN IF NOT EXISTS "entity_id" text,
  ADD COLUMN IF NOT EXISTS "metadata_url" text,
  ADD COLUMN IF NOT EXISTS "sso_url" text,
  ADD COLUMN IF NOT EXISTS "jwks_url" text,
  ADD COLUMN IF NOT EXISTS "authorization_endpoint" text,
  ADD COLUMN IF NOT EXISTS "token_endpoint" text,
  ADD COLUMN IF NOT EXISTS "client_id" text,
  ADD COLUMN IF NOT EXISTS "client_secret_encrypted" text,
  ADD COLUMN IF NOT EXISTS "audience" text,
  ADD COLUMN IF NOT EXISTS "idp_certificate" text,
  ADD COLUMN IF NOT EXISTS "attribute_mapping" jsonb DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS "captured_domains" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "enforcement" text DEFAULT 'optional',
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- security_policies
CREATE TABLE IF NOT EXISTS "security_policies" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "mfa_policy" text NOT NULL DEFAULT 'off',
  "mfa_required_roles" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "mfa_grace_days" integer NOT NULL DEFAULT 14,
  "mfa_enforced_from" timestamp,
  "sso_enforcement" text NOT NULL DEFAULT 'off',
  "session_max_age_minutes" integer,
  "session_idle_minutes" integer,
  "ip_allowlist" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "device_policy" text NOT NULL DEFAULT 'off',
  "audit_retention_days" integer,
  "grandfathered_exempt" boolean NOT NULL DEFAULT true,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "security_policies"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "mfa_policy" text DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "mfa_required_roles" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "mfa_grace_days" integer DEFAULT 14,
  ADD COLUMN IF NOT EXISTS "mfa_enforced_from" timestamp,
  ADD COLUMN IF NOT EXISTS "sso_enforcement" text DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "session_max_age_minutes" integer,
  ADD COLUMN IF NOT EXISTS "session_idle_minutes" integer,
  ADD COLUMN IF NOT EXISTS "ip_allowlist" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "device_policy" text DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "audit_retention_days" integer,
  ADD COLUMN IF NOT EXISTS "grandfathered_exempt" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- mfa_enrolments
CREATE TABLE IF NOT EXISTS "mfa_enrolments" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "user_id" integer NOT NULL,
  "method" text NOT NULL DEFAULT 'totp',
  "label" text,
  "secret_encrypted" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "verified_at" timestamp,
  "last_used_at" timestamp,
  "last_used_counter" integer,
  "failed_attempts" integer NOT NULL DEFAULT 0,
  "locked_until" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "mfa_enrolments"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "method" text DEFAULT 'totp',
  ADD COLUMN IF NOT EXISTS "label" text,
  ADD COLUMN IF NOT EXISTS "secret_encrypted" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_used_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_used_counter" integer,
  ADD COLUMN IF NOT EXISTS "failed_attempts" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "locked_until" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- mfa_recovery_codes
CREATE TABLE IF NOT EXISTS "mfa_recovery_codes" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "user_id" integer NOT NULL,
  "enrolment_id" integer,
  "code_hash" text NOT NULL,
  "used_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "mfa_recovery_codes"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "enrolment_id" integer,
  ADD COLUMN IF NOT EXISTS "code_hash" text,
  ADD COLUMN IF NOT EXISTS "used_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- security_step_up_grants
CREATE TABLE IF NOT EXISTS "security_step_up_grants" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "user_id" integer NOT NULL,
  "method" text NOT NULL,
  "verified_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  "ip_hash" text,
  "user_agent_hash" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "security_step_up_grants"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "method" text,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamp,
  ADD COLUMN IF NOT EXISTS "ip_hash" text,
  ADD COLUMN IF NOT EXISTS "user_agent_hash" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- trusted_devices
CREATE TABLE IF NOT EXISTS "trusted_devices" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "user_id" integer NOT NULL,
  "device_hash" text NOT NULL,
  "label" text,
  "first_seen_at" timestamp,
  "last_seen_at" timestamp,
  "revoked_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "trusted_devices"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "device_hash" text,
  ADD COLUMN IF NOT EXISTS "label" text,
  ADD COLUMN IF NOT EXISTS "first_seen_at" timestamp,
  ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp,
  ADD COLUMN IF NOT EXISTS "revoked_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- access_reviews
CREATE TABLE IF NOT EXISTS "access_reviews" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "title" text NOT NULL,
  "period_label" text,
  "status" text NOT NULL DEFAULT 'open',
  "due_at" timestamp,
  "created_by_user_id" integer,
  "signed_off_by_user_id" integer,
  "signed_off_at" timestamp,
  "summary" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "access_reviews"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "title" text,
  ADD COLUMN IF NOT EXISTS "period_label" text,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "due_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "signed_off_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "signed_off_at" timestamp,
  ADD COLUMN IF NOT EXISTS "summary" jsonb,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- access_review_items
CREATE TABLE IF NOT EXISTS "access_review_items" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "review_id" integer NOT NULL,
  "user_id" integer,
  "user_email" text NOT NULL,
  "role" text NOT NULL,
  "user_status" text NOT NULL,
  "last_login_at" timestamp,
  "stale" boolean NOT NULL DEFAULT false,
  "stale_reason" text,
  "decision" text NOT NULL DEFAULT 'pending',
  "decided_by_user_id" integer,
  "decided_at" timestamp,
  "note" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "access_review_items"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "review_id" integer,
  ADD COLUMN IF NOT EXISTS "user_id" integer,
  ADD COLUMN IF NOT EXISTS "user_email" text,
  ADD COLUMN IF NOT EXISTS "role" text,
  ADD COLUMN IF NOT EXISTS "user_status" text,
  ADD COLUMN IF NOT EXISTS "last_login_at" timestamp,
  ADD COLUMN IF NOT EXISTS "stale" boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS "stale_reason" text,
  ADD COLUMN IF NOT EXISTS "decision" text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "decided_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "decided_at" timestamp,
  ADD COLUMN IF NOT EXISTS "note" text,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- audit_export_jobs
CREATE TABLE IF NOT EXISTS "audit_export_jobs" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "requested_by_user_id" integer,
  "format" text NOT NULL DEFAULT 'csv',
  "redacted" boolean NOT NULL DEFAULT true,
  "filters" jsonb,
  "row_count" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'completed',
  "completed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "audit_export_jobs"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "requested_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "format" text DEFAULT 'csv',
  ADD COLUMN IF NOT EXISTS "redacted" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "filters" jsonb,
  ADD COLUMN IF NOT EXISTS "row_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- vulnerability_reports
CREATE TABLE IF NOT EXISTS "vulnerability_reports" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "source" text NOT NULL DEFAULT 'npm_audit',
  "scanned_at" timestamp,
  "total_count" integer NOT NULL DEFAULT 0,
  "critical_count" integer NOT NULL DEFAULT 0,
  "high_count" integer NOT NULL DEFAULT 0,
  "moderate_count" integer NOT NULL DEFAULT 0,
  "low_count" integer NOT NULL DEFAULT 0,
  "info_count" integer NOT NULL DEFAULT 0,
  "summary" jsonb,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "vulnerability_reports"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'npm_audit',
  ADD COLUMN IF NOT EXISTS "scanned_at" timestamp,
  ADD COLUMN IF NOT EXISTS "total_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "critical_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "high_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "moderate_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "low_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "info_count" integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "summary" jsonb,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- subprocessors
CREATE TABLE IF NOT EXISTS "subprocessors" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "name" text NOT NULL,
  "purpose" text,
  "data_categories" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "location" text,
  "dpa_status" text NOT NULL DEFAULT 'unknown',
  "dpa_url" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "created_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "subprocessors"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "name" text,
  ADD COLUMN IF NOT EXISTS "purpose" text,
  ADD COLUMN IF NOT EXISTS "data_categories" jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "location" text,
  ADD COLUMN IF NOT EXISTS "dpa_status" text DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS "dpa_url" text,
  ADD COLUMN IF NOT EXISTS "is_active" boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- compliance_control_attestations
CREATE TABLE IF NOT EXISTS "compliance_control_attestations" (
  "id" serial PRIMARY KEY,
  "organization_id" integer NOT NULL,
  "control_id" text NOT NULL,
  "status" text NOT NULL,
  "evidence_note" text,
  "owner_user_id" integer,
  "reviewed_at" timestamp,
  "updated_by_user_id" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);
ALTER TABLE "compliance_control_attestations"
  ADD COLUMN IF NOT EXISTS "id" serial,
  ADD COLUMN IF NOT EXISTS "organization_id" integer,
  ADD COLUMN IF NOT EXISTS "control_id" text,
  ADD COLUMN IF NOT EXISTS "status" text,
  ADD COLUMN IF NOT EXISTS "evidence_note" text,
  ADD COLUMN IF NOT EXISTS "owner_user_id" integer,
  ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp,
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" integer,
  ADD COLUMN IF NOT EXISTS "created_at" timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now();

-- ===========================================================================
-- Phase 2: backfill + SET NOT NULL (defaulted columns) + primary keys
-- ===========================================================================


-- sso_configurations
DO $mca$
BEGIN
  BEGIN
    UPDATE "sso_configurations" SET "attribute_mapping" = '{}'::jsonb WHERE "attribute_mapping" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "attribute_mapping" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.attribute_mapping backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sso_configurations" SET "captured_domains" = '[]'::jsonb WHERE "captured_domains" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "captured_domains" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.captured_domains backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sso_configurations" SET "enforcement" = 'optional' WHERE "enforcement" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "enforcement" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.enforcement backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sso_configurations" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sso_configurations" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "sso_configurations" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "sso_configurations" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'sso_configurations'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "sso_configurations" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: sso_configurations primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- security_policies
DO $mca$
BEGIN
  BEGIN
    UPDATE "security_policies" SET "mfa_policy" = 'off' WHERE "mfa_policy" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "mfa_policy" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.mfa_policy backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "mfa_required_roles" = '[]'::jsonb WHERE "mfa_required_roles" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "mfa_required_roles" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.mfa_required_roles backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "mfa_grace_days" = 14 WHERE "mfa_grace_days" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "mfa_grace_days" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.mfa_grace_days backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "sso_enforcement" = 'off' WHERE "sso_enforcement" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "sso_enforcement" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.sso_enforcement backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "ip_allowlist" = '[]'::jsonb WHERE "ip_allowlist" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "ip_allowlist" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.ip_allowlist backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "device_policy" = 'off' WHERE "device_policy" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "device_policy" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.device_policy backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "grandfathered_exempt" = true WHERE "grandfathered_exempt" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "grandfathered_exempt" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.grandfathered_exempt backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_policies" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "security_policies" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'security_policies'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "security_policies" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: security_policies primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- mfa_enrolments
DO $mca$
BEGIN
  BEGIN
    UPDATE "mfa_enrolments" SET "method" = 'totp' WHERE "method" IS NULL;
    ALTER TABLE "mfa_enrolments" ALTER COLUMN "method" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments.method backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "mfa_enrolments" SET "status" = 'pending' WHERE "status" IS NULL;
    ALTER TABLE "mfa_enrolments" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "mfa_enrolments" SET "failed_attempts" = 0 WHERE "failed_attempts" IS NULL;
    ALTER TABLE "mfa_enrolments" ALTER COLUMN "failed_attempts" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments.failed_attempts backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "mfa_enrolments" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "mfa_enrolments" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "mfa_enrolments" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "mfa_enrolments" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mfa_enrolments'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "mfa_enrolments" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_enrolments primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- mfa_recovery_codes
DO $mca$
BEGIN
  BEGIN
    UPDATE "mfa_recovery_codes" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "mfa_recovery_codes" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_recovery_codes.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "mfa_recovery_codes" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "mfa_recovery_codes" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_recovery_codes.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mfa_recovery_codes'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "mfa_recovery_codes" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: mfa_recovery_codes primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- security_step_up_grants
DO $mca$
BEGIN
  BEGIN
    UPDATE "security_step_up_grants" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "security_step_up_grants" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_step_up_grants.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "security_step_up_grants" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "security_step_up_grants" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: security_step_up_grants.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'security_step_up_grants'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "security_step_up_grants" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: security_step_up_grants primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- trusted_devices
DO $mca$
BEGIN
  BEGIN
    UPDATE "trusted_devices" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "trusted_devices" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: trusted_devices.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "trusted_devices" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "trusted_devices" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: trusted_devices.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'trusted_devices'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "trusted_devices" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: trusted_devices primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- access_reviews
DO $mca$
BEGIN
  BEGIN
    UPDATE "access_reviews" SET "status" = 'open' WHERE "status" IS NULL;
    ALTER TABLE "access_reviews" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_reviews.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "access_reviews" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "access_reviews" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_reviews.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "access_reviews" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "access_reviews" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_reviews.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'access_reviews'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "access_reviews" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: access_reviews primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- access_review_items
DO $mca$
BEGIN
  BEGIN
    UPDATE "access_review_items" SET "stale" = false WHERE "stale" IS NULL;
    ALTER TABLE "access_review_items" ALTER COLUMN "stale" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_review_items.stale backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "access_review_items" SET "decision" = 'pending' WHERE "decision" IS NULL;
    ALTER TABLE "access_review_items" ALTER COLUMN "decision" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_review_items.decision backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "access_review_items" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "access_review_items" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_review_items.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "access_review_items" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "access_review_items" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: access_review_items.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'access_review_items'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "access_review_items" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: access_review_items primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- audit_export_jobs
DO $mca$
BEGIN
  BEGIN
    UPDATE "audit_export_jobs" SET "format" = 'csv' WHERE "format" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "format" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.format backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "audit_export_jobs" SET "redacted" = true WHERE "redacted" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "redacted" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.redacted backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "audit_export_jobs" SET "row_count" = 0 WHERE "row_count" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "row_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.row_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "audit_export_jobs" SET "status" = 'completed' WHERE "status" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "audit_export_jobs" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "audit_export_jobs" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "audit_export_jobs" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'audit_export_jobs'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "audit_export_jobs" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: audit_export_jobs primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- vulnerability_reports
DO $mca$
BEGIN
  BEGIN
    UPDATE "vulnerability_reports" SET "source" = 'npm_audit' WHERE "source" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "source" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.source backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "total_count" = 0 WHERE "total_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "total_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.total_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "critical_count" = 0 WHERE "critical_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "critical_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.critical_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "high_count" = 0 WHERE "high_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "high_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.high_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "moderate_count" = 0 WHERE "moderate_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "moderate_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.moderate_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "low_count" = 0 WHERE "low_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "low_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.low_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "info_count" = 0 WHERE "info_count" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "info_count" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.info_count backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "vulnerability_reports" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "vulnerability_reports" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'vulnerability_reports'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "vulnerability_reports" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: vulnerability_reports primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- subprocessors
DO $mca$
BEGIN
  BEGIN
    UPDATE "subprocessors" SET "data_categories" = '[]'::jsonb WHERE "data_categories" IS NULL;
    ALTER TABLE "subprocessors" ALTER COLUMN "data_categories" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors.data_categories backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "subprocessors" SET "dpa_status" = 'unknown' WHERE "dpa_status" IS NULL;
    ALTER TABLE "subprocessors" ALTER COLUMN "dpa_status" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors.dpa_status backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "subprocessors" SET "is_active" = true WHERE "is_active" IS NULL;
    ALTER TABLE "subprocessors" ALTER COLUMN "is_active" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors.is_active backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "subprocessors" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "subprocessors" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "subprocessors" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "subprocessors" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'subprocessors'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "subprocessors" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: subprocessors primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- compliance_control_attestations
DO $mca$
BEGIN
  BEGIN
    UPDATE "compliance_control_attestations" SET "created_at" = now() WHERE "created_at" IS NULL;
    ALTER TABLE "compliance_control_attestations" ALTER COLUMN "created_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: compliance_control_attestations.created_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  BEGIN
    UPDATE "compliance_control_attestations" SET "updated_at" = now() WHERE "updated_at" IS NULL;
    ALTER TABLE "compliance_control_attestations" ALTER COLUMN "updated_at" SET NOT NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: compliance_control_attestations.updated_at backfill/SET NOT NULL skipped: %', SQLERRM;
  END;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'compliance_control_attestations'::regclass AND contype = 'p') THEN
    BEGIN
      ALTER TABLE "compliance_control_attestations" ADD PRIMARY KEY ("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: compliance_control_attestations primary key not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- ===========================================================================
-- Phase 3: foreign keys (guarded; orphans warn, never abort)
-- ===========================================================================


-- sso_configurations
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sso_configurations'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "sso_configurations" ADD CONSTRAINT "sso_configurations_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sso_configurations.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'sso_configurations'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "sso_configurations" ADD CONSTRAINT "sso_configurations_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key sso_configurations.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- security_policies
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'security_policies'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "security_policies" ADD CONSTRAINT "security_policies_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key security_policies.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'security_policies'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "security_policies" ADD CONSTRAINT "security_policies_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key security_policies.updated_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- mfa_enrolments
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'mfa_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "mfa_enrolments" ADD CONSTRAINT "mfa_enrolments_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key mfa_enrolments.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'mfa_enrolments'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "mfa_enrolments" ADD CONSTRAINT "mfa_enrolments_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key mfa_enrolments.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- mfa_recovery_codes
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'mfa_recovery_codes'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key mfa_recovery_codes.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'mfa_recovery_codes'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key mfa_recovery_codes.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'mfa_recovery_codes'::regclass AND con.contype = 'f' AND att.attname = 'enrolment_id'
  ) THEN
    BEGIN
      ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_enrolment_id_fk"
        FOREIGN KEY ("enrolment_id") REFERENCES "mfa_enrolments"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key mfa_recovery_codes.enrolment_id -> mfa_enrolments.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- security_step_up_grants
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'security_step_up_grants'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "security_step_up_grants" ADD CONSTRAINT "security_step_up_grants_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key security_step_up_grants.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'security_step_up_grants'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "security_step_up_grants" ADD CONSTRAINT "security_step_up_grants_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key security_step_up_grants.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- trusted_devices
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'trusted_devices'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "trusted_devices" ADD CONSTRAINT "trusted_devices_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key trusted_devices.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'trusted_devices'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "trusted_devices" ADD CONSTRAINT "trusted_devices_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key trusted_devices.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- access_reviews
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_reviews'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_reviews" ADD CONSTRAINT "access_reviews_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_reviews.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_reviews'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_reviews" ADD CONSTRAINT "access_reviews_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_reviews.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_reviews'::regclass AND con.contype = 'f' AND att.attname = 'signed_off_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_reviews" ADD CONSTRAINT "access_reviews_signed_off_by_user_id_fk"
        FOREIGN KEY ("signed_off_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_reviews.signed_off_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- access_review_items
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_review_items'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_review_items" ADD CONSTRAINT "access_review_items_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_review_items.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_review_items'::regclass AND con.contype = 'f' AND att.attname = 'review_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_review_items" ADD CONSTRAINT "access_review_items_review_id_fk"
        FOREIGN KEY ("review_id") REFERENCES "access_reviews"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_review_items.review_id -> access_reviews.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_review_items'::regclass AND con.contype = 'f' AND att.attname = 'user_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_review_items" ADD CONSTRAINT "access_review_items_user_id_fk"
        FOREIGN KEY ("user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_review_items.user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'access_review_items'::regclass AND con.contype = 'f' AND att.attname = 'decided_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "access_review_items" ADD CONSTRAINT "access_review_items_decided_by_user_id_fk"
        FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key access_review_items.decided_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- audit_export_jobs
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'audit_export_jobs'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "audit_export_jobs" ADD CONSTRAINT "audit_export_jobs_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key audit_export_jobs.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'audit_export_jobs'::regclass AND con.contype = 'f' AND att.attname = 'requested_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "audit_export_jobs" ADD CONSTRAINT "audit_export_jobs_requested_by_user_id_fk"
        FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key audit_export_jobs.requested_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- vulnerability_reports
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'vulnerability_reports'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "vulnerability_reports" ADD CONSTRAINT "vulnerability_reports_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key vulnerability_reports.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'vulnerability_reports'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "vulnerability_reports" ADD CONSTRAINT "vulnerability_reports_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key vulnerability_reports.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- subprocessors
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'subprocessors'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "subprocessors" ADD CONSTRAINT "subprocessors_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key subprocessors.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'subprocessors'::regclass AND con.contype = 'f' AND att.attname = 'created_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "subprocessors" ADD CONSTRAINT "subprocessors_created_by_user_id_fk"
        FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key subprocessors.created_by_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
END
$mca$;

-- compliance_control_attestations
DO $mca$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'compliance_control_attestations'::regclass AND con.contype = 'f' AND att.attname = 'organization_id'
  ) THEN
    BEGIN
      ALTER TABLE "compliance_control_attestations" ADD CONSTRAINT "compliance_control_attestations_organization_id_fk"
        FOREIGN KEY ("organization_id") REFERENCES "organizations"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key compliance_control_attestations.organization_id -> organizations.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'compliance_control_attestations'::regclass AND con.contype = 'f' AND att.attname = 'owner_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "compliance_control_attestations" ADD CONSTRAINT "compliance_control_attestations_owner_user_id_fk"
        FOREIGN KEY ("owner_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key compliance_control_attestations.owner_user_id -> users.id not added: %', SQLERRM;
    END;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.conrelid = 'compliance_control_attestations'::regclass AND con.contype = 'f' AND att.attname = 'updated_by_user_id'
  ) THEN
    BEGIN
      ALTER TABLE "compliance_control_attestations" ADD CONSTRAINT "compliance_control_attestations_updated_by_user_id_fk"
        FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id");
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'MCA_MIGRATION_WARNING: foreign key compliance_control_attestations.updated_by_user_id -> users.id not added: %', SQLERRM;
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
    CREATE UNIQUE INDEX IF NOT EXISTS "security_policies_org_uniq"
      ON "security_policies" ("organization_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index security_policies_org_uniq on security_policies not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "mfa_enrolments_org_user_method_uniq"
      ON "mfa_enrolments" ("organization_id", "user_id", "method");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index mfa_enrolments_org_user_method_uniq on mfa_enrolments not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "trusted_devices_org_user_device_uniq"
      ON "trusted_devices" ("organization_id", "user_id", "device_hash");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index trusted_devices_org_user_device_uniq on trusted_devices not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "subprocessors_org_name_uniq"
      ON "subprocessors" ("organization_id", "name");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index subprocessors_org_name_uniq on subprocessors not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

DO $mca$
BEGIN
  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "compliance_control_attestations_org_control_uniq"
      ON "compliance_control_attestations" ("organization_id", "control_id");
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index compliance_control_attestations_org_control_uniq on compliance_control_attestations not created (legacy duplicate rows?): %', SQLERRM;
  END;
END
$mca$;

CREATE INDEX IF NOT EXISTS "sso_configurations_org_active_idx"
  ON "sso_configurations" ("organization_id", "is_active");

CREATE INDEX IF NOT EXISTS "mfa_enrolments_org_user_idx"
  ON "mfa_enrolments" ("organization_id", "user_id");

CREATE INDEX IF NOT EXISTS "mfa_recovery_codes_org_user_idx"
  ON "mfa_recovery_codes" ("organization_id", "user_id");

CREATE INDEX IF NOT EXISTS "security_step_up_grants_org_user_expires_idx"
  ON "security_step_up_grants" ("organization_id", "user_id", "expires_at");

CREATE INDEX IF NOT EXISTS "trusted_devices_org_user_idx"
  ON "trusted_devices" ("organization_id", "user_id");

CREATE INDEX IF NOT EXISTS "access_reviews_org_status_idx"
  ON "access_reviews" ("organization_id", "status");

CREATE INDEX IF NOT EXISTS "access_review_items_org_review_idx"
  ON "access_review_items" ("organization_id", "review_id");

CREATE INDEX IF NOT EXISTS "audit_export_jobs_org_created_idx"
  ON "audit_export_jobs" ("organization_id", "created_at");

CREATE INDEX IF NOT EXISTS "vulnerability_reports_org_scanned_idx"
  ON "vulnerability_reports" ("organization_id", "scanned_at");

CREATE INDEX IF NOT EXISTS "subprocessors_org_active_idx"
  ON "subprocessors" ("organization_id", "is_active");

CREATE INDEX IF NOT EXISTS "compliance_control_attestations_org_idx"
  ON "compliance_control_attestations" ("organization_id");

-- ===========================================================================
-- Phase 5: row level security (FORCE + tenant_isolation, every table)
-- ===========================================================================


-- sso_configurations
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "sso_configurations" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "sso_configurations" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "sso_configurations"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "sso_configurations"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- security_policies
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "security_policies" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "security_policies" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "security_policies"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "security_policies"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- mfa_enrolments
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "mfa_enrolments" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "mfa_enrolments" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "mfa_enrolments"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "mfa_enrolments"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- mfa_recovery_codes
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "mfa_recovery_codes" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "mfa_recovery_codes" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "mfa_recovery_codes"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "mfa_recovery_codes"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- security_step_up_grants
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "security_step_up_grants" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "security_step_up_grants" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "security_step_up_grants"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "security_step_up_grants"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- trusted_devices
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "trusted_devices" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "trusted_devices" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "trusted_devices"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "trusted_devices"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- access_reviews
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "access_reviews" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "access_reviews" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "access_reviews"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "access_reviews"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- access_review_items
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "access_review_items" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "access_review_items" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "access_review_items"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "access_review_items"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- audit_export_jobs
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "audit_export_jobs" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "audit_export_jobs" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "audit_export_jobs"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "audit_export_jobs"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- vulnerability_reports
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "vulnerability_reports" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "vulnerability_reports" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "vulnerability_reports"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "vulnerability_reports"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- subprocessors
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "subprocessors" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "subprocessors" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "subprocessors"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "subprocessors"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;

-- compliance_control_attestations
DO $mca$
BEGIN
  EXECUTE 'ALTER TABLE "compliance_control_attestations" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "compliance_control_attestations" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "tenant_isolation" ON "compliance_control_attestations"';
  EXECUTE 'CREATE POLICY "tenant_isolation" ON "compliance_control_attestations"
    USING (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))
    WITH CHECK (current_setting(''app.current_organization_id'', true) = ''service''
        OR "organization_id"::text = current_setting(''app.current_organization_id'', true))';
END
$mca$;
