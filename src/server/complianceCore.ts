/**
 * SOC 2 readiness + pen-test readiness primitives (Sprint 7 batch B,
 * MCA-058) — pure functions/data, no DB imports.
 *
 * Honesty rules:
 * - This is READINESS, not certification. No control here claims a
 *   SOC 2 report exists, and no external penetration test is claimed.
 *   Every control carries an honest status (implemented / partial /
 *   planned) and evidence pointers to code/tests in this repo.
 * - Vulnerability data comes only from an operator-supplied
 *   `npm audit --json` report (CI or local run). With no report
 *   imported the state is "scan not run", never "no vulnerabilities".
 * - Audit export redaction is a copy-level transform; stored audit
 *   rows are never mutated. CSV cells are formula-injection safe.
 */
import { SecurityError, securityBad } from './securityCore.js';
import { DEFAULT_PII_POLICY, maskValue, redactText } from './piiRedactionCore.js';

export type ControlStatus = 'implemented' | 'partial' | 'planned';

export interface Soc2Control {
  id: string;
  criteria: string; // e.g. CC6.1, A1.2, C1.1
  title: string;
  description: string;
  status: ControlStatus;
  evidence: string[];
}

/**
 * Controls inventory mapped to SOC 2 Trust Services Criteria
 * (Security CC, Availability A, Confidentiality C). Statuses reflect
 * this codebase at Sprint 7 batch B; org attestations can record a
 * reviewed status/evidence note but cannot rewrite this baseline.
 */
