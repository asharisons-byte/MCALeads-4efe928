-- =============================================================================
-- MANUAL CLEANUP SCRIPT (NOT REGISTERED IN DRIZZLE JOURNAL)
-- File: drizzle/manual/0007_cleanup_local_failed_rows.sql
--
-- PURPOSE:
--   1. Back up sms_messages to sms_messages_bak_20261216 before any deletion.
--   2. Copy locally generated failure rows (external_message_id LIKE 'msg_telnyx_%')
--      into sms_send_attempts as FAILED (preserving phone, lead_id, created_at).
--   3. Delete those fake failure rows from sms_messages (and dependent sms_read_states).
--   4. Recalculate sms_conversation_analyses message counts WITHOUT setting needs_reanalysis.
--   5. Reset the contacted status ONLY on leads whose only outreach was those deleted rows.
--
-- DEPLOYMENT ORDER & HOW TO RUN:
--   1. Run the duplicate check / apply drizzle/0006_outbound_sms_idempotency_and_opt_outs.sql first.
--   2. Test outbound SMS sends on a Neon branch, then deploy 0006 + app code to production.
--   3. Run this manual script BY HAND only after verifying live sends succeed:
--        psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f drizzle/manual/0007_cleanup_local_failed_rows.sql
--   4. Keep the backup table sms_messages_bak_20261216 for at least 7 days before dropping.
-- =============================================================================

BEGIN;

-- 1. Create backup table first (never delete before backup exists)
CREATE TABLE IF NOT EXISTS "sms_messages_bak_20261216" AS
SELECT * FROM "sms_messages";

-- Capture the exact rows targeted for cleanup in this transaction
CREATE TEMP TABLE "_cleanup_target_sms" ON COMMIT DROP AS
SELECT
  m."id",
  m."lead_id",
  m."phone",
  m."message",
  m."direction",
  m."status",
  m."external_message_id",
  m."created_at",
  CASE
    WHEN length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) = 10
      THEN '+1' || regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')
    WHEN length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) = 11
      AND left(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 1) = '1'
      THEN '+' || regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')
    WHEN left(btrim(coalesce(m."phone", '')), 1) = '+'
      AND length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) BETWEEN 8 AND 15
      THEN '+' || regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')
    ELSE NULL
  END AS phone_e164,
  CASE
    WHEN length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) >= 10
      THEN right(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 10)
    ELSE NULL
  END AS phone_last10
FROM "sms_messages" m
WHERE m."external_message_id" LIKE 'msg_telnyx_%';

-- Capture leads potentially affected via lead_id or normalized phone last-10
CREATE TEMP TABLE "_cleanup_candidate_leads" ON COMMIT DROP AS
SELECT DISTINCT l."id"
FROM "leads" l
JOIN "_cleanup_target_sms" t
  ON t."lead_id" = l."id"
  OR (
    t."phone_last10" IS NOT NULL
    AND (
      right(regexp_replace(coalesce(l."phone", ''), '[^0-9]', '', 'g'), 10) = t."phone_last10"
      OR right(regexp_replace(coalesce(l."phone_e164", ''), '[^0-9]', '', 'g'), 10) = t."phone_last10"
    )
  )
WHERE l."deleted_at" IS NULL;

-- 2. Copy targeted rows into sms_send_attempts as FAILED (keeping phone, lead_id, created_at)
INSERT INTO "sms_send_attempts" (
  "idempotency_key",
  "lead_id",
  "organization_id",
  "phone",
  "phone_e164",
  "status",
  "error_code",
  "error_message",
  "external_message_id",
  "created_at",
  "updated_at"
)
SELECT
  'legacy_cleanup:' || t."id"::text,
  t."lead_id",
  COALESCE(l."organization_id", 1),
  t."phone",
  t."phone_e164",
  'FAILED',
  'LEGACY_LOCAL_FAILED_ROW',
  COALESCE(NULLIF(btrim(t."message"), ''), 'Migrated local failed SMS row from sms_messages'),
  t."external_message_id",
  COALESCE(t."created_at", now()),
  COALESCE(t."created_at", now())
FROM "_cleanup_target_sms" t
LEFT JOIN "leads" l ON l."id" = t."lead_id"
WHERE NOT EXISTS (
  SELECT 1
  FROM "sms_send_attempts" a
  WHERE a."idempotency_key" = 'legacy_cleanup:' || t."id"::text
     OR (t."external_message_id" IS NOT NULL AND a."external_message_id" = t."external_message_id")
);

