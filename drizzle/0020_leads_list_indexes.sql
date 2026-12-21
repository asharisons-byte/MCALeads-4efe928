-- Migration 0020: leads list/import performance indexes.
-- Guarded + idempotent; missing columns warn-skip instead of aborting.
-- APPLY 0020.
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_active_created_score_idx
    ON leads (organization_id, created_at DESC, lead_score DESC)
    WHERE deleted_at IS NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/created/score index skipped: %', SQLERRM;
END
$mca$;
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_active_stage_idx
    ON leads (organization_id, lead_status)
    WHERE deleted_at IS NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/stage index skipped: %', SQLERRM;
END
$mca$;
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_assigned_active_idx
    ON leads (organization_id, assigned_user_id)
    WHERE deleted_at IS NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/assigned index skipped: %', SQLERRM;
END
$mca$;
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_normalized_phone_idx
    ON leads (organization_id, normalized_phone)
    WHERE deleted_at IS NULL AND normalized_phone IS NOT NULL AND normalized_phone <> '';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/phone index skipped: %', SQLERRM;
END
$mca$;
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_normalized_domain_idx
    ON leads (organization_id, normalized_domain)
    WHERE deleted_at IS NULL AND normalized_domain IS NOT NULL AND normalized_domain <> '';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/domain index skipped: %', SQLERRM;
END
$mca$;
DO $mca$
BEGIN
  CREATE INDEX IF NOT EXISTS leads_org_normalized_name_city_idx
    ON leads (organization_id, normalized_name_city)
    WHERE deleted_at IS NULL AND normalized_name_city IS NOT NULL AND normalized_name_city <> '';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/name-city index skipped: %', SQLERRM;
END
$mca$;
