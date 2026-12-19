/**
 * E2E critical flows (Sprint 7 batch C, MCA-060).
 *
 * In-process HTTP against the real Express app with test doubles:
 * Firebase token verification is stubbed, all stores are the
 * in-memory mirrors, and provider HTTP (Telnyx) is intercepted by a
 * fetch mock that counts calls. No real network, keys, sends or
 * calls. Stripe is not configured: the money path asserts the honest
 * local-trial state (no Stripe subscription is faked).
 *
 * Run alone with: npm run test:e2e
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  __upsertInMemoryUserForTest,
} from '../src/db/repository.js';
import {
  __resetInMemoryJobStoreForTest,
  getJobStore,
} from '../src/db/jobQueueRepository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
} from '../src/db/sprint2Repository.js';
import {
  __resetMemoryBillingForTest,
  getSubscriptionByOrg,
} from '../src/db/billingRepository.js';
import { __resetMemoryOnboardingForTest } from '../src/db/onboardingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetMemoryPublicApiForTest } from '../src/db/publicApiRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { setFirebaseTokenVerifierForTest, type FirebaseUser } from '../src/middleware/auth.js';
import { createMigrationRouter } from '../src/routes/migrationRoutes.js';
import { InMemoryAuditStore } from '../src/server/auditLog.js';
import {
  getRegisteredMigration,
  migrationConfirmText,
  type MigrationExecutor,
} from '../src/server/migrationRunner.js';
import {
  FEATURE_FLAGS,
  featureFlagSnapshot,
  isFeatureEnabled,
} from '../src/server/featureFlags.js';

process.env.TELNYX_FROM_NUMBER = '+18333130053';
process.env.TELNYX_MESSAGING_PROFILE_ID = 'test-messaging-profile-id';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => { server.closeAllConnections?.(); server.close(() => resolve()); })
        .catch((err) => { server.closeAllConnections?.(); server.close(() => reject(err)); });
    });
    server.on('error', reject);
  });
}

const bearer = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

async function call(base: string, method: string, pathName: string, headers: any, body?: any) {
  const res = await fetch(`${base}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

function resetStores() {
  __resetInMemoryTestState();
  __resetInMemoryJobStoreForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryBillingForTest();
  __resetMemoryOnboardingForTest();
  __resetMemoryUsageForTest();
  __resetMemoryPublicApiForTest();
  __resetMemoryLeadManagementForTest();
}

/** Intercept provider HTTP; returns call counter + restore fn. */
function mockTelnyxFetch() {
  const originalFetch = globalThis.fetch;
  const state = { telnyxCalls: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telnyx.com/')) {
      state.telnyxCalls += 1;
      return new Response(JSON.stringify({ data: { id: 'msg_e2e_1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;
  return { state, restore: () => { globalThis.fetch = originalFetch; } };
}

function snapshotEnv(keys: string[]) {
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

test('E2E login/org isolation + lead CRUD over HTTP', async () => {
  resetStores();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'e2e-org2-token', id: 30, uid: 'uid-e2e-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  try {
    await withServer(async (base) => {
      // Unauthenticated and unknown-token requests fail closed.
      assert.equal((await call(base, 'GET', '/api/leads', {})).status, 401);
      assert.equal((await call(base, 'GET', '/api/leads', bearer('not-a-token'))).status, 401);
      assert.equal((await call(base, 'GET', '/api/users/me', {})).status, 401);

      const me = await call(base, 'GET', '/api/users/me', bearer(auth.adminToken));
      assert.equal(me.status, 200);
      assert.equal(me.body.organizationId, 1);

      // Create (org is taken from the session, never the body).
      const created = await call(base, 'POST', '/api/leads', bearer(auth.adminToken), {
        business_name: 'E2E Roofing Co',
        contact_name: 'Erin Example',
        phone: '(503) 555-0142',
        email: 'erin@e2e-roofing.test',
        city: 'Portland',
        organizationId: 2,
      });
      assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
      const lead = created.body.lead;
      assert.ok(lead?.id, 'created lead has an id');
      assert.equal(Number(lead.organizationId ?? 1), 1, 'body organizationId is ignored');

      // Read own, cross-org denied with no data leaked.
      const own = await call(base, 'GET', `/api/leads/${lead.id}`, bearer(auth.adminToken));
      assert.equal(own.status, 200);
      assert.equal(own.body.lead.businessName ?? own.body.lead.business_name, 'E2E Roofing Co');
      const cross = await call(base, 'GET', `/api/leads/${lead.id}`, bearer('e2e-org2-token'));
      assert.ok([403, 404].includes(cross.status), `cross-org read denied (${cross.status})`);
      assert.ok(!JSON.stringify(cross.body).includes('E2E Roofing Co'), 'no cross-org data leaked');
      const crossList = await call(base, 'GET', '/api/leads', bearer('e2e-org2-token'));
      assert.ok(!JSON.stringify(crossList.body).includes('E2E Roofing Co'));

      // Update own; cross-org update denied.
      const updated = await call(base, 'PUT', `/api/leads/${lead.id}`, bearer(auth.adminToken), {
        city: 'Eugene',
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      const reread = await call(base, 'GET', `/api/leads/${lead.id}`, bearer(auth.adminToken));
      assert.equal(reread.body.lead.city, 'Eugene');
      const crossUpdate = await call(base, 'PUT', `/api/leads/${lead.id}`, bearer('e2e-org2-token'), {
        city: 'Salem',
      });
      assert.ok([403, 404].includes(crossUpdate.status));

      // Delete own (soft), cross-org delete denied first.
      const crossDelete = await call(base, 'DELETE', `/api/leads/${lead.id}`, bearer('e2e-org2-token'));
      assert.ok([403, 404].includes(crossDelete.status));
      const deleted = await call(base, 'DELETE', `/api/leads/${lead.id}`, bearer(auth.adminToken));
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
      assert.equal(deleted.body.success, true);
    });
  } finally {
    auth.cleanup();
  }
});

test('E2E consent-gated SMS: unconsented refused, zero jobs, zero provider calls', async () => {
  resetStores();
  const restoreEnv = snapshotEnv([
    'TELNYX_API_KEY', 'COMPLIANCE_QUIET_HOURS_START', 'COMPLIANCE_QUIET_HOURS_END',
  ]);
  process.env.TELNYX_API_KEY = 'test-telnyx-key-not-real';
  // Disable quiet hours for determinism (start == end = no window).
  process.env.COMPLIANCE_QUIET_HOURS_START = '8';
  process.env.COMPLIANCE_QUIET_HOURS_END = '8';
  const auth = setupTestAuth();
  const telnyx = mockTelnyxFetch();
  try {
    await withServer(async (base) => {
      const created = await call(base, 'POST', '/api/leads', bearer(auth.adminToken), {
        business_name: 'No Consent Co',
        phone: '+17135550177',
      });
      const lead = created.body.lead;

      const blocked = await call(base, 'POST', '/api/sms/send', bearer(auth.adminToken), {
        to: '+17135550177',
        leadId: lead.leadId ?? lead.id,
        content: 'Hello from E2E',
        idempotencyKey: 'e2e-consent-blocked-1',
      });
      assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
      assert.equal(blocked.body.code, 'CONSENT_REQUIRED');
      assert.equal(telnyx.state.telnyxCalls, 0, 'provider never called for a blocked send');
      const jobs = await getJobStore().listJobs(1);
      assert.equal(jobs.total, 0, 'blocked send enqueues zero jobs');

      // Record consent, then the same send reaches the (mocked) provider.
      const consent = await call(base, 'POST', '/api/consents', bearer(auth.adminToken), {
        phone: '+17135550177',
        source: 'website_form',
        method: 'web_form',
        capturedAt: '2026-12-16T00:00:00Z',
      });
      assert.equal(consent.status, 200, JSON.stringify(consent.body));
      const allowed = await call(base, 'POST', '/api/sms/send', bearer(auth.adminToken), {
        to: '+17135550177',
        leadId: lead.leadId ?? lead.id,
        content: 'Hello from E2E',
        idempotencyKey: 'e2e-consent-allowed-1',
      });
      assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
      assert.equal(telnyx.state.telnyxCalls, 1);
    });
  } finally {
    telnyx.restore();
    restoreEnv();
    auth.cleanup();
  }
});

test('E2E migration runner: status, confirm gate, apply 0015 (mock executor), idempotent re-run', async () => {
  resetStores();
  const migration = getRegisteredMigration('0015')!;
  assert.ok(migration, '0015 is registered');
  const present = new Set<string>();
  const executed: string[] = [];
  const executor: MigrationExecutor = {
    async query(text: string, params?: unknown[]) {
      const sql = text.trim();
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('information_schema.tables')) {
        const wanted = (params?.[0] as string[]) || [];
        return { rows: wanted.filter((t) => present.has(t)).map((table_name) => ({ table_name })) };
      }
      if (/FROM leads\b/.test(sql)) return { rows: [{ total: 3, in_org: 3 }] };
      const create = /CREATE TABLE IF NOT EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(sql);
      if (create) present.add(create[1]);
      executed.push(sql);
      return { rows: [] };
    },
    takeNotices: () => [],
  };
  const audit = new InMemoryAuditStore();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'e2e-sdr-token', id: 21, uid: 'uid-e2e-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
    ],
  });
  const migApp = express();
  migApp.use(express.json());
  migApp.use('/api', createMigrationRouter({ createExecutor: async () => executor, auditStore: audit }));
  const server = migApp.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // SDR cannot inspect or run migrations.
    assert.equal((await call(base, 'GET', '/api/admin/migrations/status?migration=0015', bearer('e2e-sdr-token'))).status, 403);

    const status = await call(base, 'GET', '/api/admin/migrations/status?migration=0015', bearer(auth.adminToken));
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.confirmText, migrationConfirmText('0015'));
    assert.ok(status.body.available.some((m: any) => m.id === '0015'));

    // Wrong confirmation: denied, nothing executed.
    const denied = await call(base, 'POST', '/api/admin/migrations/run', bearer(auth.adminToken), {
      migration: '0015', confirm: 'APPLY',
    });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.code, 'MIGRATION_CONFIRM_MISMATCH');
    assert.equal(executed.length, 0, 'confirm gate runs before any SQL');

    // Correct confirmation applies against the mock executor only.
    const applied = await call(base, 'POST', '/api/admin/migrations/run', bearer(auth.adminToken), {
      migration: '0015', confirm: migrationConfirmText('0015'),
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.ok(executed.length > 0);
    for (const table of migration.tables) {
      assert.ok(present.has(table), `0015 creates ${table}`);
    }

    // Re-run is idempotent (same statement count, still success).
    const before = executed.length;
    const rerun = await call(base, 'POST', '/api/admin/migrations/run', bearer(auth.adminToken), {
      migration: '0015', confirm: migrationConfirmText('0015'),
    });
    assert.equal(rerun.status, 200);
    assert.equal(executed.length - before, before, 're-run executes the same idempotent statements');

    // Unknown migration is refused; caller can never supply SQL.
    const unknown = await call(base, 'POST', '/api/admin/migrations/run', bearer(auth.adminToken), {
      migration: '9999', confirm: 'APPLY 9999',
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, 'MIGRATION_NOT_REGISTERED');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    auth.cleanup();
  }
});

test('E2E API key auth: valid, invalid, scope-denied, revoked', async () => {
  resetStores();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'e2e-manager-token', id: 22, uid: 'uid-e2e-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
    ],
  });
  try {
    await withServer(async (base) => {
      await call(base, 'POST', '/api/leads', bearer(auth.adminToken), {
        business_name: 'Api Key Co', phone: '(503) 555-0160', email: 'a@apikey.test',
      });
      const created = await call(base, 'POST', '/api/integrations/api/keys', bearer('e2e-manager-token'), {
        name: 'E2E read key', scopes: ['leads:read'],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const key = created.body.key;
      assert.match(key, /^mca_live_/);
      const keyHeaders = { 'Content-Type': 'application/json', 'X-Api-Key': key };

      const ok = await call(base, 'GET', '/api/v1/leads', keyHeaders);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.total, 1);

      const invalid = await call(base, 'GET', '/api/v1/leads', {
        'Content-Type': 'application/json', 'X-Api-Key': 'mca_live_invalidinvalidinvalid',
      });
      assert.equal(invalid.status, 401);

      const scopeDenied = await call(base, 'POST', '/api/v1/leads', keyHeaders, {
        businessName: 'Scope Denied Co',
      });
      assert.equal(scopeDenied.status, 403);
      assert.equal(scopeDenied.body.code, 'API_SCOPE_DENIED');

      const revoked = await call(
        base, 'POST', `/api/integrations/api/keys/${created.body.apiKey.id}/revoke`,
        bearer('e2e-manager-token')
      );
      assert.equal(revoked.status, 200);
      const afterRevoke = await call(base, 'GET', '/api/v1/leads', keyHeaders);
      assert.equal(afterRevoke.status, 401);
      assert.equal(afterRevoke.body.code, 'API_CREDENTIAL_REVOKED');
    });
  } finally {
    auth.cleanup();
  }
});

test('E2E money path: signup -> local trial -> import -> send blocked (Stripe/provider mocked)', async () => {
  resetStores();
  const restoreEnv = snapshotEnv([
    'TELNYX_API_KEY', 'COMPLIANCE_QUIET_HOURS_START', 'COMPLIANCE_QUIET_HOURS_END',
    'STRIPE_SECRET_KEY', 'BILLING_PLANS_JSON',
  ]);
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.BILLING_PLANS_JSON;
  process.env.TELNYX_API_KEY = 'test-telnyx-key-not-real';
  process.env.COMPLIANCE_QUIET_HOURS_START = '8';
  process.env.COMPLIANCE_QUIET_HOURS_END = '8';
  __upsertInMemoryUserForTest({
    id: 1, uid: 'uid-e2e-legacy', email: 'admin@legacy.test',
    displayName: 'Legacy Admin', role: 'AGENCY_DIRECTOR', status: 'active', organizationId: 1,
  });
  const tokens = new Map<string, FirebaseUser>([
    ['e2e-founder-token', {
      uid: 'uid-e2e-founder', email: 'founder@newagency.test',
      name: 'Fay Founder', email_verified: true,
    }],
  ]);
  setFirebaseTokenVerifierForTest((token) => tokens.get(token) || null);
  const telnyx = mockTelnyxFetch();
  try {
    await withServer(async (base) => {
      const signup = await call(base, 'POST', '/api/onboarding/signup', bearer('e2e-founder-token'), {
        workspaceName: 'New Agency E2E',
      });
      assert.equal(signup.status, 201, JSON.stringify(signup.body));
      const orgId = signup.body.organization.id;
      assert.ok(orgId > 1);
      assert.equal(signup.body.subscription.planId, 'trial');
      assert.equal(signup.body.subscription.status, 'trialing');
      // Honest: Stripe is unconfigured, so this is a local trial only.
      const sub = await getSubscriptionByOrg(orgId);
      assert.equal(sub?.stripeSubscriptionId, null);

      const imported = await call(base, 'POST', '/api/leads/batch-import', bearer('e2e-founder-token'), {
        rows: [
          { business_name: 'Imported One', phone: '(503) 555-0171', email: 'one@imported.test' },
          { business_name: 'Imported Two', phone: '(503) 555-0172', email: 'two@imported.test' },
        ],
        meta: { fileName: 'e2e-import.csv' },
      });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      assert.equal(imported.body.insertedCount, 2);

      const leads = await call(base, 'GET', '/api/leads', bearer('e2e-founder-token'));
      assert.ok(JSON.stringify(leads.body).includes('Imported One'));

      // Imported leads have no consent: the first send is blocked,
      // with zero provider calls and zero queued jobs in the new org.
      const blocked = await call(base, 'POST', '/api/sms/send', bearer('e2e-founder-token'), {
        to: '+15035550171',
        content: 'Welcome from New Agency',
        idempotencyKey: 'e2e-money-path-blocked-1',
      });
      assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
      assert.equal(blocked.body.code, 'CONSENT_REQUIRED');
      assert.equal(telnyx.state.telnyxCalls, 0);
      assert.equal((await getJobStore().listJobs(orgId)).total, 0);
    });
  } finally {
    telnyx.restore();
    setFirebaseTokenVerifierForTest(null);
    restoreEnv();
  }
});

test('E2E feature-flag seam: honest defaults, env override, SSO legacy switch, health snapshot', async () => {
  // Defaults reflect shipped behaviour; SSO stays off.
  assert.equal(isFeatureEnabled('public_api', {}), true);
  assert.equal(isFeatureEnabled('client_portal', {}), true);
  assert.equal(isFeatureEnabled('sso', {}), false);
  assert.equal(isFeatureEnabled('not_a_flag', {}), false, 'unknown flags fail closed');
  // Explicit override wins; garbage values fall back to the default.
  assert.equal(isFeatureEnabled('public_api', { MCA_FEATURE_PUBLIC_API: 'false' }), false);
  assert.equal(isFeatureEnabled('sso', { MCA_FEATURE_SSO: 'true' }), true);
  assert.equal(isFeatureEnabled('sso', { MCA_FEATURE_SSO: 'banana' }), false);
  // Pre-existing SSO switch is honoured as the same source of truth.
  assert.equal(isFeatureEnabled('sso', { MCA_SSO_ENABLED: 'true' }), true);
  assert.equal(
    isFeatureEnabled('sso', { MCA_SSO_ENABLED: 'true', MCA_FEATURE_SSO: 'false' }),
    false,
    'explicit flag override beats the legacy switch'
  );
  const snapshot = featureFlagSnapshot({});
  assert.deepEqual(Object.keys(snapshot).sort(), FEATURE_FLAGS.map((f) => f.name).sort());

  resetStores();
  await withServer(async (base) => {
    const health = await call(base, 'GET', '/api/health', {});
    assert.equal(health.status, 200);
    assert.equal(typeof health.body.featureFlags.public_api, 'boolean');
    assert.equal(typeof health.body.featureFlags.sso, 'boolean');
  });
});
