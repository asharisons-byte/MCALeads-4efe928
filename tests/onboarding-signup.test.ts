import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from '../server.js';
import {
  setFirebaseTokenVerifierForTest,
  type FirebaseUser,
} from '../src/middleware/auth.js';
import {
  __resetInMemoryTestState,
  __upsertInMemoryUserForTest,
  createDbInviteUser,
  recordContactConsent,
} from '../src/db/repository.js';
import { __resetMemoryBillingForTest, getSubscriptionByOrg } from '../src/db/billingRepository.js';
import { __resetMemoryOnboardingForTest } from '../src/db/onboardingRepository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';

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

const bearer = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});

/** Fresh in-memory state + org 1 legacy admin + caller-controlled tokens. */
function setup() {
  __resetInMemoryTestState();
  __resetMemoryBillingForTest();
  __resetMemoryOnboardingForTest();
  __resetMemoryAuditForTest();
  __resetMemorySendersForTest();
  __resetMemoryUsageForTest();
  const prevPlans = process.env.BILLING_PLANS_JSON;
  delete process.env.BILLING_PLANS_JSON;

  __upsertInMemoryUserForTest({
    id: 1,
    uid: 'uid-legacy-admin',
    email: 'admin@legacy.test',
    displayName: 'Legacy Admin',
    role: 'AGENCY_DIRECTOR',
    status: 'active',
    organizationId: 1,
  });
  const tokens = new Map<string, FirebaseUser>([
    [
      'legacy-admin-token',
      { uid: 'uid-legacy-admin', email: 'admin@legacy.test', name: 'Legacy Admin', email_verified: true },
    ],
  ]);
  setFirebaseTokenVerifierForTest((token) => tokens.get(token) || null);
  return {
    addToken(token: string, user: FirebaseUser) {
      tokens.set(token, user);
    },
    cleanup() {
      setFirebaseTokenVerifierForTest(null);
      if (prevPlans === undefined) delete process.env.BILLING_PLANS_JSON;
      else process.env.BILLING_PLANS_JSON = prevPlans;
    },
  };
}

