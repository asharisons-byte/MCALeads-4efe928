import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  addPhoneToSmsOptOuts,
  getContactConsentStatus,
  recordContactConsent,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryDomainsForTest } from '../src/db/domainRepository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetMemoryOnboardingForTest } from '../src/db/onboardingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { createSenderSetupRouter } from '../src/routes/senderSetupRoutes.js';
import {
  parseConsentCsv,
  verifyDomainDns,
  createDomain,
  type TxtResolver,
} from '../src/server/senderSetupService.js';
import { setFirebaseTokenVerifierForTest } from '../src/middleware/auth.js';

async function withServer(
  expressApp: express.Express,
  fn: (baseUrl: string) => Promise<void>
) {
  await new Promise<void>((resolve, reject) => {
    const server = expressApp.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

function resetAll() {
  __resetInMemoryTestState();
  __resetMemorySendersForTest();
  __resetMemoryDomainsForTest();
  __resetMemoryAuditForTest();
  __resetMemoryBillingForTest();
  __resetMemoryOnboardingForTest();
  __resetMemoryUsageForTest();
}

/** Org 1 admin + org 1 SDR + org 2 admin. */
function setup() {
  resetAll();
  return setupTestAuth({
    extraUsers: [
      {
        token: 'sdr-token',
        id: 2,
        uid: 'uid-sdr',
        email: 'sdr@legacy.test',
        displayName: 'Sam SDR',
        role: 'SDR',
        organizationId: 1,
      },
      {
        token: 'org2-admin-token',
        id: 3,
        uid: 'uid-org2-admin',
        email: 'admin@org2.test',
        displayName: 'Org Two Admin',
        role: 'AGENCY_DIRECTOR',
        organizationId: 2,
      },
    ],
  });
}

const headersFor = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});
const admin = () => headersFor('test-admin-token');
const sdr = () => headersFor('sdr-token');
const org2 = () => headersFor('org2-admin-token');

async function call(base: string, method: string, pathName: string, headers: any, body?: any) {
  const res = await fetch(`${base}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

test('MCA-030 sender lifecycle: derive type, attested flow, evidence + proof required, admin-only, audited', async () => {
  const auth = setup();
  try {
    await withServer(app, async (base) => {
      // Non-admin cannot register.
      const forbidden = await call(base, 'POST', '/api/senders', sdr(), { phoneE164: '+18335550100' });
      assert.equal(forbidden.status, 403);

      // Type mismatch rejected (toll-free number claimed as 10DLC).
      const mismatch = await call(base, 'POST', '/api/senders', admin(), {
        phoneE164: '+18335550100',
        senderType: '10dlc',
      });
      assert.equal(mismatch.status, 400);
      assert.equal(mismatch.body.code, 'SENDER_TYPE_MISMATCH');

      // Direct-to-verified rejected: no fake verification.
      const direct = await call(base, 'POST', '/api/senders', admin(), {
        phoneE164: '+18335550100',
        verificationStatus: 'verified',
      });
      assert.equal(direct.status, 400);
      assert.equal(direct.body.code, 'SENDER_VERIFICATION_ATTESTATION_REQUIRED');

      const created = await call(base, 'POST', '/api/senders', admin(), {
        phoneE164: '+1 (833) 555-0100',
        channel: 'both',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const sender = created.body.sender;
      assert.equal(sender.phoneE164, '+18335550100');
      assert.equal(sender.senderType, 'toll_free');
      assert.equal(sender.verificationStatus, 'unverified');
      assert.equal(sender.attestedBy, null);

      // Duplicate registration conflicts.
      const dup = await call(base, 'POST', '/api/senders', admin(), {
        phoneE164: '+18335550100',
        channel: 'both',
      });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.code, 'SENDER_DUPLICATE');

      // unverified -> verified skips pending: invalid transition.
      const skip = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'looks fine',
        proofReference: 'tfv-1',
      });
      assert.equal(skip.status, 409);
      assert.equal(skip.body.code, 'SENDER_INVALID_TRANSITION');

      // Status change without evidence note rejected.
      const noEvidence = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'pending',
      });
      assert.equal(noEvidence.status, 400);
      assert.equal(noEvidence.body.code, 'SENDER_EVIDENCE_REQUIRED');

      // Non-admin cannot attest.
      const sdrPatch = await call(base, 'PATCH', `/api/senders/${sender.id}`, sdr(), {
        verificationStatus: 'pending',
        evidenceNote: 'submitted',
      });
      assert.equal(sdrPatch.status, 403);

      const pending = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'pending',
        evidenceNote: 'Submitted to Telnyx toll-free verification',
      });
      assert.equal(pending.status, 200);
      assert.equal(pending.body.sender.verificationStatus, 'pending');
      assert.equal(pending.body.sender.attestedBy, 'admin@mcaleads.test');
      assert.ok(pending.body.sender.attestedAt);

      // Toll-free cannot verify without proof reference.
      const noProof = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'Telnyx approved it',
      });
      assert.equal(noProof.status, 400);
      assert.equal(noProof.body.code, 'SENDER_PROOF_REQUIRED');

      const verified = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'Telnyx portal shows toll-free verification approved',
        proofReference: 'tfv-123',
      });
      assert.equal(verified.status, 200);
      assert.equal(verified.body.sender.verificationStatus, 'verified');
      assert.equal(verified.body.sender.proofReference, 'tfv-123');
      assert.ok(verified.body.sender.verifiedAt);

      // Verified sender cannot have its proof stripped.
      const strip = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        proofReference: '',
      });
      assert.equal(strip.status, 400);
      assert.equal(strip.body.code, 'SENDER_PROOF_REQUIRED');

      // Suspend -> pending (re-verify) -> rejected flow.
      const suspended = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'suspended',
        evidenceNote: 'Provider flagged the number',
      });
      assert.equal(suspended.body.sender.verificationStatus, 'suspended');
      assert.equal(suspended.body.sender.verifiedAt, null);
      await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'pending',
        evidenceNote: 'Resubmitted to Telnyx',
      });
      const rejected = await call(base, 'PATCH', `/api/senders/${sender.id}`, admin(), {
        verificationStatus: 'rejected',
        evidenceNote: 'Telnyx rejected the use case',
      });
      assert.equal(rejected.body.sender.verificationStatus, 'rejected');

      // Audited: create + each status change.
      const audit = await getAuditStore().list(1, { resourceType: 'sender' });
      const actions = audit.entries.map((e) => e.action);
      assert.ok(actions.includes('sender.create'));
      assert.ok(actions.filter((a) => a === 'sender.verification_status').length >= 4);
      assert.ok(audit.entries.every((e) => e.actorEmail === 'admin@mcaleads.test'));
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 10DLC sender cannot verify without brand_id + campaign_id', async () => {
  const auth = setup();
  try {
    await withServer(app, async (base) => {
      const created = await call(base, 'POST', '/api/senders', admin(), {
        phoneE164: '+12125550100',
        channel: 'sms',
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.sender.senderType, '10dlc');
      const id = created.body.sender.id;
      await call(base, 'PATCH', `/api/senders/${id}`, admin(), {
        verificationStatus: 'pending',
        evidenceNote: 'Brand submitted in Telnyx 10DLC',
      });
      const noBrand = await call(base, 'PATCH', `/api/senders/${id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'Campaign approved',
        campaignId: 'camp-1',
      });
      assert.equal(noBrand.status, 400);
      assert.equal(noBrand.body.code, 'SENDER_10DLC_INCOMPLETE');
      const noCampaign = await call(base, 'PATCH', `/api/senders/${id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'Campaign approved',
        brandId: 'brand-1',
      });
      assert.equal(noCampaign.status, 400);
      assert.equal(noCampaign.body.code, 'SENDER_10DLC_INCOMPLETE');
      const verified = await call(base, 'PATCH', `/api/senders/${id}`, admin(), {
        verificationStatus: 'verified',
        evidenceNote: 'Telnyx shows brand + campaign active, number assigned',
        brandId: 'brand-1',
        campaignId: 'camp-1',
      });
      assert.equal(verified.status, 200);
      assert.equal(verified.body.sender.verificationStatus, 'verified');
      assert.equal(verified.body.sender.brandId, 'brand-1');
      assert.equal(verified.body.sender.campaignId, 'camp-1');
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 sender + domain cross-org isolation', async () => {
  const auth = setup();
  try {
    await withServer(app, async (base) => {
      const sender = (
        await call(base, 'POST', '/api/senders', admin(), { phoneE164: '+18335550101' })
      ).body.sender;
      const domain = (
        await call(base, 'POST', '/api/domains', admin(), { domain: 'acme.example.com' })
      ).body.domain;

      // Org 2 sees neither.
      assert.deepEqual((await call(base, 'GET', '/api/senders', org2())).body.senders, []);
      assert.deepEqual((await call(base, 'GET', '/api/domains', org2())).body.domains, []);

      // Org 2 cannot patch/delete/verify org 1 rows (404, not 403 leak).
      for (const [method, pathName, body] of [
        ['PATCH', `/api/senders/${sender.id}`, { notes: 'x' }],
        ['DELETE', `/api/senders/${sender.id}`, undefined],
        ['PATCH', `/api/domains/${domain.id}`, { notes: 'x' }],
        ['DELETE', `/api/domains/${domain.id}`, undefined],
        ['POST', `/api/domains/${domain.id}/verify`, {}],
        ['POST', `/api/domains/${domain.id}/attest`, { spf: true, dkim: true, dmarc: true, evidenceNote: 'x' }],
      ] as const) {
        const res = await call(base, method, pathName, org2(), body);
        assert.equal(res.status, 404, `${method} ${pathName} -> ${res.status}`);
      }

      // Same number/domain in org 2 is its own row.
      const org2Sender = await call(base, 'POST', '/api/senders', org2(), {
        phoneE164: '+18335550101',
      });
      assert.equal(org2Sender.status, 201);
      assert.notEqual(org2Sender.body.sender.id, sender.id);
      const org2Domain = await call(base, 'POST', '/api/domains', org2(), {
        domain: 'acme.example.com',
      });
      assert.equal(org2Domain.status, 201);

      // Owner delete works and is audited.
      assert.equal((await call(base, 'DELETE', `/api/senders/${sender.id}`, admin())).status, 200);
      assert.equal((await call(base, 'DELETE', `/api/domains/${domain.id}`, admin())).status, 200);
      const audit = await getAuditStore().list(1, {});
      assert.ok(audit.entries.some((e) => e.action === 'sender.delete'));
      assert.ok(audit.entries.some((e) => e.action === 'domain.delete'));
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 domain DNS verify pass/fail/partial with stub resolver; attestation labelled', async () => {
  resetAll();
  const actor = { userId: 1, email: 'admin@mcaleads.test', role: 'AGENCY_DIRECTOR' };
  const domain = await createDomain({
    organizationId: 1,
    actor,
    input: { domain: 'https://Mail.Example.com/path', dkimSelector: 'sel1' },
  });
  assert.equal(domain.domain, 'mail.example.com');
  assert.equal(domain.status, 'unverified');
  assert.equal(domain.spfStatus, 'unknown');

  const goodResolver: TxtResolver = async (hostname) => {
    if (hostname === 'mail.example.com') return [['v=spf1 include:_spf.provider.example -all']];
    if (hostname === 'sel1._domainkey.mail.example.com')
      return [['v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3']];
    if (hostname === '_dmarc.mail.example.com') return [['v=DMARC1; p=none; rua=mailto:dmarc@example.com']];
    const err: any = new Error('not found');
    err.code = 'ENOTFOUND';
    throw err;
  };
  const passed = await verifyDomainDns({ organizationId: 1, actor, id: domain.id!, resolver: goodResolver });
  assert.equal(passed.domain.status, 'verified');
  assert.equal(passed.domain.verificationMethod, 'dns');
  assert.equal(passed.checks.spf.status, 'present');
  assert.equal(passed.checks.dkim.status, 'present');
  assert.equal(passed.checks.dmarc.status, 'present');
  assert.ok(passed.domain.verifiedAt);

  // Records disappear: honest downgrade, not stuck verified.
  const emptyResolver: TxtResolver = async () => {
    const err: any = new Error('no data');
    err.code = 'ENODATA';
    throw err;
  };
  const failed = await verifyDomainDns({ organizationId: 1, actor, id: domain.id!, resolver: emptyResolver });
  assert.equal(failed.domain.status, 'pending');
  assert.equal(failed.domain.verificationMethod, null);
  assert.equal(failed.checks.spf.status, 'missing');
  assert.match(failed.checks.spf.error || '', /No TXT record/);

  // Partial: SPF only -> pending with per-record checklist.
  const partialResolver: TxtResolver = async (hostname) => {
    if (hostname === 'mail.example.com') return [['v=spf1 -all']];
    const err: any = new Error('not found');
    err.code = 'ENOTFOUND';
    throw err;
  };
  const partial = await verifyDomainDns({ organizationId: 1, actor, id: domain.id!, resolver: partialResolver });
  assert.equal(partial.domain.status, 'pending');
  assert.equal(partial.domain.spfStatus, 'present');
  assert.equal(partial.domain.dkimStatus, 'missing');
  assert.equal(partial.domain.dmarcStatus, 'missing');

  // Resolver outage is 'error', never reported as missing/present.
  const brokenResolver: TxtResolver = async () => {
    const err: any = new Error('SERVFAIL');
    err.code = 'ESERVFAIL';
    throw err;
  };
  const broken = await verifyDomainDns({ organizationId: 1, actor, id: domain.id!, resolver: brokenResolver });
  assert.equal(broken.checks.spf.status, 'error');
  assert.notEqual(broken.domain.status, 'verified');
});

test('MCA-030 domain API: no selector cannot DNS-verify; attestation needs evidence + all three', async () => {
  const auth = setup();
  try {
    // Router with stub resolver: SPF+DMARC present, DKIM host present too,
    // but without a selector DKIM is unknown so DNS cannot verify.
    const stubApp = express();
    stubApp.use(express.json());
    stubApp.use(
      '/api',
      createSenderSetupRouter({
        dnsResolver: async (hostname) => {
          if (hostname.startsWith('_dmarc.')) return [['v=DMARC1; p=none']];
          if (hostname.includes('_domainkey.')) return [['v=DKIM1; p=abc']];
          return [['v=spf1 -all']];
        },
      })
    );
    await withServer(stubApp, async (base) => {
      const created = await call(base, 'POST', '/api/domains', admin(), { domain: 'example.com' });
      assert.equal(created.status, 201);
      const id = created.body.domain.id;

      const noSelector = await call(base, 'POST', `/api/domains/${id}/verify`, admin(), {});
      assert.equal(noSelector.status, 200);
      assert.equal(noSelector.body.domain.status, 'pending');
      assert.equal(noSelector.body.checks.dkim.status, 'unknown');
      assert.match(noSelector.body.checks.dkim.error, /selector/);

      // Checklist state cannot be faked via PATCH.
      const fake = await call(base, 'PATCH', `/api/domains/${id}`, admin(), { status: 'verified' });
      assert.equal(fake.status, 400);
      assert.equal(fake.body.code, 'DOMAIN_STATE_NOT_EDITABLE');

      // Attestation requires evidence and all three records.
      const noEvidence = await call(base, 'POST', `/api/domains/${id}/attest`, admin(), {
        spf: true, dkim: true, dmarc: true,
      });
      assert.equal(noEvidence.status, 400);
      assert.equal(noEvidence.body.code, 'DOMAIN_EVIDENCE_REQUIRED');
      const partial = await call(base, 'POST', `/api/domains/${id}/attest`, admin(), {
        spf: true, dkim: false, dmarc: true, evidenceNote: 'checked registrar',
      });
      assert.equal(partial.status, 400);
      assert.equal(partial.body.code, 'DOMAIN_ATTESTATION_INCOMPLETE');

      const attested = await call(base, 'POST', `/api/domains/${id}/attest`, admin(), {
        spf: true, dkim: true, dmarc: true,
        evidenceNote: 'Checked SPF/DKIM/DMARC TXT records at the DNS host',
      });
      assert.equal(attested.status, 200);
      assert.equal(attested.body.domain.status, 'verified');
      assert.equal(attested.body.domain.verificationMethod, 'attestation');
      assert.equal(attested.body.domain.spfStatus, 'attested');
      assert.equal(attested.body.domain.attestedBy, 'admin@mcaleads.test');

      // Setting a selector then DNS-verifying observes real records.
      await call(base, 'PATCH', `/api/domains/${id}`, admin(), { dkimSelector: 'default' });
      const dnsVerified = await call(base, 'POST', `/api/domains/${id}/verify`, admin(), {});
      assert.equal(dnsVerified.body.domain.status, 'verified');
      assert.equal(dnsVerified.body.domain.verificationMethod, 'dns');
      assert.equal(dnsVerified.body.domain.spfStatus, 'present');
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 consent import rejects missing proof/source/date, suppression wins, idempotent', async () => {
  const auth = setup();
  try {
    await withServer(app, async (base) => {
      await addPhoneToSmsOptOuts('+12125550199', 'inbound_stop', 1);
      await recordContactConsent({
        phone: '+12125550198',
        organizationId: 1,
        channel: 'sms',
        status: 'revoked',
        source: 'manual',
      });

      const rows = [
        { phone: '+12125550100', source: 'website-form', consent_date: '2026-12-01', proof: 'form-1' },
        { phone: '+12125550101', source: 'website-form', consent_date: '2026-12-01' },
        { phone: '+12125550102', consent_date: '2026-12-01', proof: 'form-3' },
        { phone: '+12125550103', source: 'website-form', proof: 'form-4' },
        { phone: '+12125550104', source: 'website-form', consent_date: '2999-01-01', proof: 'form-5' },
        { phone: 'not-a-phone', source: 'website-form', consent_date: '2026-12-01', proof: 'form-6' },
        { phone: '+12125550199', source: 'website-form', consent_date: '2026-12-01', proof: 'form-7' },
        { phone: '+12125550198', source: 'website-form', consent_date: '2026-12-01', proof: 'form-8' },
      ];
      // Non-admin cannot import.
      assert.equal(
        (await call(base, 'POST', '/api/onboarding/consent-import', sdr(), { rows })).status,
        403
      );

      const first = await call(base, 'POST', '/api/onboarding/consent-import', admin(), { rows });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const report = first.body.report;
      assert.equal(report.total, 8);
      assert.equal(report.imported, 1);
      assert.equal(report.rejected, 5);
      assert.equal(report.suppressed, 2);
      assert.equal(report.duplicates, 0);
      const byRow = Object.fromEntries(report.rows.map((r: any) => [r.row, r]));
      assert.match(byRow[2].errors.join(' '), /proof is required/);
      assert.match(byRow[3].errors.join(' '), /source is required/);
      assert.match(byRow[4].errors.join(' '), /consent_date is required/);
      assert.match(byRow[5].errors.join(' '), /future/);
      assert.equal(byRow[7].status, 'suppressed');
      assert.equal(byRow[8].status, 'suppressed');

      // Imported consent is granted; suppressed numbers are not.
      assert.equal((await getContactConsentStatus('+12125550100', 1, 'sms')).status, 'granted');
      assert.notEqual((await getContactConsentStatus('+12125550199', 1, 'sms')).status, 'granted');
      assert.equal((await getContactConsentStatus('+12125550198', 1, 'sms')).status, 'revoked');

      // Idempotent re-import: valid row becomes duplicate, counts stable.
      const second = await call(base, 'POST', '/api/onboarding/consent-import', admin(), { rows });
      assert.equal(second.body.report.imported, 0);
      assert.equal(second.body.report.duplicates, 1);
      assert.equal(second.body.report.rejected, 5);
      assert.equal(second.body.report.suppressed, 2);

      // Audited counts.
      const audit = await getAuditStore().list(1, { action: 'consent.import' });
      assert.equal(audit.total, 2);
      assert.equal((audit.entries[0] as any).newData?.imported ?? 0, 0);

      // CSV import path (quoted proof with comma).
      const csv = [
        'phone,source,consent_date,proof',
        '+12125550110,trade-show,2026-11-15,"badge scan, booth 4"',
        '+12125550111,trade-show,2026-11-15,',
      ].join('\n');
      const csvRes = await call(base, 'POST', '/api/onboarding/consent-import', admin(), { csv });
      assert.equal(csvRes.body.report.imported, 1);
      assert.equal(csvRes.body.report.rejected, 1);
      assert.equal((await getContactConsentStatus('+12125550110', 1, 'sms')).status, 'granted');
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 consent CSV parser handles quoted commas and headers', () => {
  const rows = parseConsentCsv(
    'phone,source,consent_date,proof\n+12125550100,"web, form",2026-12-01,"a ""quoted"" proof"\n'
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'web, form');
  assert.equal(rows[0].proof, 'a "quoted" proof');
});

test('MCA-030 agency settings are org-scoped: new org never sees legacy settings', async () => {
  const auth = setup();
  try {
    await withServer(app, async (base) => {
      // Legacy org updates its settings.
      const put1 = await call(base, 'PUT', '/api/settings/agency', admin(), {
        companyName: 'Legacy Org Co',
        timezone: 'America/New_York',
        organizationId: 2, // smuggling attempt must be ignored
        id: 999,
      });
      assert.equal(put1.status, 200);
      assert.equal(put1.body.settings.companyName, 'Legacy Org Co');
      assert.equal(put1.body.settings.organizationId, 1);

      // Org 2 gets its own defaults, not legacy branding.
      const get2 = await call(base, 'GET', '/api/settings/agency', org2());
      assert.equal(get2.status, 200);
      assert.notEqual(get2.body.settings.companyName, 'Legacy Org Co');
      assert.equal(get2.body.settings.companyName, '');
      assert.equal(get2.body.settings.organizationId, 2);
      assert.notEqual(get2.body.settings.timezone, 'America/New_York');

      // Org 2 update does not touch org 1.
      const put2 = await call(base, 'PUT', '/api/settings/agency', org2(), {
        companyName: 'Org Two Co',
      });
      assert.equal(put2.body.settings.companyName, 'Org Two Co');
      const get1 = await call(base, 'GET', '/api/settings/agency', admin());
      assert.equal(get1.body.settings.companyName, 'Legacy Org Co');
      const get2Again = await call(base, 'GET', '/api/settings/agency', org2());
      assert.equal(get2Again.body.settings.companyName, 'Org Two Co');
    });
  } finally {
    auth.cleanup();
  }
});

test('MCA-030 self-serve signup org gets its own agency settings (workspace name)', async () => {
  resetAll();
  const tokens = new Map<string, any>([
    [
      'founder-token',
      { uid: 'uid-founder-wizard', email: 'founder@wizard.test', name: 'Wanda Wizard', email_verified: true },
    ],
  ]);
  setFirebaseTokenVerifierForTest((token) => tokens.get(token) || null);
  try {
    await withServer(app, async (base) => {
      const signup = await call(base, 'POST', '/api/onboarding/signup', headersFor('founder-token'), {
        workspaceName: 'Wizard Agency',
      });
      assert.equal(signup.status, 201, JSON.stringify(signup.body));
      const settings = await call(base, 'GET', '/api/settings/agency', headersFor('founder-token'));
      assert.equal(settings.status, 200);
      assert.equal(settings.body.settings.companyName, 'Wizard Agency');
      assert.equal(settings.body.settings.organizationId, signup.body.organization.id);
    });
  } finally {
    setFirebaseTokenVerifierForTest(null);
  }
});

test('MCA-030 migration 0011 append + schema + wizard UI wiring', () => {
  const root = process.cwd();
  const migration = fs.readFileSync(
    path.join(root, 'drizzle/0011_sprint3_billing_onboarding.sql'),
    'utf8'
  );
  assert.match(migration, /CREATE TABLE IF NOT EXISTS "domain_identities"/);
  assert.match(migration, /"organization_id" integer NOT NULL REFERENCES "organizations"\("id"\)/);
  assert.match(migration, /ALTER TABLE "domain_identities" FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /CREATE POLICY "tenant_isolation" ON "domain_identities"/);
  assert.match(migration, /ALTER TABLE "sender_identities" ADD COLUMN IF NOT EXISTS "proof_reference"/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS "attested_by"/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS "evidence_note"/);

  const schema = fs.readFileSync(path.join(root, 'src/db/schema.ts'), 'utf8');
  assert.match(schema, /export const domainIdentities = pgTable\(\s*'domain_identities'/);
  assert.match(schema, /proofReference: text\('proof_reference'\)/);

  const wizard = fs.readFileSync(
    path.join(root, 'src/components/SenderSetupWizard.tsx'),
    'utf8'
  );
  for (const text of [
    'Sending number',
    'Type & verification',
    'Email domain DNS',
    'Consent import',
    'Telnyx toll-free verification',
    '10DLC brand',
    'v=spf1',
    'v=DKIM1',
    'v=DMARC1',
    '/api/onboarding/consent-import',
    'unverified',
  ]) {
    assert.ok(wizard.includes(text), `wizard must include: ${text}`);
  }
  const onboarding = fs.readFileSync(
    path.join(root, 'src/components/OnboardingView.tsx'),
    'utf8'
  );
  assert.match(onboarding, /SenderSetupWizard/);
  assert.match(onboarding, /Open setup wizard/);
});
