import React, { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../lib/authHeaders.js';

/**
 * Sender/domain setup wizard (Sprint 3, MCA-030), linked from the
 * onboarding checklist. Steps: number -> type/verification -> email
 * domain DNS -> consent import -> done.
 *
 * Honest status throughout: registration starts unverified (unverified
 * senders cannot send), verification is an admin attestation with an
 * evidence note — this app makes no provider call to verify a number —
 * and a domain is verified only by a live DNS TXT check or a labelled
 * admin attestation. No account values are pre-filled or invented.
 */

interface Sender {
  id: number;
  phoneE164: string;
  senderType: string;
  channel: string;
  verificationStatus: string;
  provider: string;
  messagingProfileId: string | null;
  brandId: string | null;
  campaignId: string | null;
  proofReference: string | null;
  attestedBy: string | null;
  attestedAt: string | null;
  evidenceNote: string | null;
}

interface Domain {
  id: number;
  domain: string;
  status: string;
  dkimSelector: string | null;
  spfStatus: string;
  dkimStatus: string;
  dmarcStatus: string;
  verificationMethod: string | null;
  attestedBy: string | null;
  lastCheckedAt: string | null;
}

interface ConsentReport {
  total: number;
  imported: number;
  duplicates: number;
  rejected: number;
  suppressed: number;
  rows: Array<{ row: number; phone: string | null; status: string; errors: string[] }>;
}

const STEPS = [
  'Sending number',
  'Type & verification',
  'Email domain DNS',
  'Consent import',
  'Done',
] as const;

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    verified: 'border-emerald-400/50 bg-emerald-400/10 text-emerald-300',
    present: 'border-emerald-400/50 bg-emerald-400/10 text-emerald-300',
    attested: 'border-sky-400/50 bg-sky-400/10 text-sky-300',
    pending: 'border-amber-400/50 bg-amber-400/10 text-amber-300',
    unverified: 'border-slate-600 bg-slate-800 text-slate-300',
    unknown: 'border-slate-600 bg-slate-800 text-slate-400',
    missing: 'border-rose-400/50 bg-rose-400/10 text-rose-300',
    rejected: 'border-rose-400/50 bg-rose-400/10 text-rose-300',
    suspended: 'border-rose-400/50 bg-rose-400/10 text-rose-300',
    error: 'border-rose-400/50 bg-rose-400/10 text-rose-300',
  };
  return (
    <span
      className={`inline-block rounded-full border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide ${styles[status] || styles.unknown}`}
    >
      {status}
    </span>
  );
}

const inputClass =
  'w-full bg-slate-900 border border-slate-700 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-400 disabled:opacity-50';
const labelClass = 'block space-y-1.5';
const labelTextClass = 'font-mono text-[11px] uppercase tracking-[0.12em] text-slate-400';
const primaryBtn =
  'rounded bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:opacity-50 disabled:cursor-not-allowed';
const secondaryBtn =
  'rounded border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed';

