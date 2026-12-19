/**
 * Single-lead read (Sprint 7 batch C, MCA-059): extracted verbatim
 * from repository.ts so dashboard/activity queries can resolve a lead
 * without a circular import. repository.ts re-exports it.
 */
import { eq } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import * as schema from './schema.js';
import { inMemoryLeads } from './repositoryState.js';
import { isSafePgInt } from './repositoryShared.js';
import { ensureLeadsYelpUrlColumn } from './leadDedupSchema.js';

export async function getDbLeadById(leadIdentifier: string | number) {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  if (isDbConfigured) {
    try {
      await ensureLeadsYelpUrlColumn();

      // Try by ID (numeric safe 32-bit PostgreSQL integer)
      const idNum = Number(leadIdentifier);
      const isNumeric = isSafePgInt(leadIdentifier);

      if (isNumeric) {
        const rowsById = await db
          .select()
          .from(schema.leads)
          .where(eq(schema.leads.id, idNum))
          .limit(1);
        if (rowsById[0]) return rowsById[0];
      }

      // If not found, try by leadId (string)
      const rowsByLeadId = await db
        .select()
        .from(schema.leads)
        .where(eq(schema.leads.leadId, String(leadIdentifier)))
        .limit(1);
      if (rowsByLeadId[0]) return rowsByLeadId[0];
    } catch (error: any) {
      console.warn('getDbLeadById DB query failed, falling back to memory store:', error?.message);
    }
  }

  // Resilient In-Memory Fallback
  const idNum = Number(leadIdentifier);
  const found = inMemoryLeads.find(
    (l) => {
      const match = (isSafePgInt(leadIdentifier) && l.id === idNum) || String(l.leadId) === String(leadIdentifier);
      return match;
    }
  );
  
  if (!found) {
    console.log('[DEBUG] getDbLeadById: Lead not found in memory for identifier:', leadIdentifier, 'Type:', typeof leadIdentifier);
    console.log('[DEBUG] Memory store leads:', inMemoryLeads.map(l => ({ id: l.id, leadId: l.leadId })));
  }

  return found || null;
}
