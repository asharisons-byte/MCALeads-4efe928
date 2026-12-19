import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sprint 7 batch B (MCA-057/058): Settings → Security & Compliance.
 *
 * Security tab: own MFA enrolment/verify/recovery (every member),
 * SSO configurations + security/session policy (director only —
 * the API 403s honestly for other roles and the panel says so).
 * Compliance tab: SOC 2 readiness controls (readiness, NOT
 * certification), access reviews, audit export, vulnerability
 * report import (honest "scan not run"), subprocessor register.
 * Pre-0015 the API degrades with storeAvailable=false and this view
 * labels it instead of fabricating state.
 */

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const res = await authFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const err: any = new Error(body.error || `Request failed (${res.status})`);
    err.code = body.code;
    err.status = res.status;
    throw err;
  }
  return body;
}
const post = (path: string, payload: any = {}) =>
  api(path, { method: 'POST', body: JSON.stringify(payload) });
const put = (path: string, payload: any) =>
  api(path, { method: 'PUT', body: JSON.stringify(payload) });

const inputCls =
  'min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-400 w-full';
const btnCls =
  'min-h-[44px] rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primaryCls =
  'min-h-[44px] rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50';
const cardCls = 'rounded border border-slate-800 bg-slate-900/60 p-4 space-y-3';
const labelCls = 'text-xs font-semibold uppercase tracking-wide text-slate-400';

