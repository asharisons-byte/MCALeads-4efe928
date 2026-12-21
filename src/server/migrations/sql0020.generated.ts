/**
 * GENERATED FILE — DO NOT EDIT.
 * Source: drizzle/0020_leads_list_indexes.sql
 * Regenerate: node tools/generate-migration-sql.mjs 0020
 *
 * The exact migration SQL is inlined so it is part of the esbuild
 * server bundle (dist-server/server.mjs) on Vercel; the migration
 * runner never reads SQL from disk at runtime and never returns it
 * in an API response.
 */
export const MIGRATION_0020_SOURCE_FILE = "0020_leads_list_indexes.sql";
export const MIGRATION_0020_SHA256 = "d19a07452cd4839eafef215ca9bd6c4764a35b664b86f07985861807c605f709";
export const MIGRATION_0020_TABLES: readonly string[] = [];
export const MIGRATION_0020_SQL = "-- Migration 0020: leads list/import performance indexes.\n-- Guarded + idempotent; missing columns warn-skip instead of aborting.\n-- APPLY 0020.\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_active_created_score_idx\n    ON leads (organization_id, created_at DESC, lead_score DESC)\n    WHERE deleted_at IS NULL;\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/created/score index skipped: %', SQLERRM;\nEND\n$mca$;\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_active_stage_idx\n    ON leads (organization_id, lead_status)\n    WHERE deleted_at IS NULL;\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/stage index skipped: %', SQLERRM;\nEND\n$mca$;\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_assigned_active_idx\n    ON leads (organization_id, assigned_user_id)\n    WHERE deleted_at IS NULL;\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/assigned index skipped: %', SQLERRM;\nEND\n$mca$;\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_normalized_phone_idx\n    ON leads (organization_id, normalized_phone)\n    WHERE deleted_at IS NULL AND normalized_phone IS NOT NULL AND normalized_phone <> '';\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/phone index skipped: %', SQLERRM;\nEND\n$mca$;\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_normalized_domain_idx\n    ON leads (organization_id, normalized_domain)\n    WHERE deleted_at IS NULL AND normalized_domain IS NOT NULL AND normalized_domain <> '';\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/domain index skipped: %', SQLERRM;\nEND\n$mca$;\nDO $mca$\nBEGIN\n  CREATE INDEX IF NOT EXISTS leads_org_normalized_name_city_idx\n    ON leads (organization_id, normalized_name_city)\n    WHERE deleted_at IS NULL AND normalized_name_city IS NOT NULL AND normalized_name_city <> '';\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0020 org/name-city index skipped: %', SQLERRM;\nEND\n$mca$;\n";
