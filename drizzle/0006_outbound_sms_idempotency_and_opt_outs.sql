-- Forward-only migration: outbound SMS idempotency, error_code, uppercase statuses, and sms_opt_outs registry

-- 1. Preflight check: abort with exact duplicate listing if any duplicate non-null external_message_id rows exist
DO $$
DECLARE
  dup_list text;
BEGIN
  SELECT string_agg(
    format('%s (count=%s)', external_message_id, cnt),
    ', ' ORDER BY cnt DESC, external_message_id
  )
    INTO dup_list
  FROM (
    SELECT external_message_id, COUNT(*) AS cnt
    FROM "sms_messages"
    WHERE "external_message_id" IS NOT NULL
    GROUP BY "external_message_id"
    HAVING COUNT(*) > 1
  ) d;

  IF dup_list IS NOT NULL THEN
    RAISE EXCEPTION 'Aborting migration 0006: duplicate non-null external_message_id values found in sms_messages: %', dup_list;
  END IF;
END $$;

-- 2. Partial unique index on sms_messages(external_message_id)
CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_external_msg_id_uniq"
  ON "sms_messages" ("external_message_id")
  WHERE "external_message_id" IS NOT NULL;

-- 3. Add error_code to sms_messages and normalize status values to UPPERCASE
ALTER TABLE "sms_messages"
  ADD COLUMN IF NOT EXISTS "error_code" text;

UPDATE "sms_messages"
SET "status" = UPPER("status")
WHERE "status" IS NOT NULL
  AND "status" <> UPPER("status");

-- 4. Extend sms_send_attempts (preserving all existing columns without renaming)
CREATE TABLE IF NOT EXISTS "sms_send_attempts" (
  "id" serial PRIMARY KEY NOT NULL,
  "batch_id" text,
  "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
  "organization_id" integer DEFAULT 1,
  "phone" text NOT NULL,
  "from_number" text,
  "http_status" integer,
  "error_code" text,
  "error_message" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);

ALTER TABLE "sms_send_attempts"
  ADD COLUMN IF NOT EXISTS "idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "phone_e164" text,
  ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'FAILED',
  ADD COLUMN IF NOT EXISTS "external_message_id" text,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp NOT NULL DEFAULT now();

ALTER TABLE "sms_send_attempts"
  ALTER COLUMN "error_message" DROP NOT NULL;

UPDATE "sms_send_attempts"
SET "phone_e164" = CASE
  WHEN length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) = 10
    THEN '+1' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
  WHEN length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) = 11
    AND left(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g'), 1) = '1'
    THEN '+' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
  WHEN left(btrim(coalesce("phone", '')), 1) = '+'
    AND length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) BETWEEN 8 AND 15
    THEN '+' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
  ELSE NULL
END
WHERE "phone_e164" IS NULL
  AND "phone" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "sms_send_attempts_idempotency_key_uniq"
  ON "sms_send_attempts" ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "sms_send_attempts_phone_e164_idx"
  ON "sms_send_attempts" ("phone_e164");

CREATE INDEX IF NOT EXISTS "sms_send_attempts_batch_id_idx"
  ON "sms_send_attempts" ("batch_id");

CREATE INDEX IF NOT EXISTS "sms_send_attempts_created_at_idx"
  ON "sms_send_attempts" ("created_at");

-- 5. Create sms_opt_outs registry table and backfill from leads + inbound STOP messages
CREATE TABLE IF NOT EXISTS "sms_opt_outs" (
  "id" serial PRIMARY KEY NOT NULL,
  "phone_e164" text NOT NULL,
  "source" text NOT NULL DEFAULT 'manual',
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "sms_opt_outs_phone_e164_uniq"
  ON "sms_opt_outs" ("phone_e164");

-- Backfill from leads.do_not_contact and leads.raw_payload->>'sms_opt_out'
INSERT INTO "sms_opt_outs" ("phone_e164", "source", "created_at")
SELECT DISTINCT ON (normalized_e164)
  normalized_e164,
  'leads_backfill',
  COALESCE("updated_at", "created_at", now())
FROM (
  SELECT
    "updated_at",
    "created_at",
    CASE
      WHEN length(regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')) = 10
        THEN '+1' || regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')
      WHEN length(regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')) = 11
        AND left(regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g'), 1) = '1'
        THEN '+' || regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')
      WHEN left(btrim(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", '')), 1) = '+'
        AND length(regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')) BETWEEN 8 AND 15
        THEN '+' || regexp_replace(coalesce(NULLIF("phone_e164", ''), NULLIF("normalized_phone", ''), "phone", ''), '[^0-9]', '', 'g')
      ELSE NULL
    END AS normalized_e164
  FROM "leads"
  WHERE "deleted_at" IS NULL
    AND (
      "do_not_contact" = true
      OR LOWER(COALESCE("raw_payload"->>'sms_opt_out', 'false')) = 'true'
    )
) lead_opts
WHERE normalized_e164 IS NOT NULL
ORDER BY normalized_e164, "updated_at" DESC NULLS LAST
ON CONFLICT ("phone_e164") DO NOTHING;

-- Backfill from inbound SMS STOP replies
INSERT INTO "sms_opt_outs" ("phone_e164", "source", "created_at")
SELECT DISTINCT ON (normalized_e164)
  normalized_e164,
  'inbound_sms_backfill',
  COALESCE("created_at", "sent_at", now())
FROM (
  SELECT
    "created_at",
    "sent_at",
    CASE
      WHEN length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) = 10
        THEN '+1' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
      WHEN length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) = 11
        AND left(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g'), 1) = '1'
        THEN '+' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
      WHEN left(btrim(coalesce("phone", '')), 1) = '+'
        AND length(regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')) BETWEEN 8 AND 15
        THEN '+' || regexp_replace(coalesce("phone", ''), '[^0-9]', '', 'g')
      ELSE NULL
    END AS normalized_e164
  FROM "sms_messages"
  WHERE LOWER(COALESCE("direction", '')) = 'inbound'
    AND (
      UPPER(COALESCE("status", '')) = 'OPTED_OUT'
      OR UPPER(btrim(COALESCE("message", ''))) IN ('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT')
      OR LOWER(COALESCE("message", '')) LIKE '%stop texting%'
    )
) msg_opts
WHERE normalized_e164 IS NOT NULL
ORDER BY normalized_e164, "created_at" DESC NULLS LAST
ON CONFLICT ("phone_e164") DO NOTHING;