async function signup(base: string, token: string, body: any) {
  const res = await fetch(`${base}/api/onboarding/signup`, {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

test('MCA-029 signup provisions isolated org + AGENCY_DIRECTOR + local trial + checklist', async () => {
  const ctx = setup();
  ctx.addToken('founder-token', {
    uid: 'uid-founder-1',
    email: 'founder@acme.test',
    name: 'Fay Founder',
    email_verified: true,
  });
  try {
    await withServer(async (base) => {
      const statusRes = await fetch(`${base}/api/onboarding/status`, {
        headers: bearer('founder-token'),
      });
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()).status;
      assert.equal(status.state, 'no_workspace');
      assert.equal(status.canCreateWorkspace, true);

      const created = await signup(base, 'founder-token', { workspaceName: 'Acme Agency' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.alreadyProvisioned, false);
      assert.equal(created.body.organization.name, 'Acme Agency');
      assert.ok(created.body.organization.id > 1, 'new org must not reuse legacy org 1');
      assert.match(created.body.organization.slug, /^acme-agency-[0-9a-f]{8}$/);
      assert.equal(created.body.user.role, 'AGENCY_DIRECTOR');
      assert.equal(created.body.user.organizationId, created.body.organization.id);
      assert.equal(created.body.subscription.planId, 'trial');
      assert.equal(created.body.subscription.status, 'trialing');
      assert.ok(created.body.subscription.trialEnd > created.body.subscription.trialStart);
      // Sample mode OFF by default, no sample rows seeded.
      assert.equal(created.body.sampleMode, false);
      assert.equal(created.body.sampleDataStatus, 'none');

      const orgId = created.body.organization.id;
      const sub = await getSubscriptionByOrg(orgId);
      assert.equal(sub?.status, 'trialing');
      assert.equal(sub?.stripeSubscriptionId, null, 'local trial has no Stripe subscription');

      // Checklist: workspace + billing done at signup, the rest honestly open.
      const steps = Object.fromEntries(
        created.body.checklist.steps.map((s: any) => [s.id, s])
      );
      assert.deepEqual(Object.keys(steps), [
        'workspace_created',
        'team_invited',
        'sender_setup',
        'consent_import',
        'first_lead',
        'billing_trial',
      ]);
      assert.equal(steps.workspace_created.completed, true);
      assert.equal(steps.billing_trial.completed, true);
      assert.equal(steps.team_invited.completed, false);
      assert.equal(steps.sender_setup.completed, false);
      assert.match(steps.sender_setup.detail, /No verified sender/);
      assert.equal(steps.consent_import.completed, false);
      assert.equal(steps.first_lead.completed, false);
      assert.equal(created.body.checklist.completedCount, 2);

      // Founder is now an active member (invite flow untouched for others).
      const me = await fetch(`${base}/api/users/me`, { headers: bearer('founder-token') });
      assert.equal(me.status, 200);
      const meBody: any = await me.json();
      assert.equal(meBody.role, 'AGENCY_DIRECTOR');
      assert.equal(meBody.organizationId, orgId);

      // Sender + consent registries start empty for the new org.
      const senders = await fetch(`${base}/api/sender-identities`, {
        headers: bearer('founder-token'),
      });
      assert.deepEqual((await senders.json()).senders, []);

      // Provisioning is audited in the new org.
      const audit = await getAuditStore().list(orgId, { action: 'onboarding.signup' });
      assert.equal(audit.total, 1);
      assert.equal(audit.entries[0].actorEmail, 'founder@acme.test');
      assert.equal(audit.entries[0].outcome, 'success');
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 repeat/concurrent signup by same uid is idempotent, never a duplicate org', async () => {
  const ctx = setup();
  ctx.addToken('founder-token', {
    uid: 'uid-founder-2',
    email: 'founder2@acme.test',
    name: 'Second Founder',
    email_verified: true,
  });
  try {
    await withServer(async (base) => {
      const [a, b] = await Promise.all([
        signup(base, 'founder-token', { workspaceName: 'Concurrent Co' }),
        signup(base, 'founder-token', { workspaceName: 'Concurrent Co' }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 201]);
      assert.equal(a.body.organization.id, b.body.organization.id);

      const again = await signup(base, 'founder-token', {
        workspaceName: 'A Different Name Entirely',
      });
      assert.equal(again.status, 200);
      assert.equal(again.body.alreadyProvisioned, true);
      assert.equal(again.body.organization.id, a.body.organization.id);
      assert.equal(again.body.organization.name, 'Concurrent Co', 'original workspace returned as-is');

      const audit = await getAuditStore().list(a.body.organization.id, {
        action: 'onboarding.signup',
      });
      assert.equal(audit.total, 1, 'only the original provisioning is audited as signup');
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 unverified email, pending invite and existing member are blocked with clear codes', async () => {
  const ctx = setup();
  ctx.addToken('unverified-token', {
    uid: 'uid-unverified',
    email: 'unverified@acme.test',
    name: 'Uma Unverified',
    email_verified: false,
  });
  ctx.addToken('invited-token', {
    uid: 'uid-invited-person',
    email: 'invited@legacy.test',
    name: 'Ivy Invited',
    email_verified: true,
  });
  ctx.addToken('member-email-token', {
    uid: 'uid-different-signin',
    email: 'admin@legacy.test',
    name: 'Legacy Admin',
    email_verified: true,
  });
  await createDbInviteUser({
    uid: 'invite_testtoken123',
    email: 'invited@legacy.test',
    firstName: 'Ivy',
    lastName: 'Invited',
    displayName: 'Ivy Invited',
    role: 'SDR',
    inviteTokenHash: 'hash-not-used-here',
    inviteExpiresAt: new Date(Date.now() + 3600_000),
    organizationId: 1,
  });
  try {
    await withServer(async (base) => {
      const unverified = await signup(base, 'unverified-token', { workspaceName: 'Nope Co' });
      assert.equal(unverified.status, 403);
      assert.equal(unverified.body.code, 'EMAIL_NOT_VERIFIED');
      const unverifiedStatus = (
        await (
          await fetch(`${base}/api/onboarding/status`, { headers: bearer('unverified-token') })
        ).json()
      ).status;
      assert.equal(unverifiedStatus.state, 'email_unverified');
      assert.equal(unverifiedStatus.canCreateWorkspace, false);

      const invited = await signup(base, 'invited-token', { workspaceName: 'Nope Co' });
      assert.equal(invited.status, 409);
      assert.equal(invited.body.code, 'INVITE_PENDING_CLAIM_REQUIRED');
      const invitedStatus = (
        await (
          await fetch(`${base}/api/onboarding/status`, { headers: bearer('invited-token') })
        ).json()
      ).status;
      assert.equal(invitedStatus.state, 'invited');
      assert.equal(invitedStatus.canCreateWorkspace, false);

      const member = await signup(base, 'legacy-admin-token', { workspaceName: 'Nope Co' });
      assert.equal(member.status, 409);
      assert.equal(member.body.code, 'ALREADY_MEMBER');

      const memberEmail = await signup(base, 'member-email-token', {
        workspaceName: 'Nope Co',
      });
      assert.equal(memberEmail.status, 409);
      assert.equal(memberEmail.body.code, 'ALREADY_MEMBER');

      const badName = await signup(base, 'invited-token', { workspaceName: 'x' });
      assert.equal(badName.status, 400);
      assert.equal(badName.body.code, 'WORKSPACE_NAME_INVALID');
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 new org sees zero other-org data (leads, team, checklist counts)', async () => {
  const ctx = setup();
  ctx.addToken('founder-token', {
    uid: 'uid-founder-3',
    email: 'founder3@acme.test',
    name: 'Third Founder',
    email_verified: true,
  });
  try {
    await withServer(async (base) => {
      // Legacy org has a lead.
      const leadRes = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: bearer('legacy-admin-token'),
        body: JSON.stringify({
          business_name: 'Legacy Only Co',
          phone: '+17135550101',
          pipeline_stage: 'New Lead',
        }),
      });
      assert.ok([200, 201].includes(leadRes.status), `legacy lead create ${leadRes.status}`);

      const created = await signup(base, 'founder-token', { workspaceName: 'Isolated Co' });
      assert.equal(created.status, 201);

      const leadsRes = await fetch(`${base}/api/leads?page=1&pageSize=10`, {
        headers: bearer('founder-token'),
      });
      assert.equal(leadsRes.status, 200);
      const leadsBody: any = await leadsRes.json();
      assert.equal(leadsBody.total, 0);
      assert.deepEqual(leadsBody.leads, []);

      const usersRes = await fetch(`${base}/api/users`, { headers: bearer('founder-token') });
      assert.equal(usersRes.status, 200);
      const usersBody: any = await usersRes.json();
      const emails = (usersBody.users || usersBody).map((u: any) => u.email);
      assert.deepEqual(emails, ['founder3@acme.test']);

      const checklist = (
        await (
          await fetch(`${base}/api/onboarding/checklist`, { headers: bearer('founder-token') })
        ).json()
      ).checklist;
      const firstLead = checklist.steps.find((s: any) => s.id === 'first_lead');
      assert.equal(firstLead.completed, false);
      assert.match(firstLead.detail, /No leads yet/);
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 checklist transitions: manual, sample flag, auto-detect lead/sender/consent', async () => {
  const ctx = setup();
  ctx.addToken('founder-token', {
    uid: 'uid-founder-4',
    email: 'founder4@acme.test',
    name: 'Fourth Founder',
    email_verified: true,
  });
  try {
    await withServer(async (base) => {
      const created = await signup(base, 'founder-token', {
        workspaceName: 'Checklist Co',
        sampleMode: true,
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.sampleMode, true, 'explicit opt-in only');
      const orgId = created.body.organization.id;

      const patch = async (token: string, payload: any) => {
        const res = await fetch(`${base}/api/onboarding/checklist`, {
          method: 'PATCH',
          headers: bearer(token),
          body: JSON.stringify(payload),
        });
        return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
      };

      // Manual completion + reopen.
      let result = await patch('founder-token', { step: 'team_invited', completed: true });
      assert.equal(result.status, 200);
      let step = result.body.checklist.steps.find((s: any) => s.id === 'team_invited');
      assert.equal(step.completed, true);
      assert.equal(step.source, 'manual');
      result = await patch('founder-token', { step: 'team_invited', completed: false });
      step = result.body.checklist.steps.find((s: any) => s.id === 'team_invited');
      assert.equal(step.completed, false);

      // Unknown step / empty patch rejected.
      assert.equal((await patch('founder-token', { step: 'nope', completed: true })).status, 400);
      assert.equal((await patch('founder-token', {})).status, 400);

      // Sample mode toggle off (flag only — still no sample rows).
      result = await patch('founder-token', { sampleMode: false });
      assert.equal(result.body.checklist.sampleMode, false);
      assert.equal(result.body.checklist.sampleDataStatus, 'none');
      assert.match(result.body.checklist.sampleModeNote, /no sample rows are created/);

      // Non-admin member cannot patch.
      __upsertInMemoryUserForTest({
        uid: 'uid-checklist-sdr',
        email: 'sdr@checklist.test',
        displayName: 'Checklist SDR',
        role: 'SDR',
        status: 'active',
        organizationId: orgId,
      });
      ctx.addToken('sdr-token', {
        uid: 'uid-checklist-sdr',
        email: 'sdr@checklist.test',
        email_verified: true,
      });
      assert.equal(
        (await patch('sdr-token', { step: 'team_invited', completed: true })).status,
        403
      );
      // ...and team_invited now auto-detects (2 members).
      let checklist = (
        await (
          await fetch(`${base}/api/onboarding/checklist`, { headers: bearer('founder-token') })
        ).json()
      ).checklist;
      step = checklist.steps.find((s: any) => s.id === 'team_invited');
      assert.equal(step.completed, true);
      assert.equal(step.source, 'auto');

      // First lead auto-detects.
      const leadRes = await fetch(`${base}/api/leads`, {
        method: 'POST',
        headers: bearer('founder-token'),
        body: JSON.stringify({
          business_name: 'First Real Lead Co',
          phone: '+17135550102',
          pipeline_stage: 'New Lead',
        }),
      });
      assert.ok([200, 201].includes(leadRes.status));
      // Verified sender auto-detects.
      const senderRes = await fetch(`${base}/api/senders`, {
        method: 'POST',
        headers: bearer('founder-token'),
        body: JSON.stringify({
          phoneE164: '+18335550103',
          senderType: 'toll_free',
          channel: 'both',
        }),
      });
      assert.equal(senderRes.status, 201);
      const wizardSender = (await senderRes.json()).sender;
      assert.equal(wizardSender.verificationStatus, 'unverified');
      for (const patch of [
        { verificationStatus: 'pending', evidenceNote: 'Submitted to Telnyx toll-free verification' },
        {
          verificationStatus: 'verified',
          evidenceNote: 'Telnyx portal shows toll-free verification approved',
          proofReference: 'tfv-test-103',
        },
      ]) {
        const patchRes = await fetch(`${base}/api/senders/${wizardSender.id}`, {
          method: 'PATCH',
          headers: bearer('founder-token'),
          body: JSON.stringify(patch),
        });
        assert.equal(patchRes.status, 200, JSON.stringify(await patchRes.clone().json().catch(() => ({}))));
      }
      // Consent record auto-detects.
      await recordContactConsent({
        phone: '+17135550102',
        organizationId: orgId,
        channel: 'sms',
        status: 'granted',
        source: 'website-form',
        capturedAt: new Date(),
      });

      checklist = (
        await (
          await fetch(`${base}/api/onboarding/checklist`, { headers: bearer('founder-token') })
        ).json()
      ).checklist;
      for (const id of ['first_lead', 'sender_setup', 'consent_import']) {
        const s = checklist.steps.find((x: any) => x.id === id);
        assert.equal(s.completed, true, `${id} should auto-complete`);
        assert.equal(s.source, 'auto');
      }
      assert.equal(checklist.allComplete, true);
      assert.equal(checklist.completedCount, 6);
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 signup fails closed without a trial plan and creates nothing', async () => {
  const ctx = setup();
  ctx.addToken('founder-token', {
    uid: 'uid-founder-5',
    email: 'founder5@acme.test',
    name: 'Fifth Founder',
    email_verified: true,
  });
  process.env.BILLING_PLANS_JSON = JSON.stringify([
    { id: 'starter', name: 'Starter', purchasable: true, trialDays: 14 },
  ]);
  try {
    await withServer(async (base) => {
      const blocked = await signup(base, 'founder-token', { workspaceName: 'Later Co' });
      assert.equal(blocked.status, 503);
      assert.equal(blocked.body.code, 'TRIAL_PLAN_NOT_CONFIGURED');

      // Nothing half-created: the same user can sign up once fixed.
      delete process.env.BILLING_PLANS_JSON;
      const created = await signup(base, 'founder-token', { workspaceName: 'Later Co' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.alreadyProvisioned, false);
    });
  } finally {
    ctx.cleanup();
  }
});

test('MCA-029 migration 0011 appends onboarding_state with FORCE RLS', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0011_sprint3_billing_onboarding.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "onboarding_state"/);
  assert.match(sql, /"organization_id" integer NOT NULL REFERENCES "organizations"\("id"\)/);
  assert.match(sql, /"sample_mode" boolean NOT NULL DEFAULT false/);
  assert.match(sql, /ALTER TABLE "onboarding_state" FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /CREATE POLICY "tenant_isolation" ON "onboarding_state"/);
  assert.match(sql, /onboarding_state_organization_uniq/);
});