export const SOC2_CONTROLS: Soc2Control[] = [
  { id: 'CC1.1', criteria: 'CC1.1', title: 'Integrity & ethical values / code of conduct', description: 'Documented engineering honesty rules: fail-closed features, no fabricated provider results, simulated vs live-tested labelling.', status: 'partial', evidence: ['SPRINT-7-NOTES.md', 'src/server/securityCore.ts (honesty rules header)'] },
  { id: 'CC1.2', criteria: 'CC1.2', title: 'Board / management oversight', description: 'Owner-approved production merge gate for every sprint; migrations are director-only with typed confirmation.', status: 'partial', evidence: ['src/routes/migrationRoutes.ts', 'src/utils/permissions.ts (migrations.manage)'] },
  { id: 'CC2.1', criteria: 'CC2.1', title: 'Relevant, quality information', description: 'Audit log records who/what/when/outcome for sensitive actions incl. denials; audit export is org-scoped and permission-gated.', status: 'implemented', evidence: ['src/server/auditLog.ts', 'src/routes/securityComplianceRoutes.ts (audit export)'] },
  { id: 'CC2.2', criteria: 'CC2.2', title: 'Internal communication of responsibilities', description: 'Permission matrix is code, shared server+client, with labelled permissions per role.', status: 'implemented', evidence: ['src/utils/permissions.ts', 'tests/team-permissions.test.ts'] },
  { id: 'CC2.3', criteria: 'CC2.3', title: 'External communication / subprocessor transparency', description: 'Subprocessor register + DPA status page; default entries are labelled operator-to-confirm.', status: 'partial', evidence: ['src/server/complianceCore.ts (DEFAULT_SUBPROCESSORS)', 'Security & Compliance UI (subprocessors)'] },
  { id: 'CC3.1', criteria: 'CC3.1', title: 'Risk assessment objectives', description: 'Per-sprint audit + readiness rating before repair work; residual risks recorded in sprint notes.', status: 'partial', evidence: ['SPRINT-7-NOTES.md', 'SPRINT-6-NOTES.md'] },
  { id: 'CC3.2', criteria: 'CC3.2', title: 'Risk identification & analysis', description: 'Threats tracked per feature: tenant isolation, consent gate, fail-closed billing/AI, secret handling.', status: 'partial', evidence: ['tests/tenant-isolation.test.ts', 'tests/consent-gate.test.ts'] },
  { id: 'CC3.4', criteria: 'CC3.4', title: 'Fraud / abuse risk', description: 'Rate limiting, quiet hours, send caps, consent gate and sender registry damp abuse; AI results never fabricated.', status: 'implemented', evidence: ['src/middleware/security.ts', 'src/server/complianceGate.ts', 'tests/ai-call-truthfulness.test.ts'] },
  { id: 'CC4.1', criteria: 'CC4.1', title: 'Ongoing / separate evaluations', description: 'Full test suite + lint + build per batch; internal security test suite (authz/isolation/injection/XSS/headers/rate limits).', status: 'implemented', evidence: ['tests/security-internal.test.ts', 'package.json (test/lint/build scripts)'] },
  { id: 'CC4.2', criteria: 'CC4.2', title: 'Deficiency communication & remediation', description: 'Residuals sections in sprint notes; migration warnings surfaced, never silent.', status: 'partial', evidence: ['SPRINT-7-NOTES.md', 'src/server/migrationRunner.ts (MCA_MIGRATION_WARNING)'] },
  { id: 'CC5.1', criteria: 'CC5.1', title: 'Control activities selection', description: 'RBAC permission gates, RLS tenant isolation, encryption at rest for recoverable secrets, hashed one-time secrets.', status: 'implemented', evidence: ['src/middleware/auth.ts (requirePermission)', 'src/server/publicApiCrypto.ts', 'drizzle/0015_sprint7_security_compliance.sql (FORCE RLS)'] },
  { id: 'CC5.2', criteria: 'CC5.2', title: 'Technology general controls', description: 'Security headers (CSP/HSTS/nosniff/frame), rate limits, idempotent additive migrations with advisory lock.', status: 'implemented', evidence: ['src/middleware/security.ts', 'src/server/migrationRunner.ts'] },
  { id: 'CC5.3', criteria: 'CC5.3', title: 'Policies & procedures deployment', description: 'Per-org security policy (MFA/SSO/session/IP/device/audit retention) enforced server-side, audited on change.', status: 'implemented', evidence: ['src/server/securityCore.ts', 'src/routes/securityComplianceRoutes.ts'] },
  { id: 'CC6.1', criteria: 'CC6.1', title: 'Logical access security', description: 'Firebase ID-token verification (issuer/audience/JWKS), invite-only active-user gate, org assignment required, fail-closed when unconfigured.', status: 'implemented', evidence: ['src/middleware/auth.ts', 'tests/security-auth-rbac.test.ts'] },
  { id: 'CC6.1-MFA', criteria: 'CC6.1', title: 'Multi-factor authentication', description: 'TOTP enrolment/verify (RFC 6238), hashed one-time recovery codes, per-org/role MFA policy with grace + grandfather exemption, step-up gate on sensitive actions.', status: 'implemented', evidence: ['src/server/securityCore.ts', 'tests/sprint7-batch-b.test.ts'] },
  { id: 'CC6.1-SSO', criteria: 'CC6.1', title: 'SSO (SAML / OIDC)', description: 'Config-driven SAML + OIDC, domain capture, enforcement policy. OIDC ID tokens verified via JWKS; SAML assertions are NOT accepted until an XMLDSig verifier is wired (fail-closed seam).', status: 'partial', evidence: ['src/server/securityCore.ts (validateSamlAssertion / verifyOidcIdToken)'] },
  { id: 'CC6.2', criteria: 'CC6.2', title: 'User provisioning / deprovisioning', description: 'Invite-only provisioning, team roles, soft-deactivate on removal (status suspended blocks access), access reviews with stale-access report + sign-off.', status: 'implemented', evidence: ['src/server/teamService.ts', 'src/routes/securityComplianceRoutes.ts (access reviews)'] },
  { id: 'CC6.3', criteria: 'CC6.3', title: 'Role-based access / least privilege', description: 'Permission matrix per canonical role; unknown roles get no permissions; director-only migrations/security policy.', status: 'implemented', evidence: ['src/utils/permissions.ts', 'tests/team-permissions.test.ts'] },
  { id: 'CC6.6', criteria: 'CC6.6', title: 'Boundary protection', description: 'CSP/frame-ancestors, HSTS, IP allowlist + trusted-device policy controls, public API keys hashed + scoped + rate-limited.', status: 'partial', evidence: ['src/middleware/security.ts', 'src/server/securityCore.ts (ipAllowed)', 'src/server/publicApiService.ts'] },
  { id: 'CC6.7', criteria: 'CC6.7', title: 'Data transmission / movement restriction', description: 'HTTPS-only IdP/connector URLs, webhook HMAC signing, PII redaction policy for logs/exports/prompts, audit export redaction option.', status: 'implemented', evidence: ['src/server/piiRedactionCore.ts', 'src/server/complianceCore.ts (redactAuditEntry)'] },
  { id: 'CC6.8', criteria: 'CC6.8', title: 'Malicious software / vulnerability management', description: 'npm audit report import + severity summary; honest "scan not run" state. No automated scanner is wired in production yet.', status: 'partial', evidence: ['src/server/complianceCore.ts (parseNpmAuditReport)', 'Security & Compliance UI (vulnerabilities)'] },
  { id: 'CC7.1', criteria: 'CC7.1', title: 'Detection of vulnerabilities / configuration change', description: 'Dependency scan reporting seam (above) + audited config changes (SSO/MFA/policy/connectors).', status: 'partial', evidence: ['src/server/auditLog.ts', 'tests/sprint7-batch-b.test.ts'] },
  { id: 'CC7.2', criteria: 'CC7.2', title: 'Anomaly / security event monitoring', description: 'Audit log incl. denied permission/MFA/SSO attempts; rate-limit warnings logged. No SIEM/alerting integration yet.', status: 'partial', evidence: ['src/middleware/auth.ts (permission.denied audit)', 'src/middleware/security.ts'] },
  { id: 'CC7.3', criteria: 'CC7.3', title: 'Incident evaluation', description: 'Honest unknown/failed states for sends/calls/deliveries (never blind retry); operator runbooks in sprint notes.', status: 'partial', evidence: ['src/lib/queueStatus.ts', 'SPRINT-7-NOTES.md'] },
  { id: 'CC7.4', criteria: 'CC7.4', title: 'Incident response / recovery', description: 'Durable queues resume after restart; idempotent migrations resumable; director MFA recovery path documented. Formal IR plan not yet written.', status: 'partial', evidence: ['src/server/jobQueue.ts', 'SPRINT-7-NOTES.md (director recovery)'] },
  { id: 'CC8.1', criteria: 'CC8.1', title: 'Change management', description: 'Branch sprints, staging separation, production merge gate, additive idempotent migrations via audited runner, tests+lint+build per batch.', status: 'implemented', evidence: ['src/server/migrationRunner.ts', 'tests/migration-runner.test.ts'] },
  { id: 'CC9.1', criteria: 'CC9.1', title: 'Risk mitigation / vendor management', description: 'Subprocessor register with DPA status tracking; provider features fail closed when unconfigured (no fallback identity).', status: 'partial', evidence: ['src/server/complianceCore.ts (DEFAULT_SUBPROCESSORS)', '.env.example'] },
  { id: 'CC9.2', criteria: 'CC9.2', title: 'Vendor / partner risk assessment', description: 'Register records purpose/data categories/location per subprocessor; periodic reassessment is an operator process, not automated.', status: 'planned', evidence: ['Security & Compliance UI (subprocessors)'] },
  { id: 'A1.1', criteria: 'A1.1', title: 'Capacity / availability commitments', description: 'Durable queue + honest queue states; status page reports provider configuration honestly. No SLA is published.', status: 'partial', evidence: ['src/server/jobQueue.ts', 'src/components/HelpSupportView.tsx'] },
  { id: 'A1.2', criteria: 'A1.2', title: 'Backup / recovery', description: 'Pre-migration database backup branch is an operator step in the runbook; automated backup verification is not in-app.', status: 'planned', evidence: ['SPRINT-7-NOTES.md (migration runbook)'] },
  { id: 'A1.3', criteria: 'A1.3', title: 'Recovery testing', description: 'Migration resumability tested with mocked executors; full restore drill not yet performed/documented.', status: 'planned', evidence: ['tests/migration-runner.test.ts'] },
  { id: 'C1.1', criteria: 'C1.1', title: 'Confidential information identification & protection', description: 'PII redaction policy, hashed API keys/recovery codes, AES-256-GCM for recoverable secrets, recordings stay at Telnyx (metadata only).', status: 'implemented', evidence: ['src/server/piiRedactionCore.ts', 'src/server/publicApiCrypto.ts'] },
  { id: 'C1.2', criteria: 'C1.2', title: 'Confidential information disposal / retention', description: 'Audit retention policy config (30-day floor) + export; automated purge job is not built — retention is recorded and reported, deletion stays an operator action.', status: 'partial', evidence: ['src/server/securityCore.ts (auditRetentionDays)', 'SPRINT-7-NOTES.md'] },
];

