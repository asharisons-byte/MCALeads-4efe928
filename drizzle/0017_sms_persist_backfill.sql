-- Migration 0017: repair SMS persistence after the ON CONFLICT
-- inference failure (42P10 wrapped by Drizzle, so the plain-insert
-- fallback never fired live). Provider-accepted outbound and inbound
-- messages could be missing from sms_messages, or present only as
-- delivery-webhook placeholder rows ('Outbound message', org/lead
-- NULL). Sources of truth, in order: durable webhook_events payloads
-- (full text), then sms_send_attempts (org/lead/phone/external id;
-- no body, so attempt-only rows keep the placeholder text).
-- Idempotent: NOT EXISTS guards + placeholder-only updates.
-- Safe while keep-only archiving runs: phone-match lead lookup only
-- attaches to active leads; explicit attempt lead_id is preserved
-- even if that lead was archived (history returns if restored).
-- Apply via migration runner: APPLY 0017.

ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS organization_id integer;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS lead_id integer;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS message text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS media_urls jsonb;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS direction text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS provider text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS external_message_id text;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS sent_at timestamp;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS delivered_at timestamp;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS created_at timestamp;

-- 1. Inbound: re-run of the 0016 backfill for messages lost since.
INSERT INTO sms_messages (
  organization_id, lead_id, phone, message, direction, status,
  provider, external_message_id, sent_at, created_at
)
SELECT
  COALESCE(l.organization_id, 1),
  l.id,
  src.sender_phone,
  src.body,
  'Inbound',
  'RECEIVED',
  'Telnyx Messaging v2',
  src.external_id,
  src.received_at,
  src.received_at
FROM (
  SELECT DISTINCT ON (msg ->> 'id')
    msg ->> 'id' AS external_id,
    COALESCE(msg -> 'from' ->> 'phone_number', msg ->> 'from') AS sender_phone,
    COALESCE(msg ->> 'text', '') AS body,
    COALESCE(
      NULLIF(msg ->> 'received_at', '')::timestamp,
      NULLIF(w.payload_reference -> 'payload' -> 'data' ->> 'occurred_at', '')::timestamp,
      w.created_at,
      now()
    ) AS received_at
  FROM webhook_events w
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      w.payload_reference -> 'payload' -> 'data' -> 'payload',
      w.payload_reference -> 'payload' -> 'payload'
    ) AS msg
  ) p
  WHERE w.provider = 'telnyx_sms'
    AND w.event_type = 'message.received'
    AND p.msg IS NOT NULL
    AND COALESCE(p.msg ->> 'id', '') <> ''
    AND COALESCE(p.msg -> 'from' ->> 'phone_number', p.msg ->> 'from', '') <> ''
  ORDER BY msg ->> 'id', w.created_at DESC NULLS LAST
) src
LEFT JOIN LATERAL (
  SELECT id, organization_id
  FROM leads
  WHERE deleted_at IS NULL
    AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
    AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10)
        = right(regexp_replace(src.sender_phone, '[^0-9]', '', 'g'), 10)
  ORDER BY updated_at DESC NULLS LAST
  LIMIT 1
) l ON true
WHERE NOT EXISTS (
  SELECT 1 FROM sms_messages s
  WHERE s.external_message_id = src.external_id
);

-- 2. Outbound from delivery webhook payloads (full text available).
INSERT INTO sms_messages (
  organization_id, lead_id, phone, message, direction, status,
  provider, external_message_id, sent_at, delivered_at, created_at
)
SELECT
  COALESCE(a.organization_id, l.organization_id, 1),
  COALESCE(a.lead_id, l.id),
  src.recipient_phone,
  src.body,
  'Outbound',
  src.mapped_status,
  'Telnyx Messaging v2',
  src.external_id,
  src.event_at,
  CASE WHEN src.mapped_status = 'DELIVERED' THEN src.event_at ELSE NULL END,
  src.event_at
