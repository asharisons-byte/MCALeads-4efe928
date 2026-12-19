/**
 * Email domain identities (Sprint 3, MCA-030): SPF/DKIM/DMARC setup
 * state per organisation. A domain is 'verified' only when a live DNS
 * TXT check finds all three records, or an org admin attests with an
 * evidence note (verification_method records which). No email sending
 * is wired to this table — it is setup/checklist state only.
 *
 * Every query is organisation-scoped; in-memory mirror keeps tests/dev
 * (no DB) on identical semantics. Pre-migration (0011 not applied) DB
 * access fails with a coded 503, never fabricated state.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import {
  isMissingTableOrColumnError,
  SenderStoreUnavailableError,
} from './sprint2Repository.js';

export type DomainStatus = 'unverified' | 'pending' | 'verified' | 'rejected';
export type DnsRecordStatus = 'unknown' | 'present' | 'missing' | 'attested' | 'error';
export type DomainVerificationMethod = 'dns' | 'attestation' | null;

export interface DomainIdentity {
  id: number | null;
  organizationId: number;
  domain: string;
  status: DomainStatus;
  dkimSelector: string | null;
  spfStatus: DnsRecordStatus;
  dkimStatus: DnsRecordStatus;
  dmarcStatus: DnsRecordStatus;
  spfRecord: string | null;
  dkimRecord: string | null;
  dmarcRecord: string | null;
  verificationMethod: DomainVerificationMethod;
  evidenceNote: string | null;
  attestedBy: string | null;
  attestedAt: Date | null;
  lastCheckedAt: Date | null;
  verifiedAt: Date | null;
  notes: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

const memoryDomains: DomainIdentity[] = [];
let memoryDomainSeq = 1;

function mapDomainRow(r: any): DomainIdentity {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    domain: r.domain,
    status: r.status,
    dkimSelector: r.dkim_selector ?? null,
    spfStatus: r.spf_status,
    dkimStatus: r.dkim_status,
    dmarcStatus: r.dmarc_status,
    spfRecord: r.spf_record ?? null,
    dkimRecord: r.dkim_record ?? null,
    dmarcRecord: r.dmarc_record ?? null,
    verificationMethod: r.verification_method ?? null,
    evidenceNote: r.evidence_note ?? null,
    attestedBy: r.attested_by ?? null,
    attestedAt: r.attested_at ? new Date(r.attested_at) : null,
    lastCheckedAt: r.last_checked_at ? new Date(r.last_checked_at) : null,
    verifiedAt: r.verified_at ? new Date(r.verified_at) : null,
    notes: r.notes ?? null,
    createdAt: r.created_at ? new Date(r.created_at) : null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null,
  };
}

function rethrowStoreError(err: any): never {
  if (isMissingTableOrColumnError(err)) throw new SenderStoreUnavailableError();
  throw err;
}

export async function listDomainIdentities(
  organizationId: number
): Promise<DomainIdentity[]> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT * FROM domain_identities WHERE organization_id = ${organizationId}
        ORDER BY id ASC`);
      return (res.rows || res).map(mapDomainRow);
    } catch (err: any) {
      rethrowStoreError(err);
    }
  }
  return memoryDomains
    .filter((d) => d.organizationId === organizationId)
    .map((d) => ({ ...d }));
}

export async function getDomainIdentity(
  organizationId: number,
  id: number
): Promise<DomainIdentity | null> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT * FROM domain_identities
        WHERE id = ${id} AND organization_id = ${organizationId} LIMIT 1`);
      const rows = res.rows || res;
      return rows[0] ? mapDomainRow(rows[0]) : null;
    } catch (err: any) {
      rethrowStoreError(err);
    }
  }
  const found = memoryDomains.find(
    (d) => d.id === id && d.organizationId === organizationId
  );
  return found ? { ...found } : null;
}

/** Insert only; returns null on (org, domain) conflict. */
export async function insertDomainIdentity(
  domain: DomainIdentity
): Promise<DomainIdentity | null> {
  const now = new Date();
  const normalized: DomainIdentity = {
    ...domain,
    createdAt: domain.createdAt ?? now,
    updatedAt: now,
  };
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        INSERT INTO domain_identities
          (organization_id, domain, status, dkim_selector,
           spf_status, dkim_status, dmarc_status,
           spf_record, dkim_record, dmarc_record,
           verification_method, evidence_note, attested_by, attested_at,
           last_checked_at, verified_at, notes)
        VALUES (${normalized.organizationId}, ${normalized.domain}, ${normalized.status},
                ${normalized.dkimSelector}, ${normalized.spfStatus},
                ${normalized.dkimStatus}, ${normalized.dmarcStatus},
                ${normalized.spfRecord}, ${normalized.dkimRecord}, ${normalized.dmarcRecord},
                ${normalized.verificationMethod}, ${normalized.evidenceNote},
                ${normalized.attestedBy}, ${normalized.attestedAt},
                ${normalized.lastCheckedAt}, ${normalized.verifiedAt}, ${normalized.notes})
        ON CONFLICT (organization_id, domain) DO NOTHING
        RETURNING *`);
      const rows = res.rows || res;
      return rows[0] ? mapDomainRow(rows[0]) : null;
    } catch (err: any) {
      rethrowStoreError(err);
    }
  }
  const exists = memoryDomains.some(
    (d) => d.organizationId === normalized.organizationId && d.domain === normalized.domain
  );
  if (exists) return null;
  const saved = { ...normalized, id: memoryDomainSeq++ };
  memoryDomains.push(saved);
  return { ...saved };
}

export async function updateDomainIdentity(
  organizationId: number,
  id: number,
  domain: DomainIdentity
): Promise<DomainIdentity | null> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        UPDATE domain_identities SET
          status = ${domain.status},
          dkim_selector = ${domain.dkimSelector},
          spf_status = ${domain.spfStatus},
          dkim_status = ${domain.dkimStatus},
          dmarc_status = ${domain.dmarcStatus},
          spf_record = ${domain.spfRecord},
          dkim_record = ${domain.dkimRecord},
          dmarc_record = ${domain.dmarcRecord},
          verification_method = ${domain.verificationMethod},
          evidence_note = ${domain.evidenceNote},
          attested_by = ${domain.attestedBy},
          attested_at = ${domain.attestedAt},
          last_checked_at = ${domain.lastCheckedAt},
          verified_at = ${domain.verifiedAt},
          notes = ${domain.notes},
          updated_at = now()
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING *`);
      const rows = res.rows || res;
      return rows[0] ? mapDomainRow(rows[0]) : null;
    } catch (err: any) {
      rethrowStoreError(err);
    }
  }
  const idx = memoryDomains.findIndex(
    (d) => d.id === id && d.organizationId === organizationId
  );
  if (idx < 0) return null;
  memoryDomains[idx] = { ...domain, id, organizationId, updatedAt: new Date() };
  return { ...memoryDomains[idx] };
}

export async function deleteDomainIdentity(
  organizationId: number,
  id: number
): Promise<boolean> {
  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        DELETE FROM domain_identities
        WHERE id = ${id} AND organization_id = ${organizationId}
        RETURNING id`);
      return Boolean((res.rows || res)[0]);
    } catch (err: any) {
      rethrowStoreError(err);
    }
  }
  const idx = memoryDomains.findIndex(
    (d) => d.id === id && d.organizationId === organizationId
  );
  if (idx < 0) return false;
  memoryDomains.splice(idx, 1);
  return true;
}

export function __resetMemoryDomainsForTest() {
  memoryDomains.length = 0;
  memoryDomainSeq = 1;
}