async function api(path: string, init?: RequestInit) {
  const res = await authFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export function SenderSetupWizard({
  canEdit = true,
  onBack,
}: {
  /** Mutations are org-admin only on the API; hide/disable controls otherwise. */
  canEdit?: boolean;
  onBack?: () => void;
}) {
  const [step, setStep] = useState(0);
  const [senders, setSenders] = useState<Sender[]>([]);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [selectedSenderId, setSelectedSenderId] = useState<number | null>(null);
  const [selectedDomainId, setSelectedDomainId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [consentReport, setConsentReport] = useState<ConsentReport | null>(null);
  const [dnsChecks, setDnsChecks] = useState<any>(null);

  // Step 1 form
  const [phone, setPhone] = useState('');
  const [channel, setChannel] = useState('both');
  const [messagingProfileId, setMessagingProfileId] = useState('');
  // Step 2 form
  const [brandId, setBrandId] = useState('');
  const [campaignId, setCampaignId] = useState('');
  const [proofReference, setProofReference] = useState('');
  const [evidenceNote, setEvidenceNote] = useState('');
  // Step 3 form
  const [domainName, setDomainName] = useState('');
  const [dkimSelector, setDkimSelector] = useState('');
  const [attestEvidence, setAttestEvidence] = useState('');
  const [attestAll, setAttestAll] = useState(false);
  // Step 4 form
  const [consentCsv, setConsentCsv] = useState(
    'phone,source,consent_date,proof\n'
  );

  const load = useCallback(async () => {
    try {
      const [senderBody, domainBody] = await Promise.all([
        api('/api/senders'),
        api('/api/domains'),
      ]);
      setSenders(senderBody.senders || []);
      setDomains(domainBody.domains || []);
      setSelectedSenderId((prev) => prev ?? senderBody.senders?.[0]?.id ?? null);
      setSelectedDomainId((prev) => prev ?? domainBody.domains?.[0]?.id ?? null);
    } catch (err: any) {
      setError(err?.message || 'Could not load sender/domain setup');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const selectedSender = senders.find((s) => s.id === selectedSenderId) || null;
  const selectedDomain = domains.find((d) => d.id === selectedDomainId) || null;

  useEffect(() => {
    if (selectedSender) {
      setBrandId(selectedSender.brandId || '');
      setCampaignId(selectedSender.campaignId || '');
      setProofReference(selectedSender.proofReference || '');
    }
  }, [selectedSenderId]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<void>, success: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(success);
    } catch (err: any) {
      setError(err?.message || 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  const registerSender = () =>
    run(async () => {
      const body = await api('/api/senders', {
        method: 'POST',
        body: JSON.stringify({
          phoneE164: phone.trim(),
          channel,
          messagingProfileId: messagingProfileId.trim() || undefined,
        }),
      });
      setSelectedSenderId(body.sender.id);
      setPhone('');
      await load();
      setStep(1);
    }, 'Sender registered as unverified. It cannot send until verification is attested.');

  const patchSender = (payload: Record<string, unknown>, success: string) => {
    if (!selectedSender) return;
    return run(async () => {
      await api(`/api/senders/${selectedSender.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      await load();
    }, success);
  };

  const addDomain = () =>
    run(async () => {
      const body = await api('/api/domains', {
        method: 'POST',
        body: JSON.stringify({
          domain: domainName.trim(),
          dkimSelector: dkimSelector.trim() || undefined,
        }),
      });
      setSelectedDomainId(body.domain.id);
      setDomainName('');
      setDnsChecks(null);
      await load();
    }, 'Domain added as unverified. Publish the DNS records below, then run the DNS check.');

  const verifyDomain = () => {
    if (!selectedDomain) return;
    return run(async () => {
      if (dkimSelector.trim() && dkimSelector.trim() !== (selectedDomain.dkimSelector || '')) {
        await api(`/api/domains/${selectedDomain.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ dkimSelector: dkimSelector.trim() }),
        });
      }
      const body = await api(`/api/domains/${selectedDomain.id}/verify`, {
        method: 'POST',
        body: '{}',
      });
      setDnsChecks(body.checks);
      await load();
    }, 'DNS check complete — the checklist shows exactly what was found.');
  };

  const attestDomain = () => {
    if (!selectedDomain) return;
    return run(async () => {
      await api(`/api/domains/${selectedDomain.id}/attest`, {
        method: 'POST',
        body: JSON.stringify({
          spf: attestAll,
          dkim: attestAll,
          dmarc: attestAll,
          evidenceNote: attestEvidence.trim(),
        }),
      });
      await load();
    }, 'Domain attested by you and labelled as attested (not DNS-observed).');
  };

  const importConsent = () =>
    run(async () => {
      const body = await api('/api/onboarding/consent-import', {
        method: 'POST',
        body: JSON.stringify({ csv: consentCsv }),
      });
      setConsentReport(body.report);
    }, 'Consent import finished. Rejected and suppressed rows are listed below — nothing was defaulted.');

  const verifiedSenders = senders.filter((s) => s.verificationStatus === 'verified');
  const verifiedDomains = domains.filter((d) => d.status === 'verified');

  return (
    <div className="p-5 space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Sender &amp; domain setup</h1>
          <p className="text-sm text-slate-400">
            Register a sending number, attest its provider verification, check your email
            domain DNS, and import consent evidence. Unverified senders cannot send, and
            the consent gate fails closed without granted records.
          </p>
        </div>
        {onBack && (
          <button onClick={onBack} className={`${secondaryBtn} shrink-0`}>
            Back to checklist
          </button>
        )}
      </div>

      {!canEdit && (
        <div className="rounded border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-200">
          You can view setup status, but only organisation admins can register senders,
          attest verification, verify domains or import consent.
        </div>
      )}
      {error && (
        <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">{error}</div>
      )}
      {notice && (
        <div className="rounded border border-emerald-500/40 bg-emerald-500/10 p-4 text-sm text-emerald-200">{notice}</div>
      )}

      <ol className="flex flex-wrap gap-2">
        {STEPS.map((title, idx) => (
          <li key={title}>
            <button
              onClick={() => setStep(idx)}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium ${
                step === idx
                  ? 'border-emerald-400 bg-emerald-400/15 text-emerald-200'
                  : 'border-slate-700 text-slate-400 hover:bg-slate-800'
              }`}
            >
              {idx + 1}. {title}
            </button>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <section className="space-y-4 rounded border border-slate-800 bg-slate-900/60 p-5">
          <h2 className="font-medium text-slate-100">1. Register your sending number</h2>
          <p className="text-sm text-slate-400">
            US toll-free numbers (800/833/844/855/866/877/888) need toll-free verification;
            other US numbers are 10DLC and need brand + campaign registration. The type is
            derived from the number — it cannot be chosen or mislabelled. Registration
            always starts <strong className="text-slate-200">unverified</strong>.
          </p>
          <div className="grid gap-4 sm:grid-cols-3">
            <label className={labelClass}>
              <span className={labelTextClass}>Phone number (E.164)</span>
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+18335550100"
                disabled={!canEdit}
                className={inputClass}
               aria-label="+18335550100"/>
            </label>
            <label className={labelClass}>
              <span className={labelTextClass}>Channel</span>
              <select value={channel} onChange={(e) => setChannel(e.target.value)} disabled={!canEdit} className={inputClass} aria-label="Channel">
                <option value="both">SMS + voice</option>
                <option value="sms">SMS only</option>
                <option value="voice">Voice only</option>
              </select>
            </label>
            <label className={labelClass}>
              <span className={labelTextClass}>Telnyx messaging profile ID (optional)</span>
              <input
                value={messagingProfileId}
                onChange={(e) => setMessagingProfileId(e.target.value)}
                placeholder="From your Telnyx portal"
                disabled={!canEdit}
                className={inputClass}
               aria-label="From your Telnyx portal"/>
            </label>
          </div>
          <button onClick={registerSender} disabled={!canEdit || busy || !phone.trim()} className={primaryBtn}>
            Register sender
          </button>
          {senders.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-slate-200">Registered senders</h3>
              {senders.map((sender) => (
                <button
                  key={sender.id}
                  onClick={() => setSelectedSenderId(sender.id)}
                  className={`flex w-full flex-wrap items-center gap-3 rounded border p-3 text-left text-sm ${
                    sender.id === selectedSenderId
                      ? 'border-emerald-400/60 bg-emerald-400/5'
                      : 'border-slate-800 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="font-mono text-slate-100">{sender.phoneE164}</span>
                  <span className="text-slate-400">{sender.senderType === 'toll_free' ? 'Toll-free' : '10DLC'} · {sender.channel}</span>
                  <StatusBadge status={sender.verificationStatus} />
                </button>
              ))}
            </div>
          )}
          <div className="flex justify-end">
            <button onClick={() => setStep(1)} disabled={!selectedSender} className={secondaryBtn}>
              Continue to verification
            </button>
          </div>
        </section>
      )}

      {step === 1 && (
        <section className="space-y-4 rounded border border-slate-800 bg-slate-900/60 p-5">
          <h2 className="font-medium text-slate-100">2. Type &amp; verification</h2>
          {!selectedSender ? (
            <p className="text-sm text-slate-400">Register a number in step 1 first.</p>
          ) : (
            <>
              <p className="flex flex-wrap items-center gap-3 text-sm text-slate-300">
                <span className="font-mono">{selectedSender.phoneE164}</span>
                <span>{selectedSender.senderType === 'toll_free' ? 'Toll-free' : '10DLC'}</span>
                <StatusBadge status={selectedSender.verificationStatus} />
                {selectedSender.attestedBy && (
                  <span className="text-xs text-slate-500">
                    attested by {selectedSender.attestedBy}
                    {selectedSender.attestedAt ? ` · ${new Date(selectedSender.attestedAt).toLocaleString()}` : ''}
                  </span>
                )}
              </p>
              {selectedSender.senderType === 'toll_free' ? (
                <div className="rounded border border-slate-800 p-4 text-sm leading-relaxed text-slate-400">
                  <p className="font-medium text-slate-200">Telnyx toll-free verification</p>
                  <ol className="mt-2 list-decimal space-y-1 pl-5">
                    <li>In the Telnyx portal, open Messaging → Toll-Free Verification for this number.</li>
                    <li>Submit your business details, use case and sample messages, and wait for approval.</li>
                    <li>Mark the sender <em>pending</em> here while Telnyx reviews it.</li>
                    <li>Once Telnyx approves, enter the verification reference as the proof reference and attest <em>verified</em> with an evidence note.</li>
                  </ol>
                </div>
              ) : (
                <div className="rounded border border-slate-800 p-4 text-sm leading-relaxed text-slate-400">
                  <p className="font-medium text-slate-200">10DLC brand &amp; campaign registration</p>
                  <ol className="mt-2 list-decimal space-y-1 pl-5">
                    <li>Register your brand in Telnyx (Messaging → 10DLC) with your legal business details and EIN.</li>
                    <li>Create a campaign under that brand describing your use case and sample messages.</li>
                    <li>Assign this number to the approved campaign.</li>
                    <li>Enter the brand ID and campaign ID from Telnyx below; a 10DLC sender cannot be attested verified without both.</li>
                  </ol>
                </div>
              )}
              <p className="text-xs leading-relaxed text-slate-500">
                Verification here is your attestation as an admin — this app does not call
                Telnyx to verify the number. Every status change needs an evidence note and
                is audit-logged with your name.
              </p>
              <div className="grid gap-4 sm:grid-cols-3">
                {selectedSender.senderType === '10dlc' && (
                  <>
                    <label className={labelClass}>
                      <span className={labelTextClass}>10DLC brand ID</span>
                      <input value={brandId} onChange={(e) => setBrandId(e.target.value)} disabled={!canEdit} className={inputClass} placeholder="From Telnyx 10DLC"  aria-label="From Telnyx 10DLC"/>
                    </label>
                    <label className={labelClass}>
                      <span className={labelTextClass}>10DLC campaign ID</span>
                      <input value={campaignId} onChange={(e) => setCampaignId(e.target.value)} disabled={!canEdit} className={inputClass} placeholder="From Telnyx 10DLC"  aria-label="From Telnyx 10DLC"/>
                    </label>
                  </>
                )}
                <label className={labelClass}>
                  <span className={labelTextClass}>Proof reference{selectedSender.senderType === 'toll_free' ? ' (required to verify)' : ''}</span>
                  <input value={proofReference} onChange={(e) => setProofReference(e.target.value)} disabled={!canEdit} className={inputClass} placeholder="Provider verification reference"  aria-label="Provider verification reference"/>
                </label>
              </div>
              <label className={labelClass}>
                <span className={labelTextClass}>Evidence note (required for status changes)</span>
                <textarea
                  value={evidenceNote}
                  onChange={(e) => setEvidenceNote(e.target.value)}
                  disabled={!canEdit}
                  rows={2}
                  className={inputClass}
                  placeholder="e.g. Telnyx portal shows toll-free verification approved for this number on 2026-12-19"
                 aria-label="Evidence note"/>
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  disabled={!canEdit || busy}
                  className={secondaryBtn}
                  onClick={() =>
                    patchSender(
                      {
                        brandId: brandId.trim() || undefined,
                        campaignId: campaignId.trim() || undefined,
                        proofReference: proofReference.trim() || undefined,
                      },
                      'Registration fields saved.'
                    )
                  }
                >
                  Save fields
                </button>
                {['unverified', 'rejected', 'suspended'].includes(selectedSender.verificationStatus) && (
                  <button
                    disabled={!canEdit || busy || !evidenceNote.trim()}
                    className={secondaryBtn}
                    onClick={() =>
                      patchSender(
                        {
                          verificationStatus: 'pending',
                          evidenceNote: evidenceNote.trim(),
                          brandId: brandId.trim() || undefined,
                          campaignId: campaignId.trim() || undefined,
                          proofReference: proofReference.trim() || undefined,
                        },
                        'Sender marked pending provider verification. It still cannot send.'
                      )
                    }
                  >
                    Mark pending
                  </button>
                )}
                {selectedSender.verificationStatus === 'pending' && (
                  <>
                    <button
                      disabled={!canEdit || busy || !evidenceNote.trim()}
                      className={primaryBtn}
                      onClick={() =>
                        patchSender(
                          {
                            verificationStatus: 'verified',
                            evidenceNote: evidenceNote.trim(),
                            brandId: brandId.trim() || undefined,
                            campaignId: campaignId.trim() || undefined,
                            proofReference: proofReference.trim() || undefined,
                          },
                          'Sender attested verified. The onboarding checklist will auto-detect it.'
                        )
                      }
                    >
                      Attest verified
                    </button>
                    <button
                      disabled={!canEdit || busy || !evidenceNote.trim()}
                      className={secondaryBtn}
                      onClick={() =>
                        patchSender(
                          { verificationStatus: 'rejected', evidenceNote: evidenceNote.trim() },
                          'Sender marked rejected by the provider.'
                        )
                      }
                    >
                      Mark rejected
                    </button>
                  </>
                )}
                {selectedSender.verificationStatus === 'verified' && (
                  <button
                    disabled={!canEdit || busy || !evidenceNote.trim()}
                    className={secondaryBtn}
                    onClick={() =>
                      patchSender(
                        { verificationStatus: 'suspended', evidenceNote: evidenceNote.trim() },
                        'Sender suspended. It can no longer send.'
                      )
                    }
                  >
                    Suspend sender
                  </button>
                )}
              </div>
            </>
          )}
          <div className="flex justify-between">
            <button onClick={() => setStep(0)} className={secondaryBtn}>Back</button>
            <button onClick={() => setStep(2)} className={secondaryBtn}>Continue to email domain</button>
          </div>
        </section>
      )}

      {step === 2 && (
        <section className="space-y-4 rounded border border-slate-800 bg-slate-900/60 p-5">
          <h2 className="font-medium text-slate-100">3. Email domain DNS (SPF / DKIM / DMARC)</h2>
          <p className="text-sm text-slate-400">
            Add the domain you will send email from and publish these TXT records at your
            DNS host. Values marked provider-supplied come from your email provider — this
            app does not invent them, and no email is sent from here.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead>
                <tr className="border-b border-slate-800 text-slate-500">
                  <th className="py-2 pr-3 font-mono uppercase tracking-wide">Record</th>
                  <th className="py-2 pr-3 font-mono uppercase tracking-wide">Host</th>
                  <th className="py-2 font-mono uppercase tracking-wide">Value</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                <tr className="border-b border-slate-800/60">
                  <td className="py-2 pr-3">SPF</td>
                  <td className="py-2 pr-3">@ (your domain)</td>
                  <td className="py-2">v=spf1 include:&lt;your email provider&apos;s SPF include&gt; -all</td>
                </tr>
                <tr className="border-b border-slate-800/60">
                  <td className="py-2 pr-3">DKIM</td>
                  <td className="py-2 pr-3">&lt;selector&gt;._domainkey</td>
                  <td className="py-2">v=DKIM1; k=rsa; p=&lt;public key from your email provider&gt;</td>
                </tr>
                <tr>
                  <td className="py-2 pr-3">DMARC</td>
                  <td className="py-2 pr-3">_dmarc</td>
                  <td className="py-2">v=DMARC1; p=none; rua=mailto:&lt;your reporting mailbox&gt;</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={labelClass}>
              <span className={labelTextClass}>Domain</span>
              <input value={domainName} onChange={(e) => setDomainName(e.target.value)} placeholder="example.com" disabled={!canEdit} className={inputClass}  aria-label="Domain name"/>
            </label>
            <label className={labelClass}>
              <span className={labelTextClass}>DKIM selector (from your email provider)</span>
              <input value={dkimSelector} onChange={(e) => setDkimSelector(e.target.value)} placeholder="e.g. default" disabled={!canEdit} className={inputClass}  aria-label="Dkim selector"/>
            </label>
          </div>
          <button onClick={addDomain} disabled={!canEdit || busy || !domainName.trim()} className={primaryBtn}>
            Add domain
          </button>
          {domains.length > 0 && (
            <div className="space-y-2">
              {domains.map((domain) => (
                <button
                  key={domain.id}
                  onClick={() => {
                    setSelectedDomainId(domain.id);
                    setDkimSelector(domain.dkimSelector || '');
                    setDnsChecks(null);
                  }}
                  className={`flex w-full flex-wrap items-center gap-3 rounded border p-3 text-left text-sm ${
                    domain.id === selectedDomainId
                      ? 'border-emerald-400/60 bg-emerald-400/5'
                      : 'border-slate-800 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="font-mono text-slate-100">{domain.domain}</span>
                  <StatusBadge status={domain.status} />
                  {domain.verificationMethod && (
                    <span className="text-xs text-slate-500">
                      via {domain.verificationMethod === 'dns' ? 'DNS check' : 'admin attestation'}
                    </span>
                  )}
                  <span className="flex items-center gap-1 text-xs text-slate-400">
                    SPF <StatusBadge status={domain.spfStatus} /> DKIM <StatusBadge status={domain.dkimStatus} /> DMARC <StatusBadge status={domain.dmarcStatus} />
                  </span>
                </button>
              ))}
            </div>
          )}
          {selectedDomain && (
            <div className="space-y-3 rounded border border-slate-800 p-4">
              <p className="text-sm text-slate-300">
                <span className="font-mono">{selectedDomain.domain}</span>{' '}
                <StatusBadge status={selectedDomain.status} />
                {selectedDomain.lastCheckedAt && (
                  <span className="ml-2 text-xs text-slate-500">
                    last DNS check {new Date(selectedDomain.lastCheckedAt).toLocaleString()}
                  </span>
                )}
              </p>
              <button onClick={verifyDomain} disabled={!canEdit || busy} className={primaryBtn}>
                Verify DNS records
              </button>
              {dnsChecks && (
                <ul className="space-y-1 text-xs text-slate-400">
                  {(['spf', 'dkim', 'dmarc'] as const).map((key) => (
                    <li key={key} className="flex flex-wrap items-center gap-2">
                      <span className="font-mono uppercase">{key}</span>
                      <StatusBadge status={dnsChecks[key].status} />
                      <span className="font-mono">{dnsChecks[key].hostname || 'no selector set'}</span>
                      {dnsChecks[key].error && <span>{dnsChecks[key].error}</span>}
                    </li>
                  ))}
                </ul>
              )}
              <div className="border-t border-slate-800 pt-3 space-y-2">
                <p className="text-xs leading-relaxed text-slate-500">
                  If DNS propagation or a private resolver prevents the check, an admin can
                  attest instead. Attested records are labelled “attested”, never shown as
                  DNS-observed, and the attestation is audit-logged.
                </p>
                <label className="flex items-start gap-2.5 text-sm text-slate-300">
                  <input type="checkbox" checked={attestAll} onChange={(e) => setAttestAll(e.target.checked)} disabled={!canEdit} className="mt-0.5" />
                  <span>I checked at my DNS host that SPF, DKIM and DMARC TXT records are published for this domain.</span>
                </label>
                <textarea
                  value={attestEvidence}
                  onChange={(e) => setAttestEvidence(e.target.value)}
                  disabled={!canEdit}
                  rows={2}
                  className={inputClass}
                  placeholder="Evidence note: where you checked the records"
                 aria-label="Evidence note: where you checked the records"/>
                <button onClick={attestDomain} disabled={!canEdit || busy || !attestAll || !attestEvidence.trim()} className={secondaryBtn}>
                  Attest domain
                </button>
              </div>
            </div>
          )}
          <div className="flex justify-between">
            <button onClick={() => setStep(1)} className={secondaryBtn}>Back</button>
            <button onClick={() => setStep(3)} className={secondaryBtn}>Continue to consent import</button>
          </div>
        </section>
      )}

      {step === 3 && (
        <section className="space-y-4 rounded border border-slate-800 bg-slate-900/60 p-5">
          <h2 className="font-medium text-slate-100">4. Import consent records</h2>
          <p className="text-sm leading-relaxed text-slate-400">
            Paste CSV with a header row: <span className="font-mono text-slate-200">phone,source,consent_date,proof</span>{' '}
            (optional: channel, method, scope). Every row must carry the source, date and a
            proof reference for consent you actually hold — rows missing any of them are
            rejected, never defaulted. Opted-out or revoked numbers are suppressed and
            never overwritten. Re-importing the same file is idempotent.
          </p>
          <textarea
            value={consentCsv}
            onChange={(e) => setConsentCsv(e.target.value)}
            disabled={!canEdit}
            rows={8}
            className={`${inputClass} font-mono text-xs`}
            placeholder={'phone,source,consent_date,proof\n+12125550100,website-form,2026-12-01,form-submission-123'}
           aria-label="Consent csv"/>
          <button onClick={importConsent} disabled={!canEdit || busy} className={primaryBtn}>
            Import consent
          </button>
          {consentReport && (
            <div className="space-y-2 text-sm text-slate-300">
              <p>
                {consentReport.imported} imported · {consentReport.duplicates} duplicate ·{' '}
                {consentReport.rejected} rejected · {consentReport.suppressed} suppressed
                (of {consentReport.total} rows)
              </p>
              {consentReport.rows
                .filter((r) => r.status === 'rejected' || r.status === 'suppressed')
                .map((r) => (
                  <p key={r.row} className="text-xs text-rose-300">
                    Row {r.row} ({r.phone || 'no phone'}): {r.status} — {r.errors.join('; ')}
                  </p>
                ))}
            </div>
          )}
          <div className="flex justify-between">
            <button onClick={() => setStep(2)} className={secondaryBtn}>Back</button>
            <button onClick={() => setStep(4)} className={secondaryBtn}>Continue</button>
          </div>
        </section>
      )}

      {step === 4 && (
        <section className="space-y-4 rounded border border-slate-800 bg-slate-900/60 p-5">
          <h2 className="font-medium text-slate-100">5. Setup summary</h2>
          <ul className="space-y-2 text-sm text-slate-300">
            <li className="flex flex-wrap items-center gap-2">
              Verified sender:{' '}
              {verifiedSenders.length > 0 ? (
                <>
                  <StatusBadge status="verified" />
                  <span className="font-mono">{verifiedSenders.map((s) => s.phoneE164).join(', ')}</span>
                </>
              ) : (
                <>
                  <StatusBadge status="unverified" />
                  <span className="text-slate-400">none yet — sending stays blocked until a sender is attested verified.</span>
                </>
              )}
            </li>
            <li className="flex flex-wrap items-center gap-2">
              Email domain:{' '}
              {verifiedDomains.length > 0 ? (
                <>
                  <StatusBadge status="verified" />
                  <span className="font-mono">{verifiedDomains.map((d) => d.domain).join(', ')}</span>
                </>
              ) : (
                <>
                  <StatusBadge status="unverified" />
                  <span className="text-slate-400">no verified domain yet.</span>
                </>
              )}
            </li>
            <li>
              Consent import:{' '}
              {consentReport
                ? `${consentReport.imported} imported, ${consentReport.duplicates} duplicate, ${consentReport.rejected} rejected, ${consentReport.suppressed} suppressed in the last import.`
                : 'not run in this session. The checklist auto-detects consent records already on file.'}
            </li>
          </ul>
          <p className="text-sm text-slate-400">
            The Getting Started checklist auto-detects a verified sender and consent
            records from this setup — no manual ticking needed for those steps.
          </p>
          <div className="flex justify-between">
            <button onClick={() => setStep(3)} className={secondaryBtn}>Back</button>
            {onBack && (
              <button onClick={onBack} className={primaryBtn}>Return to checklist</button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