export function controlsSummary(controls: Soc2Control[] = SOC2_CONTROLS) {
  const byStatus: Record<ControlStatus, number> = { implemented: 0, partial: 0, planned: 0 };
  for (const c of controls) byStatus[c.status] += 1;
  return { total: controls.length, byStatus, certification: 'none — readiness only, no SOC 2 report exists' };
}

// ---------------------------------------------------------------------------
// Pen-test readiness checklist (internal; NOT an external pen test)
// ---------------------------------------------------------------------------

export interface PenTestChecklistItem {
  id: string;
  area: string;
  check: string;
  status: 'ready' | 'partial' | 'not_ready';
  evidence: string;
}

export const PEN_TEST_CHECKLIST: PenTestChecklistItem[] = [
  { id: 'PT-01', area: 'Scope', check: 'Scope, rules of engagement and test accounts (per role + second tenant) prepared for an external tester', status: 'partial', evidence: 'Tenant-isolation + RBAC tests exist; external engagement not booked' },
  { id: 'PT-02', area: 'AuthN', check: 'Token verification: forged/expired/wrong-issuer/wrong-audience tokens rejected', status: 'ready', evidence: 'tests/security-auth-rbac.test.ts, tests/security-internal.test.ts' },
  { id: 'PT-03', area: 'AuthN', check: 'MFA: TOTP replay, drift window, recovery-code single use, lockout after failures', status: 'ready', evidence: 'tests/sprint7-batch-b.test.ts' },
  { id: 'PT-04', area: 'AuthN', check: 'SSO: unsigned/wrong-issuer/wrong-audience/expired SAML rejected; OIDC nonce + JWKS verification', status: 'partial', evidence: 'SAML signature verifier seam fail-closed until XMLDSig lib wired' },
  { id: 'PT-05', area: 'AuthZ', check: 'Cross-tenant IDOR on every org-scoped resource; permission denials audited', status: 'ready', evidence: 'tests/tenant-isolation.test.ts, tests/security-internal.test.ts' },
  { id: 'PT-06', area: 'Injection', check: 'SQL injection via search/filter/export params; CSV formula injection in exports', status: 'ready', evidence: 'Parameterised queries; csvCell formula guard + tests' },
  { id: 'PT-07', area: 'XSS', check: 'Stored/reflected XSS in lead fields, SMS bodies, audit export, SP metadata', status: 'partial', evidence: 'React escaping + CSP; xmlEscape tests; no browser harness' },
  { id: 'PT-08', area: 'Headers', check: 'CSP, HSTS, X-Content-Type-Options, frame-ancestors, Referrer-Policy present', status: 'ready', evidence: 'src/middleware/security.ts + tests/security-internal.test.ts' },
  { id: 'PT-09', area: 'Rate limiting', check: 'Auth/invite/portal/MFA/SSO endpoints rate-limited; 429 shape stable', status: 'ready', evidence: 'src/middleware/security.ts, security routes limiter' },
  { id: 'PT-10', area: 'Secrets', check: 'No secrets in repo/logs/API responses; hashed one-time secrets; encrypted recoverable secrets', status: 'ready', evidence: 'src/server/publicApiCrypto.ts; .env.example names only' },
  { id: 'PT-11', area: 'Webhooks', check: 'Provider webhook signature verification + replay handling (Telnyx/Stripe)', status: 'ready', evidence: 'tests/telnyx-webhooks-security.test.ts, tests/billing-stripe.test.ts' },
  { id: 'PT-12', area: 'Dependencies', check: 'npm audit clean or triaged; report imported into compliance area', status: 'partial', evidence: 'Import seam built; operator must run + import the scan' },
  { id: 'PT-13', area: 'External test', check: 'Independent external penetration test performed and report received', status: 'not_ready', evidence: 'NOT performed — readiness only, no external pen test is claimed' },
];

