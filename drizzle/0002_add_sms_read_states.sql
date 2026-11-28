-- Add per-user SMS read-state tracking table (preserving all existing sms_messages)
CREATE TABLE IF NOT EXISTS sms_read_states (
  id SERIAL PRIMARY KEY,
  sms_message_id INTEGER NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_read BOOLEAN NOT NULL DEFAULT TRUE,
  read_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Prevent duplicate per-user read state rows and speed up per-user lead lookups
CREATE UNIQUE INDEX IF NOT EXISTS sms_read_states_sms_user_idx
  ON sms_read_states(sms_message_id, user_id);

CREATE INDEX IF NOT EXISTS sms_read_states_user_lead_idx
  ON sms_read_states(user_id, lead_id);

CREATE INDEX IF NOT EXISTS sms_messages_lead_dir_created_idx
  ON sms_messages(lead_id, direction, created_at);

-- Initialize tracking watermark so pre-migration historical inbound SMS
-- do not appear as newly unread for existing or newly invited users
INSERT INTO organization_settings (organization_id, setting_key, setting_value, updated_by, updated_at)
SELECT
  (SELECT id FROM organizations ORDER BY id ASC LIMIT 1),
  'sms_read_tracking_started_at',
  COALESCE((SELECT MAX(created_at) FROM sms_messages), NOW())::text,
  'migration_0002_add_sms_read_states',
  NOW()
WHERE NOT EXISTS (
  SELECT 1 FROM organization_settings WHERE setting_key = 'sms_read_tracking_started_at'
);

-- Backfill historical inbound SMS messages as read for all existing users
INSERT INTO sms_read_states (sms_message_id, lead_id, user_id, is_read, read_at, created_at)
SELECT
  m.id,
  m.lead_id,
  u.id,
  TRUE,
  COALESCE(m.created_at, NOW()),
  NOW()
FROM sms_messages m
CROSS JOIN users u
WHERE LOWER(m.direction) = 'inbound'
ON CONFLICT (sms_message_id, user_id) DO NOTHING;
