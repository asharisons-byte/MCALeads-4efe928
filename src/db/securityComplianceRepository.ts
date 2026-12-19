/**
 * SSO/MFA + SOC 2 readiness repositories (Sprint 7 batch B,
 * MCA-057/058). Migration 0015 adds the 12 tenant tables.
 *
 * Same pattern as portalSupportRepository: every query is
 * organisation-scoped; FORCE RLS is the backstop. In-memory mirrors
 * keep tests/dev (no DB) on identical semantics. Pre-migration DB
 * access fails with a coded 503 (reads degrade at the route layer,
 * mutations fail closed) — core CRM never depends on these tables.
 *
 * Secrets: mfa_enrolments.secret_encrypted and
 * sso_configurations.client_secret_encrypted are AES-256-GCM
 * ciphertext under MCA_ENCRYPTION_MASTER_KEY (creation fails closed
 * without it; a TOTP secret must be recoverable to recompute codes,
 * so hashing is not an option). Recovery codes and device ids are
 * SHA-256 hashes only. The IdP certificate is a public certificate.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';

export class SecurityStoreUnavailableError extends Error {
  code = 'SECURITY_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'Security/compliance storage is not available yet (database migration 0015 not applied)'
  ) {
    super(message);
  }
}

export interface SsoConfiguration {
  id: number | null;
  organizationId: number;
  protocol: string;
  name: string;
  issuer: string | null;
  entityId: string | null;
  metadataUrl: string | null;
  ssoUrl: string | null;
  jwksUrl: string | null;
  authorizationEndpoint: string | null;
  tokenEndpoint: string | null;
  clientId: string | null;
  clientSecretEncrypted: string | null;
  audience: string | null;
  idpCertificate: string | null;
  attributeMapping: Record<string, string> | null;
  capturedDomains: string[];
  enforcement: string;
  isActive: boolean;
  verifiedAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SecurityPolicyRow {
  id: number | null;
  organizationId: number;
  mfaPolicy: string;
  mfaRequiredRoles: string[];
  mfaGraceDays: number;
  mfaEnforcedFrom: Date | null;
  ssoEnforcement: string;
  sessionMaxAgeMinutes: number | null;
  sessionIdleMinutes: number | null;
  ipAllowlist: string[];
  devicePolicy: string;
  auditRetentionDays: number | null;
  grandfatheredExempt: boolean;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface MfaEnrolment {
  id: number | null;
  organizationId: number;
  userId: number;
  method: string;
  label: string | null;
  secretEncrypted: string;
  status: string; // pending | active | disabled
  verifiedAt: Date | null;
  lastUsedAt: Date | null;
  lastUsedCounter: number | null;
  failedAttempts: number;
  lockedUntil: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface MfaRecoveryCode {
  id: number | null;
  organizationId: number;
  userId: number;
  enrolmentId: number | null;
  codeHash: string;
  usedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface StepUpGrant {
  id: number | null;
  organizationId: number;
  userId: number;
  method: string;
  verifiedAt: Date;
  expiresAt: Date;
  ipHash: string | null;
  userAgentHash: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface TrustedDevice {
  id: number | null;
  organizationId: number;
  userId: number;
  deviceHash: string;
  label: string | null;
  firstSeenAt: Date | null;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AccessReview {
  id: number | null;
  organizationId: number;
  title: string;
  periodLabel: string | null;
  status: string; // open | completed
  dueAt: Date | null;
  createdByUserId: number | null;
  signedOffByUserId: number | null;
  signedOffAt: Date | null;
  summary: Record<string, unknown> | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AccessReviewItem {
  id: number | null;
  organizationId: number;
  reviewId: number;
  userId: number | null;
  userEmail: string;
  role: string;
  userStatus: string;
  lastLoginAt: Date | null;
  stale: boolean;
  staleReason: string | null;
  decision: string; // pending | keep | revoke | needs_change
  decidedByUserId: number | null;
  decidedAt: Date | null;
  note: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AuditExportJob {
  id: number | null;
  organizationId: number;
  requestedByUserId: number | null;
  format: string;
  redacted: boolean;
  filters: Record<string, unknown> | null;
  rowCount: number;
  status: string;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface VulnerabilityReport {
  id: number | null;
  organizationId: number;
  source: string;
  scannedAt: Date | null;
  totalCount: number;
  criticalCount: number;
  highCount: number;
  moderateCount: number;
  lowCount: number;
  infoCount: number;
  summary: Record<string, unknown> | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface Subprocessor {
  id: number | null;
  organizationId: number;
  name: string;
  purpose: string | null;
  dataCategories: string[];
  location: string | null;
  dpaStatus: string;
  dpaUrl: string | null;
  isActive: boolean;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface ComplianceControlAttestation {
  id: number | null;
  organizationId: number;
  controlId: string;
  status: string;
  evidenceNote: string | null;
  ownerUserId: number | null;
  reviewedAt: Date | null;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic spec-driven store (mirrors portalSupportRepository)
// ---------------------------------------------------------------------------

interface TableSpec {
  table: string;
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
  numericFields: Set<string>;
}

const snake = (field: string) =>
  field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function spec(
  table: string,
  fields: string[],
  opts: { json?: string[]; dates?: string[]; bools?: string[]; numeric?: string[] } = {}
): TableSpec {
  const columns: Record<string, string> = {
    id: 'id',
    organizationId: 'organization_id',
  };
  for (const f of fields) columns[f] = snake(f);
  columns.createdAt = 'created_at';
  columns.updatedAt = 'updated_at';
  return {
    table,
    columns,
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
    numericFields: new Set(opts.numeric ?? []),
  };
}

const SPECS = {
  ssoConfigurations: spec('sso_configurations',
    ['protocol', 'name', 'issuer', 'entityId', 'metadataUrl', 'ssoUrl', 'jwksUrl',
     'authorizationEndpoint', 'tokenEndpoint', 'clientId', 'clientSecretEncrypted',
     'audience', 'idpCertificate', 'attributeMapping', 'capturedDomains',
     'enforcement', 'isActive', 'verifiedAt', 'createdByUserId'],
    { json: ['attributeMapping', 'capturedDomains'], dates: ['verifiedAt'], bools: ['isActive'] }),
  securityPolicies: spec('security_policies',
    ['mfaPolicy', 'mfaRequiredRoles', 'mfaGraceDays', 'mfaEnforcedFrom',
     'ssoEnforcement', 'sessionMaxAgeMinutes', 'sessionIdleMinutes', 'ipAllowlist',
     'devicePolicy', 'auditRetentionDays', 'grandfatheredExempt', 'updatedByUserId'],
    { json: ['mfaRequiredRoles', 'ipAllowlist'], dates: ['mfaEnforcedFrom'], bools: ['grandfatheredExempt'] }),
  mfaEnrolments: spec('mfa_enrolments',
    ['userId', 'method', 'label', 'secretEncrypted', 'status', 'verifiedAt',
     'lastUsedAt', 'lastUsedCounter', 'failedAttempts', 'lockedUntil'],
    { dates: ['verifiedAt', 'lastUsedAt', 'lockedUntil'] }),
  mfaRecoveryCodes: spec('mfa_recovery_codes',
    ['userId', 'enrolmentId', 'codeHash', 'usedAt'],
    { dates: ['usedAt'] }),
  stepUpGrants: spec('security_step_up_grants',
    ['userId', 'method', 'verifiedAt', 'expiresAt', 'ipHash', 'userAgentHash'],
    { dates: ['verifiedAt', 'expiresAt'] }),
  trustedDevices: spec('trusted_devices',
    ['userId', 'deviceHash', 'label', 'firstSeenAt', 'lastSeenAt', 'revokedAt'],
    { dates: ['firstSeenAt', 'lastSeenAt', 'revokedAt'] }),
  accessReviews: spec('access_reviews',
    ['title', 'periodLabel', 'status', 'dueAt', 'createdByUserId',
     'signedOffByUserId', 'signedOffAt', 'summary'],
    { json: ['summary'], dates: ['dueAt', 'signedOffAt'] }),
  accessReviewItems: spec('access_review_items',
    ['reviewId', 'userId', 'userEmail', 'role', 'userStatus', 'lastLoginAt',
     'stale', 'staleReason', 'decision', 'decidedByUserId', 'decidedAt', 'note'],
    { dates: ['lastLoginAt', 'decidedAt'], bools: ['stale'] }),
  auditExportJobs: spec('audit_export_jobs',
    ['requestedByUserId', 'format', 'redacted', 'filters', 'rowCount', 'status', 'completedAt'],
    { json: ['filters'], dates: ['completedAt'], bools: ['redacted'] }),
  vulnerabilityReports: spec('vulnerability_reports',
    ['source', 'scannedAt', 'totalCount', 'criticalCount', 'highCount',
     'moderateCount', 'lowCount', 'infoCount', 'summary', 'createdByUserId'],
    { json: ['summary'], dates: ['scannedAt'] }),
  subprocessors: spec('subprocessors',
    ['name', 'purpose', 'dataCategories', 'location', 'dpaStatus', 'dpaUrl',
     'isActive', 'createdByUserId'],
    { json: ['dataCategories'], bools: ['isActive'] }),
  complianceControlAttestations: spec('compliance_control_attestations',
    ['controlId', 'status', 'evidenceNote', 'ownerUserId', 'reviewedAt', 'updatedByUserId'],
    { dates: ['reviewedAt'] }),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  ssoConfigurations: [], securityPolicies: [], mfaEnrolments: [],
  mfaRecoveryCodes: [], stepUpGrants: [], trustedDevices: [],
  accessReviews: [], accessReviewItems: [], auditExportJobs: [],
  vulnerabilityReports: [], subprocessors: [], complianceControlAttestations: [],
};
const memorySeq: Record<TableName, number> = {
  ssoConfigurations: 1, securityPolicies: 1, mfaEnrolments: 1,
  mfaRecoveryCodes: 1, stepUpGrants: 1, trustedDevices: 1,
  accessReviews: 1, accessReviewItems: 1, auditExportJobs: 1,
  vulnerabilityReports: 1, subprocessors: 1, complianceControlAttestations: 1,
};

export function __resetMemorySecurityComplianceForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new SecurityStoreUnavailableError();
  }
  throw err;
}
function mapRow(table: TableName, row: any): any {
  const s = SPECS[table];
  const out: any = {};
  for (const [field, column] of Object.entries(s.columns)) {
    let v = row[column];
    if (v === undefined) v = null;
    if (s.dateFields.has(field)) v = v ? new Date(v) : null;
    else if (field === 'id' || field === 'organizationId') v = v == null ? null : Number(v);
    else if (s.numericFields.has(field)) v = v == null ? null : Number(v);
    else if (s.boolFields.has(field)) v = Boolean(v);
    else if (typeof v === 'string' && /^-?\d+$/.test(v) && column.endsWith('_id')) v = Number(v);
    out[field] = v;
  }
  return out;
}

function param(table: TableName, field: string, value: unknown) {
  const s = SPECS[table];
  if (value === undefined) value = null;
  if (s.jsonFields.has(field)) {
    return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
  }
  return sql`${value as any}`;
}

function clone<T>(v: T): T {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function memoryClone(row: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? new Date(v) : clone(v);
  }
  return out;
}

/** organizationId=null is service-context only (auth lookups). */
async function listRows<T>(
  table: TableName,
  organizationId: number | null,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses: any[] = [];
      if (organizationId != null) {
        clauses.push(sql`"organization_id" = ${organizationId}`);
      }
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const whereSql = clauses.length
        ? sql` WHERE ${sql.join(clauses, sql` AND `)}`
        : sql``;
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)}${whereSql} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        (organizationId == null || r.organizationId === organizationId) &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) => a.id - b.id)
    .map(memoryClone);
}