// ---------------------------------------------------------------------------
// Subprocessor register defaults (operator must confirm DPA status)
// ---------------------------------------------------------------------------

export interface SubprocessorDefault {
  name: string;
  purpose: string;
  dataCategories: string[];
  location: string;
  dpaStatus: 'unknown' | 'signed' | 'not_required' | 'pending';
}

export const DEFAULT_SUBPROCESSORS: SubprocessorDefault[] = [
  { name: 'Neon (PostgreSQL)', purpose: 'Primary database hosting', dataCategories: ['leads', 'messages', 'audit logs', 'account data'], location: 'Operator-selected region', dpaStatus: 'unknown' },
  { name: 'Vercel', purpose: 'Application hosting / serverless functions', dataCategories: ['request metadata', 'application logs'], location: 'Operator-selected region', dpaStatus: 'unknown' },
  { name: 'Google Firebase Auth', purpose: 'User authentication (ID tokens)', dataCategories: ['email', 'display name', 'auth identifiers'], location: 'Google Cloud (global)', dpaStatus: 'unknown' },
  { name: 'Telnyx', purpose: 'SMS / voice / WebRTC; call recordings stay at Telnyx', dataCategories: ['phone numbers', 'message bodies', 'call metadata', 'recordings'], location: 'Telnyx infrastructure', dpaStatus: 'unknown' },
  { name: 'Stripe', purpose: 'Billing (hosted checkout/portal; no card data in app)', dataCategories: ['billing contact', 'subscription state'], location: 'Stripe infrastructure', dpaStatus: 'unknown' },
  { name: 'Google Gemini', purpose: 'Optional AI categorisation/drafts when configured', dataCategories: ['redacted prompt content only, per PII policy'], location: 'Google Cloud (global)', dpaStatus: 'unknown' },
];

