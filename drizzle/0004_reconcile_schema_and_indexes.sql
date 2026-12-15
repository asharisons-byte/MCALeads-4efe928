-- Forward-only idempotent reconciliation migration aligned with src/db/schema.ts
-- Safely adds missing columns, tables, and indexes without dropping or overwriting data.

-- 1. Reconcile users defaults & invite columns
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "invite_token" text,
  ADD COLUMN IF NOT EXISTS "invite_expires_at" timestamp;

ALTER TABLE "users" ALTER COLUMN "role" SET DEFAULT 'User';
ALTER TABLE "users" ALTER COLUMN "status" SET DEFAULT 'suspended';

CREATE UNIQUE INDEX IF NOT EXISTS "users_invite_token_unique_idx"
  ON "users" ("invite_token")
  WHERE "invite_token" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_users_invite_token"
  ON "users" ("invite_token");

-- 2. Reconcile leads columns & dedup/normalization indexes
ALTER TABLE "leads"
  ADD COLUMN IF NOT EXISTS "yelp_url" text,
  ADD COLUMN IF NOT EXISTS "ownership_type" text NOT NULL DEFAULT 'SOPHIA',
  ADD COLUMN IF NOT EXISTS "normalized_phone" text,
  ADD COLUMN IF NOT EXISTS "normalized_domain" text,
  ADD COLUMN IF NOT EXISTS "normalized_name_city" text,
  ADD COLUMN IF NOT EXISTS "first_connection_attempt" timestamp;

CREATE INDEX IF NOT EXISTS "leads_normalized_name_city_idx"
  ON "leads" ("normalized_name_city")
  WHERE "deleted_at" IS NULL AND "normalized_name_city" IS NOT NULL AND "normalized_name_city" <> '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'leads_unique_active_phone_idx'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM "leads"
      WHERE "deleted_at" IS NULL AND "normalized_phone" IS NOT NULL AND "normalized_phone" <> ''
      GROUP BY "normalized_phone" HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX "leads_unique_active_phone_idx"
        ON "leads" ("normalized_phone")
        WHERE "deleted_at" IS NULL AND "normalized_phone" IS NOT NULL AND "normalized_phone" <> '';
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'leads_unique_active_domain_idx'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM "leads"
      WHERE "deleted_at" IS NULL AND "normalized_domain" IS NOT NULL AND "normalized_domain" <> ''
      GROUP BY "normalized_domain" HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX "leads_unique_active_domain_idx"
        ON "leads" ("normalized_domain")
        WHERE "deleted_at" IS NULL AND "normalized_domain" IS NOT NULL AND "normalized_domain" <> '';
    END IF;
  END IF;
END $$;

-- 3. Reconcile sms_messages schema, non-destructive idempotency index & query indexes
ALTER TABLE "sms_messages" ADD COLUMN IF NOT EXISTS "media_urls" jsonb;
ALTER TABLE "sms_messages" ALTER COLUMN "lead_id" DROP NOT NULL;

-- Preserve all historical rows while clearing duplicate external_message_id references on older copies
WITH ranked_sms AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY external_message_id ORDER BY id ASC) AS rn
  FROM "sms_messages"
  WHERE "external_message_id" IS NOT NULL
)
UPDATE "sms_messages"
SET "external_message_id" = NULL
FROM ranked_sms
WHERE "sms_messages"."id" = ranked_sms."id" AND ranked_sms."rn" > 1;

CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_external_msg_id_uniq"
  ON "sms_messages" ("external_message_id")
  WHERE "external_message_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "sms_messages_lead_id_idx"
  ON "sms_messages" ("lead_id");

CREATE INDEX IF NOT EXISTS "sms_messages_lead_dir_created_idx"
  ON "sms_messages" ("lead_id", "direction", "created_at");

CREATE INDEX IF NOT EXISTS "sms_messages_phone_dir_created_idx"
  ON "sms_messages" ("phone", "direction", "created_at");

