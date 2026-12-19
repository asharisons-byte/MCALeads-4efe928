/**
 * Lead deduplication runtime DDL (Sprint 7 batch C, MCA-059):
 * extracted verbatim from repository.ts. Idempotent ensure-* helpers
 * for the Yelp URL column and dedup backup/dismissal tables; these
 * are runtime guards, not migrations (bundled migration SQL and the
 * migration runner are untouched).
 */
import { sql, eq, asc } from 'drizzle-orm';
import * as schema from './schema.js';
import { computeLeadDedupKeys } from '../utils/leadDeduplication.js';
import { db, isDbConfigured } from './index.js';
import {
  leadsYelpColumnInitPromise,
  leadDedupBackupsInitPromise,
  leadDedupDismissalsInitPromise,
  leadDedupProtectionInitPromise,
  repoState,
} from './repositoryState.js';

export async function ensureLeadsYelpUrlColumn(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!leadsYelpColumnInitPromise) {
    repoState.leadsYelpColumnInitPromise = (async () => {
      try {
        const colRes: any = await db.execute(
          sql.raw(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'leads'
              AND column_name IN ('yelp_url', 'normalized_phone', 'normalized_domain', 'normalized_name_city');
          `)
        );
        const existingCols = new Set((colRes?.rows || []).map((r: any) => String(r.column_name)));
        if (
          existingCols.has('yelp_url') &&
          existingCols.has('normalized_phone') &&
          existingCols.has('normalized_domain') &&
          existingCols.has('normalized_name_city')
        ) {
          return;
        }
        await db.execute(
          sql.raw(`
            ALTER TABLE "leads"
              ADD COLUMN IF NOT EXISTS "yelp_url" text,
              ADD COLUMN IF NOT EXISTS "normalized_phone" text,
              ADD COLUMN IF NOT EXISTS "normalized_domain" text,
              ADD COLUMN IF NOT EXISTS "normalized_name_city" text;
          `)
        );
      } catch (err: any) {
        console.warn('[Leads Schema] ensureLeadsYelpUrlColumn warning:', err?.message);
        repoState.leadsYelpColumnInitPromise = null;
      }
    })();
  }
  await leadsYelpColumnInitPromise;
}

export async function ensureLeadDedupBackupsTable(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!leadDedupBackupsInitPromise) {
    repoState.leadDedupBackupsInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS "lead_dedup_backups" (
              "id" serial PRIMARY KEY,
              "batch_id" text NOT NULL UNIQUE,
              "organization_id" integer,
              "executed_by" text,
              "total_scanned" integer DEFAULT 0,
              "groups_count" integer DEFAULT 0,
              "removed_count" integer DEFAULT 0,
              "snapshot" jsonb NOT NULL,
              "restored_at" timestamp,
              "created_at" timestamp DEFAULT now()
            );
            ALTER TABLE "lead_dedup_backups"
              ADD COLUMN IF NOT EXISTS "organization_id" integer;
          `)
        );
      } catch (err: any) {
        console.warn('[Leads Schema] ensureLeadDedupBackupsTable warning:', err?.message);
        repoState.leadDedupBackupsInitPromise = null;
      }
    })();
  }
  await leadDedupBackupsInitPromise;
}

export async function ensureLeadDedupDismissalsTable(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!leadDedupDismissalsInitPromise) {
    repoState.leadDedupDismissalsInitPromise = (async () => {
      try {
        await db.execute(
          sql.raw(`
            CREATE TABLE IF NOT EXISTS "lead_dedup_dismissals" (
              "id" serial PRIMARY KEY,
              "pair_key" text NOT NULL UNIQUE,
              "organization_id" integer,
              "lead_a_id" integer NOT NULL,
              "lead_b_id" integer NOT NULL,
              "reason" text,
              "dismissed_by" text,
              "created_at" timestamp DEFAULT now()
            );
            ALTER TABLE "lead_dedup_dismissals"
              ADD COLUMN IF NOT EXISTS "organization_id" integer;
          `)
        );
      } catch (err: any) {
        console.warn('[Leads Schema] ensureLeadDedupDismissalsTable warning:', err?.message);
        repoState.leadDedupDismissalsInitPromise = null;
      }
    })();
  }
  await leadDedupDismissalsInitPromise;
}