FROM (
  SELECT DISTINCT ON (msg ->> 'id')
    msg ->> 'id' AS external_id,
    CASE
      WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'phone_number'
      WHEN jsonb_typeof(msg -> 'to') = 'object' THEN msg -> 'to' ->> 'phone_number'
      ELSE msg ->> 'to'
    END AS recipient_phone,
    COALESCE(msg ->> 'text', '') AS body,
    CASE
      WHEN w.event_type = 'message.delivered'
        OR lower(COALESCE(
          CASE WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'status' END,
          msg ->> 'status', '')) = 'delivered'
        THEN 'DELIVERED'
      WHEN w.event_type = 'message.failed'
        OR lower(COALESCE(
          CASE WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'status' END,
          msg ->> 'status', '')) LIKE '%fail%'
        THEN 'FAILED'
      ELSE 'SENT'
    END AS mapped_status,
    COALESCE(
      NULLIF(msg ->> 'sent_at', '')::timestamp,
      NULLIF(msg ->> 'completed_at', '')::timestamp,
      NULLIF(w.payload_reference -> 'payload' -> 'data' ->> 'occurred_at', '')::timestamp,
      w.created_at,
      now()
    ) AS event_at
  FROM webhook_events w
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      w.payload_reference -> 'payload' -> 'data' -> 'payload',
      w.payload_reference -> 'payload' -> 'payload'
    ) AS msg
  ) p
  WHERE w.provider = 'telnyx_sms'
    AND w.event_type IN ('message.sent', 'message.delivered', 'message.finalized', 'message.failed')
    AND p.msg IS NOT NULL
    AND COALESCE(p.msg ->> 'id', '') <> ''
    AND COALESCE(p.msg ->> 'text', '') <> ''
  ORDER BY msg ->> 'id', w.created_at DESC NULLS LAST
) src
LEFT JOIN LATERAL (
  SELECT organization_id, lead_id
  FROM sms_send_attempts
  WHERE external_message_id = src.external_id
  ORDER BY updated_at DESC NULLS LAST, id DESC
  LIMIT 1
) a ON true
LEFT JOIN LATERAL (
  SELECT id, organization_id
  FROM leads
  WHERE deleted_at IS NULL
    AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
    AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10)
        = right(regexp_replace(COALESCE(src.recipient_phone, ''), '[^0-9]', '', 'g'), 10)
  ORDER BY updated_at DESC NULLS LAST
  LIMIT 1
) l ON true
WHERE COALESCE(src.recipient_phone, '') <> ''
  AND NOT EXISTS (
    SELECT 1 FROM sms_messages s
    WHERE s.external_message_id = src.external_id
  );

-- 3. Repair delivery-webhook placeholder rows with real text/org/lead.
UPDATE sms_messages s
SET
  message = CASE WHEN COALESCE(src.body, '') <> '' THEN src.body ELSE s.message END,
  organization_id = COALESCE(s.organization_id, a.organization_id, l.organization_id, 1),
  lead_id = COALESCE(s.lead_id, a.lead_id, l.id),
  phone = CASE
    WHEN COALESCE(s.phone, '') IN ('', '+10000000000') AND COALESCE(src.recipient_phone, '') <> ''
      THEN src.recipient_phone
    ELSE s.phone
  END,
  status = CASE
    WHEN upper(COALESCE(s.status, '')) = 'DELIVERED' THEN s.status
    WHEN src.mapped_status IS NOT NULL THEN src.mapped_status
    ELSE s.status
  END,
  delivered_at = CASE
    WHEN COALESCE(src.mapped_status, upper(COALESCE(s.status, ''))) = 'DELIVERED'
      THEN COALESCE(s.delivered_at, src.event_at, s.sent_at, s.created_at, now())
    ELSE s.delivered_at
  END