async function getRow<T>(table: TableName, organizationId: number, id: number): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

async function insertRow<T extends { id: number | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now, updatedAt: now };
  const fields = Object.keys(s.columns).filter(
    (f) => f !== 'id' && normalized[f] !== undefined
  );

  if (isDbConfigured && db) {
    try {
      const cols = fields.map((f) => sql.raw(`"${s.columns[f]}"`));
      const vals = fields.map((f) => param(table, f, normalized[f]));
      let conflict = sql``;
      if (opts.conflictFields?.length) {
        const target = opts.conflictFields.map((f) => sql.raw(`"${s.columns[f]}"`));
        if (opts.conflictMode === 'update') {
          const sets = fields
            .filter((f) => !opts.conflictFields!.includes(f) && f !== 'createdAt')
            .map((f) => sql`${sql.raw(`"${s.columns[f]}"`)} = EXCLUDED.${sql.raw(`"${s.columns[f]}"`)}`);
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO UPDATE SET ${sql.join(sets, sql`, `)}`;
        } else {
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO NOTHING`;
        }
      }
      const res: any = await db.execute(
        sql`INSERT INTO ${sql.raw(`"${s.table}"`)} (${sql.join(cols, sql`, `)})
            VALUES (${sql.join(vals, sql`, `)})${conflict} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }

  if (opts.conflictFields?.length) {
    const existing = memory[table].find((r) =>
      opts.conflictFields!.every((f) => r[f] === normalized[f])
    );
    if (existing) {
      if (opts.conflictMode !== 'update') return null;
      for (const f of fields) {
        if (!opts.conflictFields.includes(f) && f !== 'createdAt') {
          existing[f] = normalized[f] instanceof Date ? new Date(normalized[f]) : clone(normalized[f]);
        }
      }
      return memoryClone(existing);
    }
  }
  const saved = { ...normalized, id: normalized.id ?? memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number,
  patch: Record<string, unknown>
): Promise<T | null> {
  const s = SPECS[table];
  const fields = Object.keys(patch).filter(
    (f) => f !== 'id' && f !== 'organizationId' && s.columns[f]
  );
  if (isDbConfigured && db) {
    try {
      const sets = fields.map(
        (f) => sql`${sql.raw(`"${s.columns[f]}"`)} = ${param(table, f, patch[f])}`
      );
      sets.push(sql`"updated_at" = now()`);
      const res: any = await db.execute(
        sql`UPDATE ${sql.raw(`"${s.table}"`)} SET ${sql.join(sets, sql`, `)}
            WHERE "id" = ${id} AND "organization_id" = ${organizationId} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const row = memory[table].find((r) => r.id === id && r.organizationId === organizationId);
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  row.updatedAt = new Date();
  return memoryClone(row);
}



// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped)
// ---------------------------------------------------------------------------

export const listSsoConfigurations = (org: number) => listRows<SsoConfiguration>('ssoConfigurations', org);
export const getSsoConfiguration = (org: number, id: number) => getRow<SsoConfiguration>('ssoConfigurations', org, id);
export const insertSsoConfiguration = (r: SsoConfiguration) => insertRow('ssoConfigurations', r);
export const updateSsoConfiguration = (org: number, id: number, patch: Partial<SsoConfiguration>) =>
  updateRow<SsoConfiguration>('ssoConfigurations', org, id, patch as any);

export const listSecurityPolicies = (org: number) => listRows<SecurityPolicyRow>('securityPolicies', org);
export const upsertSecurityPolicy = (r: SecurityPolicyRow) =>
  insertRow('securityPolicies', r, { conflictFields: ['organizationId'], conflictMode: 'update' });

export const listMfaEnrolments = (org: number) => listRows<MfaEnrolment>('mfaEnrolments', org);
export const insertMfaEnrolment = (r: MfaEnrolment) =>
  insertRow('mfaEnrolments', r, { conflictFields: ['organizationId', 'userId', 'method'], conflictMode: 'update' });
export const updateMfaEnrolment = (org: number, id: number, patch: Partial<MfaEnrolment>) =>
  updateRow<MfaEnrolment>('mfaEnrolments', org, id, patch as any);

export const listMfaRecoveryCodes = (org: number) => listRows<MfaRecoveryCode>('mfaRecoveryCodes', org);
export const insertMfaRecoveryCode = (r: MfaRecoveryCode) => insertRow('mfaRecoveryCodes', r);
export const updateMfaRecoveryCode = (org: number, id: number, patch: Partial<MfaRecoveryCode>) =>
  updateRow<MfaRecoveryCode>('mfaRecoveryCodes', org, id, patch as any);
export async function deleteMfaRecoveryCodesForUser(org: number, userId: number): Promise<void> {
  if (isDbConfigured && db) {
    try {
      await db.execute(sql`DELETE FROM "mfa_recovery_codes" WHERE "organization_id" = ${org} AND "user_id" = ${userId}`);
      return;
    } catch (err: any) { rethrow(err); }
  }
  memory.mfaRecoveryCodes = memory.mfaRecoveryCodes.filter(
    (r) => !(r.organizationId === org && r.userId === userId)
  );
}

export const listStepUpGrants = (org: number) => listRows<StepUpGrant>('stepUpGrants', org);
export const insertStepUpGrant = (r: StepUpGrant) => insertRow('stepUpGrants', r);

export const listTrustedDevices = (org: number) => listRows<TrustedDevice>('trustedDevices', org);
export const insertTrustedDevice = (r: TrustedDevice) =>
  insertRow('trustedDevices', r, { conflictFields: ['organizationId', 'userId', 'deviceHash'], conflictMode: 'update' });
export const updateTrustedDevice = (org: number, id: number, patch: Partial<TrustedDevice>) =>
  updateRow<TrustedDevice>('trustedDevices', org, id, patch as any);

export const listAccessReviews = (org: number) => listRows<AccessReview>('accessReviews', org);
export const getAccessReview = (org: number, id: number) => getRow<AccessReview>('accessReviews', org, id);
export const insertAccessReview = (r: AccessReview) => insertRow('accessReviews', r);
export const updateAccessReview = (org: number, id: number, patch: Partial<AccessReview>) =>
  updateRow<AccessReview>('accessReviews', org, id, patch as any);

export const listAccessReviewItems = (org: number) => listRows<AccessReviewItem>('accessReviewItems', org);
export const insertAccessReviewItem = (r: AccessReviewItem) => insertRow('accessReviewItems', r);
export const updateAccessReviewItem = (org: number, id: number, patch: Partial<AccessReviewItem>) =>
  updateRow<AccessReviewItem>('accessReviewItems', org, id, patch as any);

export const listAuditExportJobs = (org: number) => listRows<AuditExportJob>('auditExportJobs', org);
export const insertAuditExportJob = (r: AuditExportJob) => insertRow('auditExportJobs', r);

export const listVulnerabilityReports = (org: number) => listRows<VulnerabilityReport>('vulnerabilityReports', org);
export const insertVulnerabilityReport = (r: VulnerabilityReport) => insertRow('vulnerabilityReports', r);

export const listSubprocessors = (org: number) => listRows<Subprocessor>('subprocessors', org);
export const insertSubprocessor = (r: Subprocessor) =>
  insertRow('subprocessors', r, { conflictFields: ['organizationId', 'name'], conflictMode: 'update' });
export const updateSubprocessor = (org: number, id: number, patch: Partial<Subprocessor>) =>
  updateRow<Subprocessor>('subprocessors', org, id, patch as any);

export const listControlAttestations = (org: number) =>
  listRows<ComplianceControlAttestation>('complianceControlAttestations', org);
export const upsertControlAttestation = (r: ComplianceControlAttestation) =>
  insertRow('complianceControlAttestations', r, {
    conflictFields: ['organizationId', 'controlId'], conflictMode: 'update',
  });

/**
 * Org member snapshot for access reviews. Reads the existing users
 * table (not a 0015 table). No DB (tests/dev) returns an empty list
 * labelled by the caller — never fabricated members.
 */
export async function listOrgUsersSnapshot(organizationId: number): Promise<Array<{
  userId: number; email: string; role: string; status: string; lastLoginAt: Date | null;
}>> {
  if (!(isDbConfigured && db)) return [];
  const res: any = await db.execute(sql`
    SELECT id, email, role, status, last_login_at FROM users
    WHERE organization_id = ${organizationId} ORDER BY id ASC`);
  return (res.rows || res).map((r: any) => ({
    userId: Number(r.id),
    email: String(r.email || ''),
    role: String(r.role || ''),
    status: String(r.status || ''),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at) : null,
  }));
}
