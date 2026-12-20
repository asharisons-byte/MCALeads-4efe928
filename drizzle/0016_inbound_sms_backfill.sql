-- Migration 0016: backfill inbound SMS lost by swallowed insert
-- failure. The webhook stored every event durably in webhook_events
-- (payload_reference) before processing, but recordDbInboundSmsFast
-- caught sms_messages insert errors, returned an in-memory id as
-- success (HTTP 200), and Telnyx never retried — the message was
-- invisible in the inbox. This idempotently re-inserts any
-- message.received event whose external_message_id has no
-- sms_messages row, matching the lead by phone last-10 and
-- stamping organization_id from the lead (fallback org 1, the
-- env-bootstrap sender org). Safe to re-run: NOT EXISTS guard.
-- Apply via migration runner: APPLY 0016.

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
  SELECT
    msg ->> 'id' AS external_id,
    COALESCE(
      msg -> 'from' ->> 'phone_number',
      msg ->> 'from'
    ) AS sender_phone,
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