// ---------------------------------------------------------------------------
// npm audit report parsing (operator-supplied; honest not-run state)
// ---------------------------------------------------------------------------

export interface VulnSummary {
  source: 'npm_audit';
  total: number;
  critical: number;
  high: number;
  moderate: number;
  low: number;
  info: number;
  packages: Array<{ name: string; severity: string; via: string[]; fixAvailable: boolean }>;
}

/** Parse `npm audit --json` (auditReportVersion 2). Throws on junk. */
export function parseNpmAuditReport(input: unknown): VulnSummary {
  const report: any = typeof input === 'string' ? safeJson(input) : input;
  if (!report || typeof report !== 'object') {
    throw securityBad('Vulnerability report must be npm audit JSON', 'VULN_REPORT_INVALID');
  }
  const vulns = report.vulnerabilities;
  const metadata = report.metadata?.vulnerabilities;
  if (!vulns || typeof vulns !== 'object' || !metadata || typeof metadata !== 'object') {
    throw securityBad(
      'Report does not look like `npm audit --json` output (missing vulnerabilities/metadata)',
      'VULN_REPORT_INVALID'
    );
  }
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);
  const packages = Object.entries<any>(vulns)
    .map(([name, v]) => ({
      name,
      severity: String(v?.severity || 'unknown'),
      via: (Array.isArray(v?.via) ? v.via : [])
        .map((via: any) => (typeof via === 'string' ? via : String(via?.title || via?.name || '')))
        .filter(Boolean)
        .slice(0, 5),
      fixAvailable: Boolean(v?.fixAvailable),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 500);
  return {
    source: 'npm_audit',
    total: num(metadata.total),
    critical: num(metadata.critical),
    high: num(metadata.high),
    moderate: num(metadata.moderate),
    low: num(metadata.low),
    info: num(metadata.info),
    packages,
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw securityBad('Vulnerability report is not valid JSON', 'VULN_REPORT_INVALID');
  }
}

// ---------------------------------------------------------------------------
// Audit export: redaction + CSV/JSON rendering
// ---------------------------------------------------------------------------

export interface AuditExportEntry {
  id: number;
  organizationId: number;
  userId: number | null;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: string;
  reason: string | null;
  ip: string | null;
  userAgent: string | null;
  previousData?: unknown;
  newData?: unknown;
  createdAt: string;
}

function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value, { ...DEFAULT_PII_POLICY, fields: ['email', 'phone'], maskStyle: 'full' });
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /email|phone|token|secret|password|ip/i.test(k) && typeof v === 'string'
        ? maskValue(v, /email/i.test(k) ? 'email' : 'phone', 'full')
        : scrubValue(v);
    }
    return out;
  }
  return value;
}