FROM (
  SELECT DISTINCT ON (msg ->> 'id')
    msg ->> 'id' AS external_id,
    CASE
      WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'phone_number'
      WHEN jsonb_typeof(msg -> 'to') = 'object' THEN msg -> 'to' ->> 'phone_number'
      ELSE msg ->> 'to'
    END AS recipient_phone,
    COALESCE(msg ->> 'text', '') AS body,
    CASE
      WHEN w.event_type = 'message.delivered'
        OR lower(COALESCE(
          CASE WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'status' END,
          msg ->> 'status', '')) = 'delivered'
        THEN 'DELIVERED'
      WHEN w.event_type = 'message.failed'
        OR lower(COALESCE(
          CASE WHEN jsonb_typeof(msg -> 'to') = 'array' THEN msg -> 'to' -> 0 ->> 'status' END,
          msg ->> 'status', '')) LIKE '%fail%'
        THEN 'FAILED'
      ELSE 'SENT'
    END AS mapped_status,
    COALESCE(
      NULLIF(msg ->> 'sent_at', '')::timestamp,
      NULLIF(msg ->> 'completed_at', '')::timestamp,
      NULLIF(w.payload_reference -> 'payload' -> 'data' ->> 'occurred_at', '')::timestamp,
      w.created_at,
      now()
    ) AS event_at
  FROM webhook_events w
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      w.payload_reference -> 'payload' -> 'data' -> 'payload',
      w.payload_reference -> 'payload' -> 'payload'
    ) AS msg
  ) p
  WHERE w.provider = 'telnyx_sms'
    AND w.event_type IN ('message.sent', 'message.delivered', 'message.finalized', 'message.failed')
    AND p.msg IS NOT NULL
    AND COALESCE(p.msg ->> 'id', '') <> ''
  ORDER BY msg ->> 'id', w.created_at DESC NULLS LAST
) src
LEFT JOIN LATERAL (
  SELECT organization_id, lead_id
  FROM sms_send_attempts
  WHERE external_message_id = src.external_id
  ORDER BY updated_at DESC NULLS LAST, id DESC
  LIMIT 1
) a ON true
LEFT JOIN LATERAL (
  SELECT id, organization_id
  FROM leads
  WHERE deleted_at IS NULL
    AND length(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g')) >= 10
    AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10)
        = right(regexp_replace(COALESCE(src.recipient_phone, ''), '[^0-9]', '', 'g'), 10)
  ORDER BY updated_at DESC NULLS LAST
  LIMIT 1
) l ON true
WHERE s.external_message_id = src.external_id
  AND (
    s.message = 'Outbound message'
    OR s.organization_id IS NULL
    OR s.lead_id IS NULL
  );

-- 4. Attempt-only outbound: provider acceptance proven (SENT, or
-- UNKNOWN specifically from SMS_DB_PERSIST_FAILED) but no webhook
-- payload and no sms_messages row. Body is unavailable in attempts,
-- so the placeholder text is kept honestly.
INSERT INTO sms_messages (
  organization_id, lead_id, phone, message, direction, status,
  provider, external_message_id, sent_at, created_at
)
SELECT
  COALESCE(src.organization_id, 1),
  src.lead_id,
  COALESCE(NULLIF(src.phone_e164, ''), src.phone),
  'Outbound message',
  'Outbound',
  'SENT',
  'Telnyx Messaging v2',
  src.external_message_id,
  COALESCE(src.created_at, now()),
  COALESCE(src.created_at, now())
FROM (
  SELECT DISTINCT ON (external_message_id)
    external_message_id, organization_id, lead_id, phone, phone_e164, created_at
  FROM sms_send_attempts
  WHERE COALESCE(external_message_id, '') <> ''
    AND COALESCE(NULLIF(phone_e164, ''), phone, '') <> ''
    AND (
      status = 'SENT'
      OR (status = 'UNKNOWN' AND error_code = 'SMS_DB_PERSIST_FAILED')
    )
  ORDER BY external_message_id, updated_at DESC NULLS LAST, id DESC
) src
WHERE NOT EXISTS (
  SELECT 1 FROM sms_messages s
  WHERE s.external_message_id = src.external_message_id
);

-- 5. Repair the partial unique index the ON CONFLICT clause infers.
-- Guarded: legacy duplicate external ids warn instead of aborting;
-- fix duplicates and re-run. A same-named wrong-shaped index is
-- dropped and recreated only when no duplicates block it.
DO $mca$
DECLARE
  dup_count integer;
  idx_is_unique boolean;
  idx_predicate text;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT external_message_id
    FROM sms_messages
    WHERE external_message_id IS NOT NULL
    GROUP BY external_message_id
    HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index sms_messages_external_msg_id_uniq skipped, % duplicate external_message_id value(s) must be merged first', dup_count;
    RETURN;
  END IF;
  SELECT i.indisunique, pg_get_expr(i.indpred, i.indrelid)
    INTO idx_is_unique, idx_predicate
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_class t ON t.oid = i.indrelid
  WHERE c.relname = 'sms_messages_external_msg_id_uniq'
    AND t.relname = 'sms_messages';
  IF FOUND AND (NOT idx_is_unique OR COALESCE(idx_predicate, '') NOT LIKE '%external_message_id IS NOT NULL%') THEN
    EXECUTE 'DROP INDEX IF EXISTS sms_messages_external_msg_id_uniq';
  END IF;
  EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_external_msg_id_uniq ON sms_messages (external_message_id) WHERE external_message_id IS NOT NULL';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: unique index sms_messages_external_msg_id_uniq could not be created: %', SQLERRM;
END
$mca$;