export async function ensureLeadDeduplicationProtection(): Promise<void> {
  if (!isDbConfigured || !db) return;
  if (!leadDedupProtectionInitPromise) {
    repoState.leadDedupProtectionInitPromise = (async () => {
      try {
        await ensureLeadsYelpUrlColumn();

        const idxRes: any = await db.execute(
          sql.raw(`
            SELECT indexname, indexdef
            FROM pg_indexes
            WHERE schemaname = current_schema()
              AND tablename = 'leads'
              AND indexname IN (
                'leads_unique_active_phone_idx',
                'leads_unique_active_domain_idx',
                'leads_normalized_name_city_idx'
              );
          `)
        );
        const existingIndexes = new Map<string, string>(
          (idxRes?.rows || []).map((r: any) => [String(r.indexname), String(r.indexdef || '')])
        );
        const compositeReady =
          existingIndexes.get('leads_unique_active_phone_idx')?.includes('organization_id') &&
          existingIndexes.get('leads_unique_active_domain_idx')?.includes('organization_id');
        if (compositeReady && existingIndexes.has('leads_normalized_name_city_idx')) {
          return;
        }

        await ensureLeadDedupBackupsTable();

        // Consolidate pre-existing confirmed duplicates per organisation
        // (never across tenants) with reversible, org-stamped backups.
        const orgRes: any = await db.execute(
          sql.raw(
            `SELECT DISTINCT COALESCE(organization_id, 1) AS org_id FROM leads WHERE deleted_at IS NULL`
          )
        );
        // Dynamic import: duplicateRepository imports the ensure-*
        // helpers above, so a static import would be a cycle.
        const { executeDbDuplicateCleanup } = await import('./duplicateRepository.js');
        for (const row of orgRes?.rows || []) {
          await executeDbDuplicateCleanup({
            executedBy: 'system-auto-dedup',
            organizationId: Number(row.org_id),
          });
        }

        await db.transaction(async (tx: any) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(9042101)`);

          const activeRows: any[] = await tx
            .select()
            .from(schema.leads)
            .where(sql`${schema.leads.deletedAt} IS NULL`)
            .orderBy(asc(schema.leads.id));

          const seenPhones = new Set<string>();
          const seenDomains = new Set<string>();
          const orgKey = (row: any) => Number(row.organizationId ?? 1);

          for (const row of activeRows) {
            const rawKeys = computeLeadDedupKeys(row);
            let safePhone = rawKeys.normalizedPhone;
            let safeDomain = rawKeys.normalizedDomain;

            if (safePhone) {
              const scopedPhone = `${orgKey(row)}:${safePhone}`;
              if (seenPhones.has(scopedPhone)) {
                safePhone = null;
              } else {
                seenPhones.add(scopedPhone);
              }
            }
            if (safeDomain) {
              const scopedDomain = `${orgKey(row)}:${safeDomain}`;
              if (seenDomains.has(scopedDomain)) {
                safeDomain = null;
              } else {
                seenDomains.add(scopedDomain);
              }
            }

            if (
              (row.normalizedPhone ?? null) !== safePhone ||
              (row.normalizedDomain ?? null) !== safeDomain ||
              (row.normalizedNameCity ?? null) !== rawKeys.normalizedNameCity
            ) {
              await tx
                .update(schema.leads)
                .set({
                  normalizedPhone: safePhone,
                  normalizedDomain: safeDomain,
                  normalizedNameCity: rawKeys.normalizedNameCity,
                })
                .where(eq(schema.leads.id, row.id));
            }
          }

          await tx.execute(
            sql.raw(`
              DROP INDEX IF EXISTS "leads_unique_active_phone_idx";
              DROP INDEX IF EXISTS "leads_unique_active_domain_idx";
              CREATE UNIQUE INDEX "leads_unique_active_phone_idx"
                ON "leads" ((COALESCE("organization_id", 1)), "normalized_phone")
                WHERE "deleted_at" IS NULL AND "normalized_phone" IS NOT NULL AND "normalized_phone" <> '';
              CREATE UNIQUE INDEX "leads_unique_active_domain_idx"
                ON "leads" ((COALESCE("organization_id", 1)), "normalized_domain")
                WHERE "deleted_at" IS NULL AND "normalized_domain" IS NOT NULL AND "normalized_domain" <> '';
              CREATE INDEX IF NOT EXISTS "leads_normalized_name_city_idx"
                ON "leads" ("normalized_name_city")
                WHERE "deleted_at" IS NULL AND "normalized_name_city" IS NOT NULL AND "normalized_name_city" <> '';
            `)
          );
        });
      } catch (err: any) {
        console.warn('[Leads Dedup] ensureLeadDeduplicationProtection warning:', err?.message);
      }
    })();
  }
  await leadDedupProtectionInitPromise;
}
