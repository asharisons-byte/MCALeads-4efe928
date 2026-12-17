-- Forward-only migration: sms_messages indexes & sms_send_attempts failure tracking table

CREATE INDEX IF NOT EXISTS "sms_messages_created_at_idx"
  ON "sms_messages" ("created_at");

CREATE INDEX IF NOT EXISTS "sms_messages_lead_id_idx"
  ON "sms_messages" ("lead_id");

CREATE INDEX IF NOT EXISTS "sms_messages_phone_idx"
  ON "sms_messages" ("phone");

CREATE INDEX IF NOT EXISTS "sms_messages_unread_inbound_idx"
  ON "sms_messages" ("created_at", "lead_id", "id")
  WHERE LOWER("direction") = 'inbound';

CREATE INDEX IF NOT EXISTS "sms_read_states_unread_idx"
  ON "sms_read_states" ("user_id", "sms_message_id")
  WHERE "is_read" = false;

CREATE TABLE IF NOT EXISTS "sms_send_attempts" (
  "id" serial PRIMARY KEY NOT NULL,
  "batch_id" text,
  "lead_id" integer REFERENCES "leads"("id") ON DELETE SET NULL,
  "organization_id" integer DEFAULT 1,
  "phone" text NOT NULL,
  "from_number" text,
  "http_status" integer,
  "error_code" text,
  "error_message" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "sms_send_attempts_batch_id_idx"
  ON "sms_send_attempts" ("batch_id");

CREATE INDEX IF NOT EXISTS "sms_send_attempts_phone_idx"
  ON "sms_send_attempts" ("phone");

CREATE INDEX IF NOT EXISTS "sms_send_attempts_created_at_idx"
  ON "sms_send_attempts" ("created_at");