-- 3. Remove dependent read states & delete fake failure rows from sms_messages
WITH deleted_rs AS (
  DELETE FROM "sms_read_states" rs
  USING "_cleanup_target_sms" t
  WHERE rs."sms_message_id" = t."id"
  RETURNING rs."id"
),
deleted_sms AS (
  DELETE FROM "sms_messages" m
  USING "_cleanup_target_sms" t
  WHERE m."id" = t."id"
  RETURNING m."id"
),
-- 4. Recalculate sms_conversation_analyses counts WITHOUT touching needs_reanalysis
recalc_analyses AS (
  UPDATE "sms_conversation_analyses" a
  SET
    "total_message_count" = counts."remaining_count",
    "message_count_analyzed" = LEAST(COALESCE(a."message_count_analyzed", 0), counts."remaining_count"),
    "updated_at" = now()
  FROM (
    SELECT
      sa."id",
      (
        SELECT COUNT(*)::int
        FROM "sms_messages" m
        WHERE (
          sa."lead_id" IS NOT NULL
          AND (
            m."lead_id" = sa."lead_id"
            OR (
              sa."phone_last10" IS NOT NULL
              AND length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) >= 10
              AND right(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 10) = sa."phone_last10"
            )
          )
        ) OR (
          sa."lead_id" IS NULL
          AND m."lead_id" IS NULL
          AND sa."phone_last10" IS NOT NULL
          AND length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) >= 10
          AND right(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 10) = sa."phone_last10"
        )
      ) AS remaining_count
    FROM "sms_conversation_analyses" sa
  ) counts
  WHERE a."id" = counts."id"
    AND (
      a."total_message_count" IS DISTINCT FROM counts."remaining_count"
      OR a."message_count_analyzed" > counts."remaining_count"
    )
  RETURNING a."id"
),
-- 5. Reset contacted flag ONLY on leads whose only outreach messages were the deleted rows
leads_to_reset AS (
  SELECT l."id"
  FROM "leads" l
  JOIN "_cleanup_candidate_leads" cl ON cl."id" = l."id"
  WHERE l."deleted_at" IS NULL
    AND (
      LOWER(REGEXP_REPLACE(TRIM(COALESCE(l."lead_status", '')), '[-_\s]+', ' ', 'g')) = 'contacted'
      OR LOWER(REGEXP_REPLACE(TRIM(COALESCE(l."raw_payload"->>'pipeline_stage', '')), '[-_\s]+', ' ', 'g')) = 'contacted'
    )
    -- No remaining valid outbound or inbound SMS messages
    AND NOT EXISTS (
      SELECT 1
      FROM "sms_messages" m
      WHERE (
        m."lead_id" = l."id"
        OR (
          length(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g')) >= 10
          AND (
            right(regexp_replace(coalesce(l."phone", ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 10)
            OR right(regexp_replace(coalesce(l."phone_e164", ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(coalesce(m."phone", ''), '[^0-9]', '', 'g'), 10)
          )
        )
      )
      AND (
        (
          LOWER(COALESCE(m."direction", 'outbound')) <> 'inbound'
          AND UPPER(COALESCE(m."status", 'SENT')) NOT IN ('FAILED', 'TIMEOUT', 'ERROR', 'UNDELIVERED', 'DELIVERY_FAILED', 'SENDING_FAILED', 'REJECTED', 'CANCELLED', 'BLOCKED')
        )
        OR (
          LOWER(COALESCE(m."direction", '')) = 'inbound'
          AND UPPER(COALESCE(m."status", '')) NOT IN ('OPTED_OUT', 'FAILED', 'TIMEOUT', 'ERROR', 'UNDELIVERED', 'DELIVERY_FAILED', 'SENDING_FAILED', 'REJECTED', 'CANCELLED', 'BLOCKED')
        )
      )
    )
    -- No calls or emails logged
    AND NOT EXISTS (SELECT 1 FROM "call_logs" c WHERE c."lead_id" = l."id")
    AND NOT EXISTS (SELECT 1 FROM "email_messages" e WHERE e."lead_id" = l."id")
    -- No non-SMS or valid SMS outreach activities
    AND NOT EXISTS (
      SELECT 1
      FROM "activities" act
      WHERE act."lead_id" = l."id"
        AND act."activity_type" IN ('call_logged', 'email_sent', 'sms_delivered', 'sms_received')
    )
),
reset_leads AS (
  UPDATE "leads" l
  SET
    "lead_status" = 'New Lead',
    "first_connection_attempt" = CASE
      WHEN COALESCE(l."raw_payload"->>'first_connection_label', '') = 'SMS-1' THEN NULL
      ELSE l."first_connection_attempt"
    END,
    "raw_payload" = (
      (COALESCE(l."raw_payload", '{}'::jsonb) - 'first_connection_label' - 'first_connection_attempt' - 'last_contact_method' - 'last_contacted_at')
      || jsonb_build_object('pipeline_stage', 'New Lead')
    ),
    "updated_at" = now()
  FROM leads_to_reset r
  WHERE l."id" = r."id"
  RETURNING l."id"
)
SELECT
  (SELECT COUNT(*)::int FROM "sms_messages_bak_20261216") AS backup_table_rows,
  (SELECT COUNT(*)::int FROM "_cleanup_target_sms") AS matched_msg_telnyx_rows,
  (SELECT COUNT(*)::int FROM deleted_rs) AS deleted_read_states,
  (SELECT COUNT(*)::int FROM deleted_sms) AS deleted_sms_messages,
  (SELECT COUNT(*)::int FROM recalc_analyses) AS recalculated_conversation_analyses,
  (SELECT COUNT(*)::int FROM reset_leads) AS reset_contacted_leads;

COMMIT;