-- 4. Reconcile sms_read_states
CREATE TABLE IF NOT EXISTS "sms_read_states" (
  "id" serial PRIMARY KEY NOT NULL,
  "sms_message_id" integer NOT NULL REFERENCES "sms_messages"("id") ON DELETE CASCADE,
  "lead_id" integer REFERENCES "leads"("id") ON DELETE CASCADE,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "is_read" boolean DEFAULT true NOT NULL,
  "read_at" timestamp,
  "created_at" timestamp DEFAULT now()
);

ALTER TABLE "sms_read_states" ALTER COLUMN "lead_id" DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "sms_read_states_sms_user_idx"
  ON "sms_read_states" ("sms_message_id", "user_id");

CREATE INDEX IF NOT EXISTS "sms_read_states_user_lead_idx"
  ON "sms_read_states" ("user_id", "lead_id");

-- 5. Reconcile sms_conversation_analyses
CREATE TABLE IF NOT EXISTS "sms_conversation_analyses" (
  "id" serial PRIMARY KEY NOT NULL,
  "conversation_key" text NOT NULL,
  "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
  "public_lead_id" text,
  "phone" text,
  "phone_last10" text,
  "business_name" text,
  "contact_name" text,
  "category" text DEFAULT 'Unclassified' NOT NULL,
  "lead_potential_score" integer DEFAULT 0 NOT NULL,
  "buying_intent" text,
  "sentiment" text DEFAULT 'Neutral',
  "identified_service_opportunity" text,
  "latest_incoming_message" text,
  "latest_incoming_at" timestamp,
  "latest_message_at" timestamp,
  "reason_summary" text,
  "evidence_messages" jsonb,
  "recommended_next_action" text,
  "suggested_follow_up_message" text,
  "last_analyzed_message_id" integer,
  "last_message_id_seen" integer,
  "message_count_analyzed" integer DEFAULT 0 NOT NULL,
  "total_message_count" integer DEFAULT 0 NOT NULL,
  "conversation_hash" text,
  "needs_reanalysis" boolean DEFAULT true NOT NULL,
  "processing_status" text DEFAULT 'PENDING' NOT NULL,
  "analysis_version" integer DEFAULT 0 NOT NULL,
  "retry_count" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "locked_at" timestamp,
  "last_analyzed_at" timestamp,
  "unlinked_messages" jsonb,
  "created_at" timestamp DEFAULT now(),
  "updated_at" timestamp DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "sms_conv_analyses_conv_key_idx"
  ON "sms_conversation_analyses" ("conversation_key");
CREATE INDEX IF NOT EXISTS "sms_conv_analyses_lead_id_idx"
  ON "sms_conversation_analyses" ("lead_id");
CREATE INDEX IF NOT EXISTS "sms_conv_analyses_phone_last10_idx"
  ON "sms_conversation_analyses" ("phone_last10");
CREATE INDEX IF NOT EXISTS "sms_conv_analyses_status_idx"
  ON "sms_conversation_analyses" ("processing_status");
CREATE INDEX IF NOT EXISTS "sms_conv_analyses_score_idx"
  ON "sms_conversation_analyses" ("lead_potential_score");

-- 6. Reconcile deduplication backup & dismissal tables
CREATE TABLE IF NOT EXISTS "lead_dedup_backups" (
  "id" serial PRIMARY KEY NOT NULL,
  "batch_id" text NOT NULL UNIQUE,
  "executed_by" text,
  "total_scanned" integer DEFAULT 0,
  "groups_count" integer DEFAULT 0,
  "removed_count" integer DEFAULT 0,
  "snapshot" jsonb NOT NULL,
  "restored_at" timestamp,
  "created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "lead_dedup_dismissals" (
  "id" serial PRIMARY KEY NOT NULL,
  "pair_key" text NOT NULL UNIQUE,
  "lead_a_id" integer NOT NULL,
  "lead_b_id" integer NOT NULL,
  "reason" text,
  "dismissed_by" text,
  "created_at" timestamp DEFAULT now()
);