export function SecurityComplianceView() {
  const [tab, setTab] = useState<'security' | 'compliance'>('security');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [session, setSession] = useState<any>(null);
  const [policy, setPolicy] = useState<any>(null);
  const [policyForbidden, setPolicyForbidden] = useState(false);
  const [ssoConfigs, setSsoConfigs] = useState<any[]>([]);
  const [controls, setControls] = useState<any>(null);
  const [reviews, setReviews] = useState<any>(null);
  const [vuln, setVuln] = useState<any>(null);
  const [subprocessors, setSubprocessors] = useState<any>(null);

  const [mfaCode, setMfaCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [enrolment, setEnrolment] = useState<any>(null);
  const [shownRecovery, setShownRecovery] = useState<string[] | null>(null);

  const [ssoForm, setSsoForm] = useState<any>({
    protocol: 'oidc', name: '', issuer: '', entityId: '', ssoUrl: '',
    metadataUrl: '', clientId: '', clientSecret: '', capturedDomains: '',
    enforcement: 'optional',
  });
  const [reviewTitle, setReviewTitle] = useState('');
  const [vulnJson, setVulnJson] = useState('');
  const [subForm, setSubForm] = useState<any>({ name: '', purpose: '', location: '', dpaStatus: 'unknown' });
  const [exportRedacted, setExportRedacted] = useState(true);

  const load = useCallback(async () => {
    setError(null);
    try {
      setSession(await api('/api/security/session-status'));
    } catch (err: any) {
      setError(err.message);
    }
    try {
      const [policyRes, ssoRes] = await Promise.all([
        api('/api/security/policy'),
        api('/api/security/sso/configs'),
      ]);
      setPolicy(policyRes.policy);
      setSsoConfigs(ssoRes.configs || []);
      setPolicyForbidden(false);
    } catch (err: any) {
      if (err.status === 403) setPolicyForbidden(true);
    }
    const complianceLoads: Array<[string, (v: any) => void]> = [
      ['/api/compliance/controls', setControls],
      ['/api/compliance/access-reviews', setReviews],
      ['/api/compliance/vulnerabilities', setVuln],
      ['/api/compliance/subprocessors', setSubprocessors],
    ];
    for (const [path, setter] of complianceLoads) {
      try {
        setter(await api(path));
      } catch {
        setter(null);
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<any>, success: string) => {
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      setNotice(success);
      await load();
      return result;
    } catch (err: any) {
      setError(err.code ? `${err.message} (${err.code})` : err.message);
      return null;
    }
  };

  const downloadAuditExport = async (format: 'csv' | 'json') => {
    setError(null);
    try {
      const res = await authFetch('/api/compliance/audit-export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format, redacted: exportRedacted }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-export.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`Audit export downloaded (${res.headers.get('X-Audit-Export-Rows') || '?'} rows, redacted=${exportRedacted}).`);
    } catch (err: any) {
      setError(err.message);
    }
  };

  const storeUnavailable = session && session.storeAvailable === false;

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4 sm:p-8">
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight text-white">Security &amp; Compliance</h1>
        <p className="mt-1 text-sm text-slate-400">
          SSO, multi-factor authentication and security policy, plus SOC 2
          readiness (controls, access reviews, audit export, vulnerability
          reports, subprocessors). Readiness only — no SOC 2 certification
          or external penetration test is claimed.
        </p>
      </div>

      <div role="tablist" aria-label="Security and compliance sections" className="flex gap-2">
        {(['security', 'compliance'] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-label={id === 'security' ? 'Security tab' : 'Compliance tab'}
            onClick={() => setTab(id)}
            className={tab === id ? primaryCls : btnCls}
          >
            {id === 'security' ? 'Security (SSO / MFA / policy)' : 'Compliance (SOC 2 readiness)'}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" className="rounded border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded border border-emerald-900 bg-emerald-950/40 p-3 text-sm text-emerald-200">
          {notice}
        </div>
      )}
      {storeUnavailable && (
        <div role="status" className="rounded border border-amber-900 bg-amber-950/40 p-3 text-sm text-amber-200">
          Security storage is not available yet (database migration 0015 not
          applied). Reads are degraded and security changes fail closed;
          core CRM and your current sign-in are unaffected.
        </div>
      )}

      {tab === 'security' && (
        <div className="space-y-4">
          <section aria-label="Your multi-factor authentication" className={cardCls}>
            <h2 className="text-sm font-bold text-white">Your multi-factor authentication (TOTP)</h2>
            {session ? (
              <p className="text-sm text-slate-300" role="status">
                Status: {session.enrolled ? 'enrolled and active' : session.enrolmentStatus}
                {' · '}Policy requirement: {session.requirement?.reason || 'off'}
                {session.requirement?.inGrace && ` (grace until ${session.requirement.graceEndsAt})`}
                {' · '}Recovery codes remaining: {session.recoveryCodesRemaining ?? 0}
                {session.stepUpValidUntil && ` · Step-up valid until ${session.stepUpValidUntil}`}
                {!session.encryptionConfigured &&
                  ' · MFA enrolment unavailable: server encryption key is not configured.'}
              </p>
            ) : (
              <p className="text-sm text-slate-400" role="status">Loading MFA status…</p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                aria-label="Begin MFA enrolment"
                className={btnCls}
                onClick={async () => {
                  const result = await act(() => post('/api/security/mfa/enrol'), 'Enrolment started — add the secret to your authenticator app, then confirm with a code.');
                  if (result) setEnrolment(result);
                }}
              >
                {session?.enrolled ? 'Re-enrol authenticator' : 'Enrol authenticator app'}
              </button>
              <button
                type="button"
                aria-label="Regenerate recovery codes"
                className={btnCls}
                onClick={async () => {
                  const result = await act(() => post('/api/security/mfa/recovery/regenerate'), 'New recovery codes issued; the old set no longer works.');
                  if (result?.recoveryCodes) setShownRecovery(result.recoveryCodes);
                }}
              >
                Regenerate recovery codes
              </button>
              <button
                type="button"
                aria-label="Disable MFA"
                className={btnCls}
                onClick={() => act(() => post('/api/security/mfa/disable'), 'MFA disabled for your account.')}
              >
                Disable MFA
              </button>
            </div>
            {enrolment && (
              <div className="space-y-1 text-sm text-slate-300" role="status">
                <p>Secret (shown once): <span className="font-mono break-all">{enrolment.secret}</span></p>
                <p className="break-all">Provisioning URI: <span className="font-mono text-xs">{enrolment.provisioningUri}</span></p>
              </div>
            )}
            {shownRecovery && (
              <div className="space-y-1 text-sm text-slate-300" role="status">
                <p>Recovery codes (shown once — store them safely):</p>
                <ul className="grid grid-cols-2 gap-1 font-mono text-xs">
                  {shownRecovery.map((code) => <li key={code}>{code}</li>)}
                </ul>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="mfa-code" className={labelCls}>Authenticator code</label>
                <input
                  id="mfa-code" aria-label="Authenticator code" inputMode="numeric"
                  autoComplete="one-time-code" className={inputCls}
                  value={mfaCode} onChange={(e) => setMfaCode(e.target.value)}
                  placeholder="6-digit code"
                />
                <button
                  type="button" aria-label="Verify authenticator code" className={`${primaryCls} mt-2`}
                  onClick={async () => {
                    const result = await act(
                      () => post('/api/security/mfa/verify', { code: mfaCode }),
                      'MFA verified — step-up is valid for sensitive actions.'
                    );
                    if (result?.recoveryCodes) setShownRecovery(result.recoveryCodes);
                    setMfaCode('');
                  }}
                >
                  Verify code
                </button>
              </div>
              <div>
                <label htmlFor="recovery-code" className={labelCls}>Recovery code</label>
                <input
                  id="recovery-code" aria-label="Recovery code" className={inputCls}
                  value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value)}
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                />
                <button
                  type="button" aria-label="Verify recovery code" className={`${btnCls} mt-2`}
                  onClick={async () => {
                    await act(
                      () => post('/api/security/mfa/recovery/verify', { code: recoveryCode }),
                      'Recovery code accepted — step-up is valid. Re-enrol your authenticator soon.'
                    );
                    setRecoveryCode('');
                  }}
                >
                  Use recovery code
                </button>
              </div>
            </div>
          </section>

          {policyForbidden ? (
            <section aria-label="Organisation security policy" className={cardCls}>
              <h2 className="text-sm font-bold text-white">Organisation SSO &amp; security policy</h2>
              <p className="text-sm text-slate-400" role="status">
                Managed by the Agency Director only (security.manage). Your own
                MFA above is yours to manage.
              </p>
            </section>
          ) : (
            <>
              <section aria-label="Organisation security policy" className={cardCls}>
                <h2 className="text-sm font-bold text-white">Organisation security policy</h2>
                <p className="text-sm text-slate-400">
                  Legacy organisations are grandfather-exempt by default: nothing
                  is enforced until you clear the exemption, set a required
                  policy, and the grace period passes. Even then only sensitive
                  actions are gated — sign-in and core CRM stay open.
                </p>
                {policy && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="policy-mfa" className={labelCls}>MFA policy</label>
                      <select id="policy-mfa" aria-label="MFA policy" className={inputCls}
                        value={policy.mfaPolicy}
                        onChange={(e) => setPolicy({ ...policy, mfaPolicy: e.target.value })}>
                        <option value="off">Off</option>
                        <option value="optional">Optional</option>
                        <option value="required">Required</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="policy-sso" className={labelCls}>SSO enforcement</label>
                      <select id="policy-sso" aria-label="SSO enforcement" className={inputCls}
                        value={policy.ssoEnforcement}
                        onChange={(e) => setPolicy({ ...policy, ssoEnforcement: e.target.value })}>
                        <option value="off">Off</option>
                        <option value="optional">Optional</option>
                        <option value="required">Required for captured domains</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="policy-grace" className={labelCls}>MFA grace days</label>
                      <input id="policy-grace" aria-label="MFA grace days" type="number" className={inputCls}
                        value={policy.mfaGraceDays}
                        onChange={(e) => setPolicy({ ...policy, mfaGraceDays: Number(e.target.value) })} />
                    </div>
                    <div>
                      <label htmlFor="policy-session-age" className={labelCls}>Session max age (minutes, blank = none)</label>
                      <input id="policy-session-age" aria-label="Session max age minutes" type="number" className={inputCls}
                        value={policy.sessionMaxAgeMinutes ?? ''}
                        onChange={(e) => setPolicy({ ...policy, sessionMaxAgeMinutes: e.target.value === '' ? null : Number(e.target.value) })} />
                    </div>
                    <div>
                      <label htmlFor="policy-session-idle" className={labelCls}>Session idle limit (minutes, blank = none)</label>
                      <input id="policy-session-idle" aria-label="Session idle minutes" type="number" className={inputCls}
                        value={policy.sessionIdleMinutes ?? ''}
                        onChange={(e) => setPolicy({ ...policy, sessionIdleMinutes: e.target.value === '' ? null : Number(e.target.value) })} />
                    </div>
                    <div>
                      <label htmlFor="policy-retention" className={labelCls}>Audit retention days (blank = keep)</label>
                      <input id="policy-retention" aria-label="Audit retention days" type="number" className={inputCls}
                        value={policy.auditRetentionDays ?? ''}
                        onChange={(e) => setPolicy({ ...policy, auditRetentionDays: e.target.value === '' ? null : Number(e.target.value) })} />
                    </div>
                    <div className="sm:col-span-2">
                      <label htmlFor="policy-ip" className={labelCls}>IP allowlist (comma-separated IPs/CIDRs, blank = any)</label>
                      <input id="policy-ip" aria-label="IP allowlist" className={inputCls}
                        value={(policy.ipAllowlist || []).join(', ')}
                        onChange={(e) => setPolicy({ ...policy, ipAllowlist: e.target.value.split(',').map((s: string) => s.trim()).filter(Boolean) })} />
                    </div>
                    <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-300">
                      <input
                        type="checkbox" aria-label="Grandfathered exemption"
                        checked={policy.grandfatheredExempt}
                        onChange={(e) => setPolicy({ ...policy, grandfatheredExempt: e.target.checked })}
                      />
                      Grandfathered exemption (legacy org — enforcement off while checked)
                    </label>
                  </div>
                )}
                <button
                  type="button" aria-label="Save security policy" className={primaryCls}
                  disabled={!policy}
                  onClick={() => act(() => put('/api/security/policy', policy), 'Security policy saved and audited.')}
                >
                  Save policy
                </button>
              </section>

              <section aria-label="SSO configurations" className={cardCls}>
                <h2 className="text-sm font-bold text-white">SSO configurations (SAML / OIDC)</h2>
                <p className="text-sm text-slate-400">
                  Endpoints come only from your identity provider configuration —
                  none are guessed. Unconfigured SSO returns an honest
                  “not configured” error. OIDC tokens are verified against the
                  IdP JWKS; SAML assertions are not accepted until a signature
                  verifier is wired (fail-closed).
                </p>
                {ssoConfigs.length === 0 ? (
                  <p className="text-sm text-slate-400" role="status">No SSO configurations yet.</p>
                ) : (
                  <ul className="space-y-2 text-sm text-slate-300">
                    {ssoConfigs.map((config) => (
                      <li key={config.id} className="rounded border border-slate-800 p-2">
                        <span className="font-semibold text-slate-100">{config.name}</span>{' '}
                        ({config.protocol}, {config.enforcement}, {config.isActive ? 'active' : 'inactive'})
                        <br />
                        <span className="text-slate-400">
                          {config.protocol === 'oidc' ? config.issuer : config.entityId}
                          {' · '}captured domains: {(config.capturedDomains || []).join(', ') || 'none'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="sso-protocol" className={labelCls}>Protocol</label>
                    <select id="sso-protocol" aria-label="SSO protocol" className={inputCls}
                      value={ssoForm.protocol}
                      onChange={(e) => setSsoForm({ ...ssoForm, protocol: e.target.value })}>
                      <option value="oidc">OIDC</option>
                      <option value="saml">SAML</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="sso-name" className={labelCls}>Name</label>
                    <input id="sso-name" aria-label="SSO configuration name" className={inputCls}
                      value={ssoForm.name} onChange={(e) => setSsoForm({ ...ssoForm, name: e.target.value })} />
                  </div>
                  {ssoForm.protocol === 'oidc' ? (
                    <>
                      <div>
                        <label htmlFor="sso-issuer" className={labelCls}>Issuer URL</label>
                        <input id="sso-issuer" aria-label="OIDC issuer URL" className={inputCls}
                          value={ssoForm.issuer} onChange={(e) => setSsoForm({ ...ssoForm, issuer: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="sso-client" className={labelCls}>Client ID</label>
                        <input id="sso-client" aria-label="OIDC client ID" className={inputCls}
                          value={ssoForm.clientId} onChange={(e) => setSsoForm({ ...ssoForm, clientId: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="sso-secret" className={labelCls}>Client secret (stored encrypted)</label>
                        <input id="sso-secret" aria-label="OIDC client secret" type="password" className={inputCls}
                          value={ssoForm.clientSecret} onChange={(e) => setSsoForm({ ...ssoForm, clientSecret: e.target.value })} />
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <label htmlFor="sso-entity" className={labelCls}>IdP entity ID</label>
                        <input id="sso-entity" aria-label="SAML IdP entity ID" className={inputCls}
                          value={ssoForm.entityId} onChange={(e) => setSsoForm({ ...ssoForm, entityId: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="sso-url" className={labelCls}>IdP SSO URL</label>
                        <input id="sso-url" aria-label="SAML IdP SSO URL" className={inputCls}
                          value={ssoForm.ssoUrl} onChange={(e) => setSsoForm({ ...ssoForm, ssoUrl: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="sso-metadata" className={labelCls}>IdP metadata URL</label>
                        <input id="sso-metadata" aria-label="SAML IdP metadata URL" className={inputCls}
                          value={ssoForm.metadataUrl} onChange={(e) => setSsoForm({ ...ssoForm, metadataUrl: e.target.value })} />
                      </div>
                    </>
                  )}
                  <div>
                    <label htmlFor="sso-domains" className={labelCls}>Captured domains (comma-separated)</label>
                    <input id="sso-domains" aria-label="Captured email domains" className={inputCls}
                      value={ssoForm.capturedDomains}
                      onChange={(e) => setSsoForm({ ...ssoForm, capturedDomains: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="sso-enforcement" className={labelCls}>Enforcement</label>
                    <select id="sso-enforcement" aria-label="SSO enforcement mode" className={inputCls}
                      value={ssoForm.enforcement}
                      onChange={(e) => setSsoForm({ ...ssoForm, enforcement: e.target.value })}>
                      <option value="off">Off</option>
                      <option value="optional">Optional</option>
                      <option value="required">Required</option>
                    </select>
                  </div>
                </div>
                <button
                  type="button" aria-label="Add SSO configuration" className={primaryCls}
                  onClick={() => act(
                    () => post('/api/security/sso/configs', {
                      ...ssoForm,
                      capturedDomains: ssoForm.capturedDomains.split(',').map((s: string) => s.trim()).filter(Boolean),
                    }),
                    'SSO configuration saved and audited.'
                  )}
                >
                  Add SSO configuration
                </button>
              </section>
            </>
          )}
        </div>
      )}

      {tab === 'compliance' && (
        <div className="space-y-4">
          <section aria-label="SOC 2 readiness controls" className={cardCls}>
            <h2 className="text-sm font-bold text-white">SOC 2 readiness controls</h2>
            {controls ? (
              <>
                <p className="text-sm text-slate-400" role="status">
                  {controls.disclaimer} {controls.summary.total} controls:{' '}
                  {controls.summary.byStatus.implemented} implemented,{' '}
                  {controls.summary.byStatus.partial} partial,{' '}
                  {controls.summary.byStatus.planned} planned.
                </p>
                <div className="max-h-96 space-y-2 overflow-y-auto text-sm">
                  {controls.controls.map((control: any) => (
                    <div key={control.id} className="rounded border border-slate-800 p-2">
                      <span className="font-mono text-xs text-cyan-300">{control.criteria}</span>{' '}
                      <span className="font-semibold text-slate-100">{control.title}</span>{' '}
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-300">
                        {control.attestation?.status || control.status}
                      </span>
                      <p className="text-slate-400">{control.description}</p>
                      <p className="text-xs text-slate-500">Evidence: {control.evidence.join(' · ')}</p>
                    </div>
                  ))}
                </div>
                <h3 className="text-sm font-bold text-white">Pen-test readiness checklist</h3>
                <ul className="space-y-1 text-sm text-slate-300">
                  {controls.penTestChecklist.map((item: any) => (
                    <li key={item.id}>
                      <span className="font-mono text-xs text-cyan-300">{item.id}</span>{' '}
                      [{item.status}] {item.check}
                      <span className="text-slate-500"> — {item.evidence}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-sm text-slate-400" role="status">
                Controls unavailable for your role (compliance.read required).
              </p>
            )}
          </section>

          <section aria-label="Access reviews" className={cardCls}>
            <h2 className="text-sm font-bold text-white">Access reviews</h2>
            <div className="flex flex-wrap gap-2">
              <input
                aria-label="Access review title" className={`${inputCls} max-w-sm`}
                value={reviewTitle} onChange={(e) => setReviewTitle(e.target.value)}
                placeholder="e.g. Q1 2027 access review"
              />
              <button
                type="button" aria-label="Start access review" className={primaryCls}
                onClick={() => act(
                  () => post('/api/compliance/access-reviews', { title: reviewTitle }),
                  'Access review started with a member snapshot and stale-access flags.'
                )}
              >
                Start review
              </button>
            </div>
            {(reviews?.reviews || []).map((review: any) => (
              <div key={review.id} className="rounded border border-slate-800 p-3 text-sm text-slate-300">
                <p>
                  <span className="font-semibold text-slate-100">{review.title}</span>{' '}
                  — {review.status}, {review.items.length} members,{' '}
                  {review.items.filter((i: any) => i.stale).length} stale
                </p>
                <ul className="mt-2 space-y-1">
                  {review.items.map((item: any) => (
                    <li key={item.id} className="flex flex-wrap items-center gap-2">
                      <span>{item.userEmail} ({item.role}, {item.userStatus})</span>
                      {item.stale && <span className="rounded bg-amber-900/60 px-1.5 text-xs text-amber-200">stale: {item.staleReason}</span>}
                      <span className="text-slate-500">{item.decision}</span>
                      {review.status === 'open' && (
                        <>
                          <button type="button" aria-label={`Keep access for ${item.userEmail}`} className={btnCls}
                            onClick={() => act(() => post(`/api/compliance/access-reviews/items/${item.id}/decide`, { decision: 'keep' }), 'Decision recorded.')}>
                            Keep
                          </button>
                          <button type="button" aria-label={`Mark revoke for ${item.userEmail}`} className={btnCls}
                            onClick={() => act(() => post(`/api/compliance/access-reviews/items/${item.id}/decide`, { decision: 'revoke' }), 'Decision recorded — remove access in Team management.')}>
                            Revoke
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {review.status === 'open' && (
                  <button
                    type="button" aria-label={`Sign off access review ${review.title}`} className={`${btnCls} mt-2`}
                    onClick={() => act(() => post(`/api/compliance/access-reviews/${review.id}/sign-off`), 'Access review signed off.')}
                  >
                    Sign off (all items decided)
                  </button>
                )}
              </div>
            ))}
          </section>

          <section aria-label="Audit log export" className={cardCls}>
            <h2 className="text-sm font-bold text-white">Audit log export</h2>
            <p className="text-sm text-slate-400">
              Organisation-scoped, permission-gated and itself audited.
              Redacted export masks emails, IPs and user agents.
            </p>
            <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-300">
              <input type="checkbox" aria-label="Redact PII in audit export"
                checked={exportRedacted} onChange={(e) => setExportRedacted(e.target.checked)} />
              Redact PII (recommended)
            </label>
            <div className="flex gap-2">
              <button type="button" aria-label="Download audit export CSV" className={btnCls}
                onClick={() => downloadAuditExport('csv')}>Download CSV</button>
              <button type="button" aria-label="Download audit export JSON" className={btnCls}
                onClick={() => downloadAuditExport('json')}>Download JSON</button>
            </div>
          </section>

          <section aria-label="Vulnerability reports" className={cardCls}>
            <h2 className="text-sm font-bold text-white">Dependency vulnerabilities</h2>
            {vuln?.scanRun ? (
              <p className="text-sm text-slate-300" role="status">
                Latest imported scan: {vuln.report.totalCount} total
                ({vuln.report.criticalCount} critical, {vuln.report.highCount} high,{' '}
                {vuln.report.moderateCount} moderate, {vuln.report.lowCount} low).
              </p>
            ) : (
              <p className="text-sm text-amber-200" role="status">
                {vuln?.note || 'No scan report imported yet.'}
              </p>
            )}
            <label htmlFor="vuln-json" className={labelCls}>Paste npm audit --json output</label>
            <textarea
              id="vuln-json" aria-label="npm audit JSON report" rows={4} className={inputCls}
              value={vulnJson} onChange={(e) => setVulnJson(e.target.value)}
              placeholder='{"auditReportVersion":2,...}'
            />
            <button
              type="button" aria-label="Import vulnerability report" className={primaryCls}
              onClick={() => act(
                () => post('/api/compliance/vulnerabilities/import', { report: vulnJson }),
                'Vulnerability report imported.'
              )}
            >
              Import report
            </button>
          </section>

          <section aria-label="Subprocessor register" className={cardCls}>
            <h2 className="text-sm font-bold text-white">Subprocessors &amp; DPA register</h2>
            <p className="text-sm text-slate-400">{subprocessors?.dpaNote}</p>
            <ul className="space-y-2 text-sm text-slate-300">
              {(subprocessors?.subprocessors || []).map((sub: any, idx: number) => (
                <li key={sub.id ?? `default-${idx}`} className="rounded border border-slate-800 p-2">
                  <span className="font-semibold text-slate-100">{sub.name}</span>{' '}
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs">DPA: {sub.dpaStatus}</span>
                  {sub.source && <span className="text-xs text-amber-300"> operator to confirm</span>}
                  <p className="text-slate-400">{sub.purpose} · {(sub.dataCategories || []).join(', ')} · {sub.location}</p>
                </li>
              ))}
            </ul>
            <div className="grid gap-3 sm:grid-cols-2">
              <input aria-label="Subprocessor name" className={inputCls} placeholder="Name"
                value={subForm.name} onChange={(e) => setSubForm({ ...subForm, name: e.target.value })} />
              <input aria-label="Subprocessor purpose" className={inputCls} placeholder="Purpose"
                value={subForm.purpose} onChange={(e) => setSubForm({ ...subForm, purpose: e.target.value })} />
              <input aria-label="Subprocessor location" className={inputCls} placeholder="Location"
                value={subForm.location} onChange={(e) => setSubForm({ ...subForm, location: e.target.value })} />
              <select aria-label="Subprocessor DPA status" className={inputCls}
                value={subForm.dpaStatus} onChange={(e) => setSubForm({ ...subForm, dpaStatus: e.target.value })}>
                <option value="unknown">DPA unknown</option>
                <option value="pending">DPA pending</option>
                <option value="signed">DPA signed</option>
                <option value="not_required">DPA not required</option>
              </select>
            </div>
            <button
              type="button" aria-label="Save subprocessor" className={primaryCls}
              onClick={() => act(() => post('/api/compliance/subprocessors', subForm), 'Subprocessor saved.')}
            >
              Save subprocessor
            </button>
          </section>
        </div>
      )}
    </div>
  );
}
