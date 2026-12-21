-- Migration 0018: per-team-user compliance controls.
-- Director-granted Give/Remove toggles per staff user. flags jsonb:
-- true = enforced (default), false = exempt for that user's
-- actor-carried sends/calls. No row = all enforced. Hard blocks
-- (opt-out/STOP, revoked/expired consent, DNC/suppression, sender
-- registry, anti-duplicate) are never stored here and never bypass.
-- Idempotent/hardened: create-if-absent, add columns, guarded FKs,
-- FORCE RLS + tenant_isolation. Apply via runner: APPLY 0018.

CREATE TABLE IF NOT EXISTS user_compliance_overrides (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  user_id integer NOT NULL,
  flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text,
  expires_at timestamp,
  updated_by integer,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS organization_id integer;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS user_id integer;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS flags jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS reason text;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS expires_at timestamp;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS updated_by integer;
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT now();
ALTER TABLE user_compliance_overrides ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS user_compliance_overrides_org_user_uniq
  ON user_compliance_overrides (organization_id, user_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'organizations')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_compliance_overrides_org_fk') THEN
    BEGIN
      ALTER TABLE user_compliance_overrides
        ADD CONSTRAINT user_compliance_overrides_org_fk
        FOREIGN KEY (organization_id) REFERENCES organizations(id);
    EXCEPTION WHEN others THEN
      RAISE WARNING 'MCA_MIGRATION_WARNING: user_compliance_overrides_org_fk skipped: %', SQLERRM;
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'users')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_compliance_overrides_user_fk') THEN
    BEGIN
      ALTER TABLE user_compliance_overrides
        ADD CONSTRAINT user_compliance_overrides_user_fk
        FOREIGN KEY (user_id) REFERENCES users(id);
    EXCEPTION WHEN others THEN
      RAISE WARNING 'MCA_MIGRATION_WARNING: user_compliance_overrides_user_fk skipped: %', SQLERRM;
    END;
  END IF;
END $$;

ALTER TABLE user_compliance_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_compliance_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON user_compliance_overrides;
CREATE POLICY tenant_isolation ON user_compliance_overrides
  USING (current_setting('app.current_organization_id', true) = 'service'
      OR organization_id::text = current_setting('app.current_organization_id', true))
  WITH CHECK (current_setting('app.current_organization_id', true) = 'service'
      OR organization_id::text = current_setting('app.current_organization_id', true));
