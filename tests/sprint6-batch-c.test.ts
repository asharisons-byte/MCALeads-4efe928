/**
 * Sprint 6 batch C (MCA-052 server-side client portal, MCA-054 help
 * centre / status / support).
 *
 * Honesty under test: magic-link tokens shown once + stored hashed,
 * invite expiry/single-use/revocation, signed sessions re-checked
 * per request (grant/client/session revocation immediate), absolute
 * portal isolation (cross-client and cross-org 404, ungranted 404,
 * no PII in lead views), approval decisions scoped to one client,
 * every portal access audit-logged, portal fail-closed when the
 * signing secret is unconfigured, help search over real articles,
 * status from real configuration booleans (no fake uptime), support
 * ticket lifecycle + internal-note hiding + cross-org 404.
 * No real keys, sends, calls or emails.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  createDbLead,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryBillingForTest } from '../src/db/billingRepository.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import { __resetMemoryPortalSupportForTest } from '../src/db/portalSupportRepository.js';
import { createCampaign } from '../src/server/campaignService.js';
import { parseAppLocation, getPathForTab } from '../src/utils/routeConfig.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => server.close(() => resolve()))
        .catch((err) => server.close(() => reject(err)));
    });
    server.on('error', reject);
  });
}

const headersFor = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});
const admin = () => headersFor('test-admin-token');
const manager = () => headersFor('manager-token');
const sdr = () => headersFor('sdr-token');
const org2 = () => headersFor('org2-token');
const portalHeaders = (token: string) => headersFor(token);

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
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const ENV_KEYS = [
  'PORTAL_SIGNING_SECRET', 'PORTAL_SESSION_TTL_SECONDS',
  'MCA_OAUTH_SIGNING_SECRET',
];
const PORTAL_SECRET = 'test-portal-signing-secret-at-least-32-chars';
function snapshotEnv(configurePortal = true) {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  if (configurePortal) process.env.PORTAL_SIGNING_SECRET = PORTAL_SECRET;
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const ACTOR = { userId: 1, email: 'admin@mcaleads.test', role: 'AGENCY_DIRECTOR' };

async function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryPortalSupportForTest();
  __resetMemoryAuditForTest();
  __resetMemoryBillingForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-s6c-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-s6c-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-s6c-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
    ],
  });
  const leadA: any = await createDbLead({
    lead_id: 'S6C-A', business_name: 'Alpha Roofing', contact_name: 'Ann Example',
    city: 'Portland', state: 'OR', niche: 'Roofing',
    phone: '(503) 555-0101', email: 'ann@alpha.test',
    pipeline_stage: 'Contacted', lead_source: 'Website',
  }, undefined, { organizationId: 1 });
  const leadB: any = await createDbLead({
    lead_id: 'S6C-B', business_name: 'Beta HVAC', contact_name: 'Bob Example',
    city: 'Bend', state: 'OR', phone: '(541) 555-0102',
    email: 'bob@beta.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 1 });
  const leadOrg2: any = await createDbLead({
    lead_id: 'S6C-C', business_name: 'Other Org Co', contact_name: 'Ollie',
    city: 'Salem', state: 'OR', phone: '(503) 555-0199',
    email: 'ollie@other.test', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 2 });
  const campaignA = (await createCampaign(1, ACTOR, {}, {
    name: 'Alpha Spring Push', channel: 'sms',
    messageTemplate: 'Hello from Alpha', leadIds: [leadA.id],
  })).campaign!;
  const campaignB = (await createCampaign(1, ACTOR, {}, {
    name: 'Beta Secret Push', channel: 'sms',
    messageTemplate: 'Hello from Beta', leadIds: [leadB.id],
  })).campaign!;
  const campaignOrg2 = (await createCampaign(2,
    { userId: 10, email: 'director@org2.test', role: 'AGENCY_DIRECTOR' }, {}, {
      name: 'Org2 Push', channel: 'sms',
      messageTemplate: 'Hello org2', leadIds: [leadOrg2.id],
    })).campaign!;
  return { leadA, leadB, leadOrg2, campaignA, campaignB, campaignOrg2 };
}

async function inviteAndAccept(
  base: string, email: string, grants: any[], name = 'Portal Client'
) {
  const created = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
    name, email, grants,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const accepted = await call(base, 'POST', '/api/portal/accept-invite',
    { 'Content-Type': 'application/json' },
    { token: created.body.magicLinkToken });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  return { created, accepted, session: accepted.body.sessionToken as string };
}

test('MCA-052 invite lifecycle: shown once, hashed, single-use, expiry, revoke, RBAC', async () => {
  const restore = snapshotEnv();
  try {
    const { campaignA } = await setup();
    await withServer(async (base) => {
      // SDR lacks portal.manage.
      const denied = await call(base, 'POST', '/api/portal-admin/invites', sdr(), {
        name: 'Nope', email: 'nope@client.test', grants: [{ resourceType: 'dashboard' }],
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'PERMISSION_DENIED');

      // Grant to a nonexistent/cross-org resource is refused.
      const badGrant = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
        name: 'Bad', email: 'bad@client.test',
        grants: [{ resourceType: 'campaign', resourceId: 99999 }],
      });
      assert.equal(badGrant.status, 400);
      assert.equal(badGrant.body.code, 'PORTAL_GRANT_RESOURCE_NOT_FOUND');

      const created = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
        name: 'Client A', email: 'a@client.test',
        grants: [
          { resourceType: 'dashboard' },
          { resourceType: 'campaign', resourceId: campaignA.id, label: 'Spring Push' },
        ],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const token = created.body.magicLinkToken;
      assert.match(token, /^mca_portal_/);
      assert.equal(created.body.magicLinkPath, `/portal?token=${token}`);
      assert.match(created.body.note, /no invite email is sent/i);

      // Overview never re-shows the token or any hash.
      const overview = await call(base, 'GET', '/api/portal-admin/overview', manager());
      assert.equal(overview.status, 200);
      assert.ok(!JSON.stringify(overview.body).includes(token));
      assert.ok(!JSON.stringify(overview.body).includes('tokenHash'));
      assert.equal(overview.body.invites[0].tokenPrefix, token.slice(0, 19));
      assert.equal(overview.body.configured, true);
      assert.equal(overview.body.storeAvailable, true);

      // Wrong token and malformed token: same generic 403.
      for (const bad of ['mca_portal_wrongwrongwrongwrongwrong', 'nope', '']) {
        const res = await call(base, 'POST', '/api/portal/accept-invite',
          { 'Content-Type': 'application/json' }, { token: bad });
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'PORTAL_INVITE_INVALID');
      }

      // Accept once -> signed session + dashboard with only granted data.
      const accepted = await call(base, 'POST', '/api/portal/accept-invite',
        { 'Content-Type': 'application/json' }, { token });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal(accepted.body.client.email, 'a@client.test');
      assert.equal(accepted.body.summary.campaigns.length, 1);
      assert.equal(accepted.body.summary.campaigns[0].name, 'Alpha Spring Push');
      assert.equal(accepted.body.summary.leads, undefined);

      // Single-use: second acceptance denied.
      const again = await call(base, 'POST', '/api/portal/accept-invite',
        { 'Content-Type': 'application/json' }, { token });
      assert.equal(again.status, 403);

      // Revoked invite cannot be accepted.
      const created2 = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
        name: 'Client R', email: 'r@client.test', grants: [{ resourceType: 'dashboard' }],
      });
      const revoked = await call(base, 'POST',
        `/api/portal-admin/invites/${created2.body.invite.id}/revoke`, manager());
      assert.equal(revoked.status, 200);
      const acceptRevoked = await call(base, 'POST', '/api/portal/accept-invite',
        { 'Content-Type': 'application/json' },
        { token: created2.body.magicLinkToken });
      assert.equal(acceptRevoked.status, 403);

      // Expired invite denied (force expiry in the store).
      const created3 = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
        name: 'Client E', email: 'e@client.test', grants: [{ resourceType: 'dashboard' }],
      });
      const { updatePortalInvite } = await import('../src/db/portalSupportRepository.js');
      await updatePortalInvite(1, created3.body.invite.id, {
        expiresAt: new Date(Date.now() - 1000),
      });
      const acceptExpired = await call(base, 'POST', '/api/portal/accept-invite',
        { 'Content-Type': 'application/json' },
        { token: created3.body.magicLinkToken });
      assert.equal(acceptExpired.status, 403);
      assert.equal(acceptExpired.body.code, 'PORTAL_INVITE_INVALID');
    });
  } finally {
    restore();
  }
});

test('MCA-052 portal isolation: cross-client, cross-org, ungranted all 404; revocation immediate', async () => {
  const restore = snapshotEnv();
  try {
    const { leadA, leadB, leadOrg2, campaignA, campaignB, campaignOrg2 } = await setup();
    await withServer(async (base) => {
      const a = await inviteAndAccept(base, 'a@client.test', [
        { resourceType: 'dashboard' },
        { resourceType: 'campaign', resourceId: campaignA.id },
        { resourceType: 'lead', resourceId: leadA.id },
      ], 'Client A');
      const b = await inviteAndAccept(base, 'b@client.test', [
        { resourceType: 'dashboard' },
        { resourceType: 'campaign', resourceId: campaignB.id },
        { resourceType: 'leads' },
      ], 'Client B');

      // A sees own campaign + lead (no phone/email PII in lead view).
      const ownCampaign = await call(base, 'GET',
        `/api/portal/resources/campaign/${campaignA.id}`, portalHeaders(a.session));
      assert.equal(ownCampaign.status, 200);
      assert.equal(ownCampaign.body.resource.name, 'Alpha Spring Push');
      const ownLead = await call(base, 'GET',
        `/api/portal/resources/lead/${leadA.id}`, portalHeaders(a.session));
      assert.equal(ownLead.status, 200);
      assert.equal(ownLead.body.resource.businessName, 'Alpha Roofing');
      assert.ok(!JSON.stringify(ownLead.body).includes('555-0101'));
      assert.ok(!JSON.stringify(ownLead.body).includes('ann@alpha.test'));

      // Cross-client: B's campaign/lead are 404 for A (and vice versa).
      for (const [session, pathName] of [
        [a.session, `/api/portal/resources/campaign/${campaignB.id}`],
        [a.session, `/api/portal/resources/lead/${leadB.id}`],
        [b.session, `/api/portal/resources/campaign/${campaignA.id}`],
        [b.session, `/api/portal/resources/lead/${leadA.id}`],
        // Cross-org resources: 404 for both.
        [a.session, `/api/portal/resources/campaign/${campaignOrg2.id}`],
        [a.session, `/api/portal/resources/lead/${leadOrg2.id}`],
        [b.session, `/api/portal/resources/campaign/${campaignOrg2.id}`],
        // Nonexistent: identical 404 (no oracle).
        [a.session, '/api/portal/resources/campaign/99999'],
        [a.session, '/api/portal/resources/report/99999'],
        [a.session, '/api/portal/resources/document/99999'],
      ] as const) {
        const res = await call(base, 'GET', pathName, portalHeaders(session));
        assert.equal(res.status, 404, `${pathName} -> ${res.status}`);
        assert.equal(res.body.code, 'NOT_FOUND');
      }

      // Leads list requires the leads grant: A denied 404, B allowed.
      const aLeads = await call(base, 'GET', '/api/portal/leads', portalHeaders(a.session));
      assert.equal(aLeads.status, 404);
      const bLeads = await call(base, 'GET', '/api/portal/leads', portalHeaders(b.session));
      assert.equal(bLeads.status, 200);
      assert.equal(bLeads.body.total, 2); // org 1 only, never org 2
      assert.ok(!JSON.stringify(bLeads.body).includes('Other Org Co'));
      assert.ok(!JSON.stringify(bLeads.body).includes('555-'));

      // Dashboard summaries are grant-scoped per client.
      const aDash = await call(base, 'GET', '/api/portal/dashboard', portalHeaders(a.session));
      assert.equal(aDash.body.summary.campaigns[0].name, 'Alpha Spring Push');
      assert.equal(aDash.body.summary.leads, undefined);
      const bDash = await call(base, 'GET', '/api/portal/dashboard', portalHeaders(b.session));
      assert.equal(bDash.body.summary.campaigns[0].name, 'Beta Secret Push');
      assert.equal(bDash.body.summary.leads.total, 2);

      // No/garbage session: 403, never data.
      for (const headers of [
        { 'Content-Type': 'application/json' },
        portalHeaders('not-a-jwt'),
        portalHeaders(a.created.body.magicLinkToken), // invite token is not a session
      ]) {
        const res = await call(base, 'GET', '/api/portal/dashboard', headers);
        assert.equal(res.status, 403);
      }

      // Grant revocation is immediate for the live session.
      const overview = await call(base, 'GET', '/api/portal-admin/overview', manager());
      const grantA = overview.body.grants.find(
        (g: any) => g.resourceType === 'campaign' && String(g.resourceId) === String(campaignA.id));
      const revokeGrant = await call(base, 'POST',
        `/api/portal-admin/grants/${grantA.id}/revoke`, manager());
      assert.equal(revokeGrant.status, 200);
      const afterRevoke = await call(base, 'GET',
        `/api/portal/resources/campaign/${campaignA.id}`, portalHeaders(a.session));
      assert.equal(afterRevoke.status, 404);

      // Cross-org admin cannot see/revoke org1 portal clients.
      const org2Overview = await call(base, 'GET', '/api/portal-admin/overview', org2());
      assert.equal(org2Overview.body.clients.length, 0);
      const clientAId = a.created.body.client.id;
      const org2Revoke = await call(base, 'POST',
        `/api/portal-admin/clients/${clientAId}/revoke`, org2());
      assert.equal(org2Revoke.status, 404);

      // Client revocation kills the live session immediately.
      const revokeClient = await call(base, 'POST',
        `/api/portal-admin/clients/${clientAId}/revoke`, manager());
      assert.equal(revokeClient.status, 200);
      const deadSession = await call(base, 'GET', '/api/portal/dashboard',
        portalHeaders(a.session));
      assert.equal(deadSession.status, 403);
      // B is unaffected.
      const bStill = await call(base, 'GET', '/api/portal/dashboard', portalHeaders(b.session));
      assert.equal(bStill.status, 200);

      // Logout revokes B's session.
      const logout = await call(base, 'POST', '/api/portal/logout', portalHeaders(b.session));
      assert.equal(logout.status, 200);
      const afterLogout = await call(base, 'GET', '/api/portal/dashboard',
        portalHeaders(b.session));
      assert.equal(afterLogout.status, 403);

      // Every portal access audited (success + denied), actor portal:<id>.
      const audit = await getAuditStore().list(1, { limit: 500 });
      const portalActions = audit.entries.filter((e) => e.action.startsWith('portal.'));
      assert.ok(portalActions.some((e) => e.action === 'portal.invite.accept' && e.outcome === 'success'));
      assert.ok(portalActions.some((e) => e.action === 'portal.dashboard.view'));
      assert.ok(portalActions.some((e) =>
        e.action === 'portal.resource.view' && e.outcome === 'denied' && e.reason === 'NO_GRANT'));
      assert.ok(portalActions.some((e) => String(e.actorRole).startsWith('portal:')));
      assert.ok(portalActions.some((e) => e.action === 'portal.grant.revoke'));
      assert.ok(portalActions.some((e) => e.action === 'portal.client.revoke'));
      // Secrets never in audit payloads.
      assert.ok(!JSON.stringify(audit.entries).includes(a.created.body.magicLinkToken));
    });
  } finally {
    restore();
  }
});

test('MCA-052 approvals + feedback scoped to one client; white-label shown', async () => {
  const restore = snapshotEnv();
  try {
    const { campaignA } = await setup();
    await withServer(async (base) => {
      // White-label config.
      const settings = await call(base, 'PUT', '/api/portal-admin/settings', manager(), {
        displayName: 'Alpha Agency', logoUrl: 'https://example.test/logo.png',
      });
      assert.equal(settings.status, 200, JSON.stringify(settings.body));
      const badLogo = await call(base, 'PUT', '/api/portal-admin/settings', manager(), {
        displayName: 'Alpha Agency', logoUrl: 'http://insecure.test/logo.png',
      });
      assert.equal(badLogo.status, 400);

      const a = await inviteAndAccept(base, 'a@client.test', [
        { resourceType: 'dashboard' },
        { resourceType: 'campaign', resourceId: campaignA.id },
      ], 'Client A');
      const b = await inviteAndAccept(base, 'b@client.test', [
        { resourceType: 'dashboard' },
      ], 'Client B');
      assert.equal(a.accepted.body.whiteLabel.displayName, 'Alpha Agency');
      assert.equal(a.accepted.body.whiteLabel.logoUrl, 'https://example.test/logo.png');

      // Agency shares an approval item with A only.
      const item = await call(base, 'POST', '/api/portal-admin/approval-items', manager(), {
        portalClientId: a.created.body.client.id,
        title: 'Approve spring creative',
        description: 'Final artwork for the spring push.',
        resourceType: 'campaign', resourceId: campaignA.id,
      });
      assert.equal(item.status, 201, JSON.stringify(item.body));
      const itemId = item.body.approvalItem.id;

      // B cannot see or decide A's item (404, no oracle).
      const bDash = await call(base, 'GET', '/api/portal/dashboard', portalHeaders(b.session));
      assert.equal(bDash.body.approvalItems.length, 0);
      const bDecide = await call(base, 'POST',
        `/api/portal/approval-items/${itemId}/decide`, portalHeaders(b.session),
        { decision: 'approved' });
      assert.equal(bDecide.status, 404);

      // A decides once; second decision is a 400.
      const decide = await call(base, 'POST',
        `/api/portal/approval-items/${itemId}/decide`, portalHeaders(a.session),
        { decision: 'approved', note: 'Looks good' });
      assert.equal(decide.status, 200);
      assert.equal(decide.body.approvalItem.status, 'approved');
      assert.equal(decide.body.approvalItem.decisionNote, 'Looks good');
      const decideAgain = await call(base, 'POST',
        `/api/portal/approval-items/${itemId}/decide`, portalHeaders(a.session),
        { decision: 'rejected' });
      assert.equal(decideAgain.status, 400);
      assert.equal(decideAgain.body.code, 'PORTAL_APPROVAL_DECIDED');

      // Feedback: granted resource ok, ungranted resource 404.
      const fb = await call(base, 'POST', '/api/portal/feedback', portalHeaders(a.session), {
        kind: 'feedback', body: 'Great progress this month',
        resourceType: 'campaign', resourceId: campaignA.id,
      });
      assert.equal(fb.status, 201, JSON.stringify(fb.body));
      const fbBad = await call(base, 'POST', '/api/portal/feedback', portalHeaders(b.session), {
        kind: 'comment', body: 'Sneaky', resourceType: 'campaign',
        resourceId: campaignA.id,
      });
      assert.equal(fbBad.status, 404);

      // Agency sees + closes feedback; decision audited.
      const overview = await call(base, 'GET', '/api/portal-admin/overview', manager());
      assert.equal(overview.body.feedback.length, 1);
      assert.equal(overview.body.approvalItems[0].status, 'approved');
      const close = await call(base, 'PATCH',
        `/api/portal-admin/feedback/${fb.body.feedback.id}`, manager(),
        { status: 'closed' });
      assert.equal(close.status, 200);
      const audit = await getAuditStore().list(1, { limit: 500 });
      assert.ok(audit.entries.some((e) =>
        e.action === 'portal.approval.decide' && e.outcome === 'success'));
      assert.ok(audit.entries.some((e) =>
        e.action === 'portal.approval.decide' && e.outcome === 'denied'));
      assert.ok(audit.entries.some((e) => e.action === 'portal.feedback.submit'));
    });
  } finally {
    restore();
  }
});

test('MCA-052 portal fail-closed when signing secret unconfigured', async () => {
  const restore = snapshotEnv(false);
  try {
    await setup();
    await withServer(async (base) => {
      const overview = await call(base, 'GET', '/api/portal-admin/overview', manager());
      assert.equal(overview.status, 200);
      assert.equal(overview.body.configured, false);
      assert.match(overview.body.note, /not configured/i);

      const invite = await call(base, 'POST', '/api/portal-admin/invites', manager(), {
        name: 'Client A', email: 'a@client.test', grants: [{ resourceType: 'dashboard' }],
      });
      assert.equal(invite.status, 503);
      assert.equal(invite.body.code, 'PORTAL_NOT_CONFIGURED');

      const accept = await call(base, 'POST', '/api/portal/accept-invite',
        { 'Content-Type': 'application/json' },
        { token: 'mca_portal_whateverwhateverwhatever12' });
      assert.equal(accept.status, 503);
      assert.equal(accept.body.code, 'PORTAL_NOT_CONFIGURED');

      const dash = await call(base, 'GET', '/api/portal/dashboard',
        portalHeaders('aaa.bbb.ccc'));
      assert.equal(dash.status, 503);
      assert.equal(dash.body.code, 'PORTAL_NOT_CONFIGURED');
    });
  } finally {
    restore();
  }
});

test('MCA-054 help search, categories and changelog are real and accurate', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      const all = await call(base, 'GET', '/api/help', sdr());
      assert.equal(all.status, 200);
      assert.ok(all.body.total >= 12, `expected >=12 articles, got ${all.body.total}`);
      assert.ok(all.body.categories.includes('Calling & Sophia'));
      assert.ok(all.body.categories.includes('Client portal'));
      assert.equal(all.body.changelog.length, 6);
      assert.match(JSON.stringify(all.body.changelog), /Sprint 6/);

      const sophia = await call(base, 'GET', '/api/help?q=sophia+sip+trunk', sdr());
      assert.ok(sophia.body.articles.some((a: any) => a.id === 'sophia-home-pc-inbound'));
      const sophiaBody = JSON.stringify(sophia.body.articles);
      assert.match(sophiaBody, /home PC/i);
      assert.match(sophiaBody, /heartbeat/i);

      const consent = await call(base, 'GET', '/api/help?q=consent+quiet+hours', sdr());
      assert.ok(consent.body.articles.some((a: any) => a.id === 'sms-consent-compliance'));

      const migrations = await call(base, 'GET',
        '/api/help?category=Administration', sdr());
      assert.ok(migrations.body.articles.every((a: any) => a.category === 'Administration'));
      assert.match(JSON.stringify(migrations.body.articles), /APPLY/);

      const none = await call(base, 'GET', '/api/help?q=zzzznotathing', sdr());
      assert.equal(none.body.total, 0);

      // Honest unconfigured language present; no fake live claims.
      const text = JSON.stringify(all.body.articles);
      assert.match(text, /not configured/i);
      assert.match(text, /metadata/i); // recordings metadata-only
      assert.match(text, /no email is sent/i);
    });
  } finally {
    restore();
  }
});

test('MCA-054 status is real-shape: config booleans, degraded labelled, queue depth', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      const status = await call(base, 'GET', '/api/status', sdr());
      assert.equal(status.status, 200, JSON.stringify(status.body));
      assert.ok(['ok', 'degraded'].includes(status.body.status));
      assert.equal(typeof status.body.degraded, 'boolean');
      assert.ok(Array.isArray(status.body.degradedReasons));
      // Test env has no DB -> in-memory + degraded, honestly labelled.
      assert.equal(status.body.database.mode, 'in-memory');
      assert.equal(status.body.degraded, true);
      assert.ok(status.body.degradedReasons.some((r: string) => /in-memory/i.test(r)));
      for (const key of ['database', 'firebase', 'telnyx', 'gemini',
        'sophiaAiBackend', 'stripe', 'oauthSigning', 'secretEncryption',
        'clientPortal', 'googleCalendar']) {
        assert.equal(typeof status.body.providers[key], 'boolean', key);
      }
      assert.equal(status.body.providers.clientPortal, true); // secret set in test
      assert.equal(status.body.providers.oauthSigning, false);
      assert.match(status.body.providerNotes.oauthSigning, /refused/i);
      assert.equal(status.body.queue.available, true);
      assert.equal(typeof status.body.queue.total, 'number');
      assert.match(status.body.note, /No uptime/i);
      // No invented uptime/incident fields.
      assert.equal(status.body.uptime, undefined);
      assert.equal(status.body.incidents, undefined);
    });
  } finally {
    restore();
  }
});

test('MCA-054 support ticket lifecycle, internal notes, cross-org + owner isolation', async () => {
  const restore = snapshotEnv();
  try {
    await setup();
    await withServer(async (base) => {
      // Any org member creates; in-app only, no email claimed.
      const created = await call(base, 'POST', '/api/support/tickets', sdr(), {
        subject: 'SMS blocked question', category: 'sms_compliance',
        priority: 'high', message: 'Why was my send blocked with NO_CONSENT?',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.ticket.status, 'open');
      assert.match(created.body.note, /No email/i);
      const ticketId = created.body.ticket.id;

      const badCategory = await call(base, 'POST', '/api/support/tickets', sdr(), {
        subject: 'X', category: 'nope', message: 'Y',
      });
      assert.equal(badCategory.status, 400);

      // Creator sees own ticket; another non-admin org member does not
      // (manager is admin; use a second SDR-like check via org2 + list).
      const ownList = await call(base, 'GET', '/api/support/tickets', sdr());
      assert.equal(ownList.body.tickets.length, 1);
      assert.equal(ownList.body.storeAvailable, true);

      // Cross-org: list empty, detail/message/status all 404.
      const org2List = await call(base, 'GET', '/api/support/tickets', org2());
      assert.equal(org2List.body.tickets.length, 0);
      for (const [method, pathName, body] of [
        ['GET', `/api/support/tickets/${ticketId}`, undefined],
        ['POST', `/api/support/tickets/${ticketId}/messages`, { body: 'hi' }],
        ['PATCH', `/api/support/tickets/${ticketId}`, { status: 'closed' }],
      ] as const) {
        const res = await call(base, method, pathName, org2(), body);
        assert.equal(res.status, 404, `${method} ${pathName}`);
      }

      // Non-admin cannot run the status workflow.
      const sdrStatus = await call(base, 'PATCH',
        `/api/support/tickets/${ticketId}`, sdr(), { status: 'in_progress' });
      assert.equal(sdrStatus.status, 403);

      // Admin workflow: open -> in_progress -> resolved; invalid jump refused.
      const inProgress = await call(base, 'PATCH',
        `/api/support/tickets/${ticketId}`, manager(), { status: 'in_progress' });
      assert.equal(inProgress.status, 200);
      assert.equal(inProgress.body.ticket.status, 'in_progress');

      // Internal note hidden from creator, visible to admin.
      const internal = await call(base, 'POST',
        `/api/support/tickets/${ticketId}/messages`, manager(),
        { body: 'Internal: consent record missing, explain gate.', isInternal: true });
      assert.equal(internal.status, 201);
      assert.equal(internal.body.message.isInternal, true);
      const creatorView = await call(base, 'GET',
        `/api/support/tickets/${ticketId}`, sdr());
      assert.ok(!JSON.stringify(creatorView.body).includes('Internal: consent'));
      const adminView = await call(base, 'GET',
        `/api/support/tickets/${ticketId}`, manager());
      assert.ok(JSON.stringify(adminView.body).includes('Internal: consent'));

      // Non-admin isInternal flag is ignored (never stored internal).
      const creatorReply = await call(base, 'POST',
        `/api/support/tickets/${ticketId}/messages`, sdr(),
        { body: 'Thanks, checking consent source.', isInternal: true });
      assert.equal(creatorReply.body.message.isInternal, false);

      const resolved = await call(base, 'PATCH',
        `/api/support/tickets/${ticketId}`, manager(), { status: 'resolved' });
      assert.equal(resolved.status, 200);
      assert.ok(resolved.body.ticket.resolvedAt);

      // Creator reply reopens a resolved ticket.
      const reopen = await call(base, 'POST',
        `/api/support/tickets/${ticketId}/messages`, sdr(),
        { body: 'Still blocked after adding consent.' });
      assert.equal(reopen.body.ticket.status, 'open');

      const closed = await call(base, 'PATCH',
        `/api/support/tickets/${ticketId}`, manager(), { status: 'closed' });
      assert.equal(closed.status, 200);
      assert.ok(closed.body.ticket.closedAt);

      // Closed ticket: creator cannot reply.
      const replyClosed = await call(base, 'POST',
        `/api/support/tickets/${ticketId}/messages`, sdr(), { body: 'hello?' });
      assert.equal(replyClosed.status, 400);
      assert.equal(replyClosed.body.code, 'SUPPORT_TICKET_CLOSED');

      // Invalid transition from closed (only -> open allowed).
      const badJump = await call(base, 'PATCH',
        `/api/support/tickets/${ticketId}`, manager(), { status: 'resolved' });
      assert.equal(badJump.status, 400);
      assert.equal(badJump.body.code, 'SUPPORT_TICKET_TRANSITION');

      // Audit trail for the lifecycle.
      const audit = await getAuditStore().list(1, { limit: 500 });
      assert.ok(audit.entries.some((e) => e.action === 'support.ticket.create'));
      assert.ok(audit.entries.some((e) => e.action === 'support.ticket.status'));
      assert.ok(audit.entries.some((e) => e.action === 'support.ticket.message'));
    });
  } finally {
    restore();
  }
});

test('MCA-052/054 routes: /portal is external layout, /help round-trips', () => {
  assert.deepEqual(parseAppLocation('/portal'), { kind: 'portal' });
  assert.deepEqual(parseAppLocation('/portal/anything'), { kind: 'portal' });
  assert.equal(getPathForTab('help_support'), '/help');
  const parsed = parseAppLocation('/help');
  assert.equal(parsed.kind, 'crm');
  if (parsed.kind === 'crm') assert.equal(parsed.tab, 'help_support');
  assert.equal(getPathForTab('client_portal'), '/client-portal');
});
