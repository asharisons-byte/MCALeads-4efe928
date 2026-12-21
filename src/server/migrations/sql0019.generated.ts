/**
 * GENERATED FILE — DO NOT EDIT.
 * Source: drizzle/0019_sms_duplicate_merge.sql
 * Regenerate: node tools/generate-migration-sql.mjs 0019
 *
 * The exact migration SQL is inlined so it is part of the esbuild
 * server bundle (dist-server/server.mjs) on Vercel; the migration
 * runner never reads SQL from disk at runtime and never returns it
 * in an API response.
 */
export const MIGRATION_0019_SOURCE_FILE = "0019_sms_duplicate_merge.sql";
export const MIGRATION_0019_SHA256 = "311ccf401c853812e3ac5e65a755813a2ec643cdab0d5df82ae98da5fefe988d";
export const MIGRATION_0019_TABLES: readonly string[] = [];
export const MIGRATION_0019_SQL = "-- Migration 0019: merge exact duplicate sms_messages rows created by\n-- one send displayed/stored twice (curly vs straight apostrophe).\n-- Keeps DELIVERED over SENT, lead-linked over unlinked, then earliest.\n-- Only rows matching org + phone last10 + direction + normalized\n-- text within 120 seconds are removed. Idempotent. APPLY 0019.\nDO $mca$\nBEGIN\n  DELETE FROM sms_messages d\n  USING sms_messages k\n  WHERE k.id <> d.id\n    AND k.organization_id IS NOT DISTINCT FROM d.organization_id\n    AND lower(coalesce(k.direction,'outbound')) = lower(coalesce(d.direction,'outbound'))\n    AND right(regexp_replace(coalesce(k.phone,''),'[^0-9]','','g'),10)\n      = right(regexp_replace(coalesce(d.phone,''),'[^0-9]','','g'),10)\n    AND length(regexp_replace(coalesce(d.phone,''),'[^0-9]','','g')) >= 10\n    AND translate(regexp_replace(trim(coalesce(k.message,'')),'\\s+',' ','g'),\n          chr(8216)||chr(8217)||chr(8220)||chr(8221)||chr(8211)||chr(8212), '''''\"\"--')\n      = translate(regexp_replace(trim(coalesce(d.message,'')),'\\s+',' ','g'),\n          chr(8216)||chr(8217)||chr(8220)||chr(8221)||chr(8211)||chr(8212), '''''\"\"--')\n    AND trim(coalesce(d.message,'')) <> ''\n    AND abs(extract(epoch FROM (coalesce(k.sent_at,k.created_at)\n          - coalesce(d.sent_at,d.created_at)))) <= 120\n    AND (\n      (upper(coalesce(k.status,''))='DELIVERED' AND upper(coalesce(d.status,''))<>'DELIVERED')\n      OR (upper(coalesce(k.status,''))=upper(coalesce(d.status,''))\n          AND k.lead_id IS NOT NULL AND d.lead_id IS NULL)\n      OR (upper(coalesce(k.status,''))=upper(coalesce(d.status,''))\n          AND (k.lead_id IS NOT NULL) = (d.lead_id IS NOT NULL)\n          AND k.id < d.id)\n    );\nEXCEPTION WHEN OTHERS THEN\n  RAISE NOTICE 'MCA_MIGRATION_WARNING: 0019 duplicate merge skipped: %', SQLERRM;\nEND\n$mca$;\n";