/** Copy-level redaction for export; the stored row is untouched. */
export function redactAuditEntry(entry: AuditExportEntry): AuditExportEntry {
  return {
    ...entry,
    actorEmail: entry.actorEmail ? maskValue(entry.actorEmail, 'email', 'partial') : null,
    ip: entry.ip ? '[redacted:ip]' : null,
    userAgent: entry.userAgent ? '[redacted:user-agent]' : null,
    previousData: entry.previousData === undefined ? undefined : scrubValue(entry.previousData),
    newData: entry.newData === undefined ? undefined : scrubValue(entry.newData),
  };
}

/** CSV cell with quoting + spreadsheet formula-injection guard. */
export function csvCell(value: unknown): string {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export const AUDIT_EXPORT_COLUMNS = [
  'id', 'createdAt', 'organizationId', 'userId', 'actorEmail', 'actorRole',
  'action', 'resourceType', 'resourceId', 'outcome', 'reason', 'ip', 'userAgent',
] as const;

export function auditEntriesToCsv(entries: AuditExportEntry[]): string {
  const lines = [AUDIT_EXPORT_COLUMNS.join(',')];
  for (const entry of entries) {
    lines.push(AUDIT_EXPORT_COLUMNS.map((col) => csvCell((entry as any)[col])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// Access review: stale-access computation
// ---------------------------------------------------------------------------

export interface OrgUserSnapshot {
  userId: number;
  email: string;
  role: string;
  status: string;
  lastLoginAt: string | null;
}

export function staleAccessReport(
  users: OrgUserSnapshot[],
  opts: { staleAfterDays?: number; now?: Date } = {}
): Array<OrgUserSnapshot & { stale: boolean; staleReason: string | null; daysSinceLogin: number | null }> {
  const now = opts.now || new Date();
  const threshold = opts.staleAfterDays ?? 90;
  return users.map((user) => {
    if (String(user.status).toLowerCase() !== 'active') {
      return { ...user, stale: false, staleReason: null, daysSinceLogin: null };
    }
    if (!user.lastLoginAt) {
      return { ...user, stale: true, staleReason: 'never_logged_in', daysSinceLogin: null };
    }
    const days = Math.floor((now.getTime() - Date.parse(user.lastLoginAt)) / 86_400_000);
    return {
      ...user,
      stale: days > threshold,
      staleReason: days > threshold ? `no_login_${days}_days` : null,
      daysSinceLogin: days,
    };
  });
}

export { SecurityError };
