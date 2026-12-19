import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  updateDbTeamUser,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  __resetMemorySendersForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import { __resetMemoryDomainsForTest } from '../src/db/domainRepository.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
} from '../src/db/billingRepository.js';
import { __resetMemoryOnboardingForTest } from '../src/db/onboardingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { setFirebaseTokenVerifierForTest } from '../src/middleware/auth.js';
import {
  PERMISSIONS,
  hasPermission,
  permissionsForRole,
} from '../src/utils/permissions.js';
import { countSeatsUsed } from '../src/server/teamService.js';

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

function resetAll() {
  __resetInMemoryTestState();
  __resetMemorySendersForTest();
  __resetMemoryDomainsForTest();
  __resetMemoryAuditForTest();
  __resetMemoryBillingForTest();
  __resetMemoryOnboardingForTest();
  __resetMemoryUsageForTest();
  delete process.env.BILLING_PLANS_JSON;
}

/**
 * Org 1: director(1) manager(2) sdr(3) analyst(4) director2(6).
 * Org 2: sole director(10). Org 3: legacy 'Admin'(20).
 * Org 4: director(21) + manager(22). Org 5: sole director(30), trial
 * plan (2 seats). Org 6: director(40) + sdr(41), trial plan.
 */
function setup() {
  resetAll();
  const auth = setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'analyst-token', id: 4, uid: 'uid-analyst', email: 'analyst@org1.test', role: 'OPERATIONS_ANALYST', organizationId: 1 },
      { token: 'director2-token', id: 6, uid: 'uid-director2', email: 'director2@org1.test', role: 'AGENCY_DIRECTOR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
      { token: 'legacy-admin-token', id: 20, uid: 'uid-legacy', email: 'admin@org3.test', role: 'Admin', organizationId: 3 },
      { token: 'org4-director-token', id: 21, uid: 'uid-org4d', email: 'director@org4.test', role: 'AGENCY_DIRECTOR', organizationId: 4 },
      { token: 'org4-manager-token', id: 22, uid: 'uid-org4m', email: 'manager@org4.test', role: 'SALES_MANAGER', organizationId: 4 },
      { token: 'org5-token', id: 30, uid: 'uid-org5', email: 'director@org5.test', role: 'AGENCY_DIRECTOR', organizationId: 5 },
      { token: 'org6-token', id: 40, uid: 'uid-org6', email: 'director@org6.test', role: 'AGENCY_DIRECTOR', organizationId: 6 },
      { token: 'org6-sdr-token', id: 41, uid: 'uid-org6sdr', email: 'sdr@org6.test', role: 'SDR', organizationId: 6 },
    ],
  });
  __seedMemorySubscriptionForTest({
    organizationId: 5, planId: 'trial', status: 'trialing',
    trialEnd: new Date(Date.now() + 7 * 24 * 3600 * 1000),
  });
  __seedMemorySubscriptionForTest({
    organizationId: 6, planId: 'trial', status: 'trialing',
    trialEnd: new Date(Date.now() + 7 * 24 * 3600 * 1000),
  });
  return auth;
}

const headersFor = (token: string) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
});
const admin = () => headersFor('test-admin-token');

async function call(base: string, method: string, pathName: string, headers: any, body?: any) {
  const res = await fetch(`${base}${pathName}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

const tokenOf = (inviteLink: string) => new URLSearchParams(inviteLink.split('?')[1]).get('token')!;

test('MCA-053 permission matrix: per-role grants, legacy Admin full, unknown none', () => {
  assert.deepEqual(permissionsForRole('AGENCY_DIRECTOR').sort(), [...PERMISSIONS].sort());
  assert.deepEqual(permissionsForRole('Admin').sort(), [...PERMISSIONS].sort());
  assert.deepEqual(permissionsForRole('SUPER_ADMIN').sort(), [...PERMISSIONS].sort());
  // Sales manager: previous org-admin set, but not agency settings.
  for (const p of ['team.manage', 'billing.manage', 'sender.manage', 'audit.read', 'leads.export', 'leads.delete'] as const) {
    assert.equal(hasPermission('SALES_MANAGER', p), true, `manager ${p}`);
    assert.equal(hasPermission('Manager', p), true, `legacy Manager ${p}`);
  }
  assert.equal(hasPermission('SALES_MANAGER', 'settings.manage'), false);
  // Analyst: audit/export/integrations visibility, nothing destructive/admin.
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'audit.read'), true);
  assert.equal(hasPermission('OPERATIONS_ANALYST', 'leads.export'), true);
  for (const p of ['leads.delete', 'team.manage', 'billing.manage', 'sender.manage', 'settings.manage'] as const) {
    assert.equal(hasPermission('OPERATIONS_ANALYST', p), false, `analyst ${p}`);
  }
  // Sales roles: lead work + sms + ai call only.
  for (const role of ['SDR', 'ACCOUNT_EXECUTIVE', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST']) {
    assert.equal(hasPermission(role, 'leads.write'), true, role);
    assert.equal(hasPermission(role, 'sms.send'), true, role);
    assert.equal(hasPermission(role, 'ai.call'), true, role);
    for (const p of ['leads.delete', 'leads.export', 'team.manage', 'billing.manage', 'sender.manage', 'audit.read', 'settings.manage'] as const) {
      assert.equal(hasPermission(role, p), false, `${role} ${p}`);
    }
  }
  assert.equal(hasPermission('CLIENT_SUCCESS', 'ai.call'), false);
  assert.deepEqual(permissionsForRole('User'), []);
  assert.deepEqual(permissionsForRole(''), []);
  assert.deepEqual(permissionsForRole(null), []);
});

test('MCA-053 seat counting: active + unexpired invites only', () => {
  const now = new Date();
  const mk = (status: string, inviteExpiresAt: Date | null = null): any => ({
    id: 1, uid: 'u', organizationId: 1, firstName: null, lastName: null,
    displayName: 'x', email: 'x@test', role: 'SDR', status,
    lastLoginAt: null, createdAt: null, inviteExpiresAt, deactivatedAt: null,
  });
  assert.equal(countSeatsUsed([
    mk('active'),
    mk('invited', new Date(now.getTime() + 1000)),
    mk('invited', new Date(now.getTime() - 1000)), // expired: no seat
    mk('suspended'),
  ], now), 2);
});

test('MCA-053 team API: admin-only, seat display, matrix, legacy Admin not locked out', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      const team = await call(base, 'GET', '/api/team', admin());
      assert.equal(team.status, 200);
      assert.equal(team.body.seats.unlimited, true); // grandfathered legacy org
      assert.equal(team.body.seats.grandfathered, true);
      assert.equal(team.body.seats.used, 5);
      assert.equal(team.body.members.length, 5);
      assert.deepEqual(team.body.invites, []);
      assert.ok(team.body.permissionMatrix.roles.some((r: any) => r.role === 'SDR'));
      assert.ok(team.body.currentUser.permissions.includes('team.manage'));

      const manager = await call(base, 'GET', '/api/team', headersFor('manager-token'));
      assert.equal(manager.status, 200);

      const legacy = await call(base, 'GET', '/api/team', headersFor('legacy-admin-token'));
      assert.equal(legacy.status, 200);
      assert.equal(legacy.body.currentUser.role, 'AGENCY_DIRECTOR');

      const sdr = await call(base, 'GET', '/api/team', headersFor('sdr-token'));
      assert.equal(sdr.status, 403);
      assert.equal(sdr.body.code, 'PERMISSION_DENIED');
      assert.equal(sdr.body.permission, 'team.manage');

      const denied = await getAuditStore().list(1, { action: 'permission.denied' });
      assert.ok(denied.entries.some((e) => e.resourceId === 'team.manage' && e.outcome === 'denied'));
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 invite lifecycle: invite, duplicate pending, resend invalidates old, revoke, re-invite, claim', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      const invite = await call(base, 'POST', '/api/team/invite', admin(), {
        email: 'New@Org1.test', firstName: 'New', role: 'SDR',
      });
      assert.equal(invite.status, 201);
      assert.equal(invite.body.user.email, 'new@org1.test');
      assert.equal(invite.body.user.status, 'invited');
      const firstToken = tokenOf(invite.body.inviteLink);
      const inviteId = invite.body.user.id;

      const dup = await call(base, 'POST', '/api/team/invite', admin(), {
        email: 'new@org1.test', role: 'SDR',
      });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.code, 'INVITE_PENDING');

      const resend = await call(base, 'POST', `/api/team/invites/${inviteId}/resend`, admin());
      assert.equal(resend.status, 200);
      const secondToken = tokenOf(resend.body.inviteLink);
      assert.notEqual(secondToken, firstToken);

      const oldAccept = await call(base, 'GET', `/api/users/invite/accept?token=${firstToken}`, {});
      assert.equal(oldAccept.status, 410);
      const newAccept = await call(base, 'GET', `/api/users/invite/accept?token=${secondToken}`, {});
      assert.equal(newAccept.status, 200);
      assert.equal(newAccept.body.email, 'new@org1.test');

      const revoke = await call(base, 'POST', `/api/team/invites/${inviteId}/revoke`, admin());
      assert.equal(revoke.status, 200);
      const revokedAccept = await call(base, 'GET', `/api/users/invite/accept?token=${secondToken}`, {});
      assert.equal(revokedAccept.status, 410);

      // Email is free again after revoke.
      const reinvite = await call(base, 'POST', '/api/team/invite', admin(), {
        email: 'new@org1.test', firstName: 'New', role: 'ACCOUNT_EXECUTIVE',
      });
      assert.equal(reinvite.status, 201);
      const claimToken = tokenOf(reinvite.body.inviteLink);

      // Claim with a verified matching email (existing claim flow).
      setFirebaseTokenVerifierForTest((token: string) =>
        token === 'invitee-token'
          ? { uid: 'uid-new', email: 'new@org1.test', email_verified: true }
          : token === 'test-admin-token'
            ? { uid: 'uid-test-admin', email: 'admin@mcaleads.test', email_verified: true }
            : null
      );
      const claim = await call(base, 'POST', '/api/users/invite/complete', headersFor('invitee-token'), {
        token: claimToken,
      });
      assert.equal(claim.status, 200);
      assert.equal(claim.body.user.role, 'ACCOUNT_EXECUTIVE');

      const team = await call(base, 'GET', '/api/team', admin());
      const member = team.body.members.find((m: any) => m.email === 'new@org1.test');
      assert.ok(member);
      assert.equal(member.status, 'active');
      assert.deepEqual(team.body.invites, []);

      const activeDup = await call(base, 'POST', '/api/team/invite', admin(), {
        email: 'new@org1.test', role: 'SDR',
      });
      assert.equal(activeDup.status, 409);
      assert.equal(activeDup.body.code, 'EMAIL_EXISTS');

      const audits = await getAuditStore().list(1, { action: 'team.invite' });
      assert.ok(audits.entries.length >= 2);
      const resent = await getAuditStore().list(1, { action: 'team.invite_resent' });
      assert.equal(resent.entries.length, 1);
      const revoked = await getAuditStore().list(1, { action: 'team.invite_revoked' });
      assert.equal(revoked.entries.length, 1);
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 seat cap: over-cap invite blocked + audited on new and legacy routes; legacy org unlimited', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      const org5 = headersFor('org5-token');
      const team0 = await call(base, 'GET', '/api/team', org5);
      assert.deepEqual(
        { used: team0.body.seats.used, limit: team0.body.seats.limit, remaining: team0.body.seats.remaining },
        { used: 1, limit: 2, remaining: 1 }
      );

      const first = await call(base, 'POST', '/api/team/invite', org5, { email: 'a@org5.test', role: 'SDR' });
      assert.equal(first.status, 201);

      const over = await call(base, 'POST', '/api/team/invite', org5, { email: 'b@org5.test', role: 'SDR' });
      assert.equal(over.status, 402);
      assert.equal(over.body.code, 'PLAN_SEAT_LIMIT');
      assert.equal(over.body.seats.used, 2);
      assert.equal(over.body.seats.limit, 2);

      // Legacy invite path cannot bypass the cap.
      const legacyOver = await call(base, 'POST', '/api/users/invite', org5, {
        email: 'b@org5.test', firstName: 'B', role: 'SDR',
      });
      assert.equal(legacyOver.status, 402);
      assert.equal(legacyOver.body.code, 'PLAN_SEAT_LIMIT');

      const denied = await getAuditStore().list(5, { action: 'team.invite' });
      assert.equal(denied.entries.filter((e) => e.outcome === 'denied' && e.reason === 'PLAN_SEAT_LIMIT').length, 2);

      // Revoking the pending invite frees the seat.
      await call(base, 'POST', `/api/team/invites/${first.body.user.id}/revoke`, org5);
      const after = await call(base, 'POST', '/api/team/invite', org5, { email: 'b@org5.test', role: 'SDR' });
      assert.equal(after.status, 201);

      // Grandfathered org 1 invites freely.
      for (const email of ['x1@org1.test', 'x2@org1.test', 'x3@org1.test']) {
        const res = await call(base, 'POST', '/api/team/invite', admin(), { email, role: 'SDR' });
        assert.equal(res.status, 201, email);
      }
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 last-admin + director protection + soft-remove + removed re-invite', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      // Sole director cannot remove themselves.
      const selfRemove = await call(base, 'DELETE', '/api/team/members/10', headersFor('org2-token'));
      assert.equal(selfRemove.status, 409);
      assert.equal(selfRemove.body.code, 'LAST_ADMIN');
      const lastAdminAudit = await getAuditStore().list(2, { action: 'team.member_removed' });
      assert.ok(lastAdminAudit.entries.some((e) => e.outcome === 'denied' && e.reason === 'LAST_ADMIN'));

      // Sole director cannot demote themselves either (own-role guard).
      const selfDemote = await call(base, 'PATCH', '/api/team/members/10/role', headersFor('org2-token'), { role: 'SDR' });
      assert.equal(selfDemote.status, 400);

      // Manager cannot invite / demote / remove a director.
      const mgr = headersFor('org4-manager-token');
      const inviteDirector = await call(base, 'POST', '/api/team/invite', mgr, { email: 'd2@org4.test', role: 'AGENCY_DIRECTOR' });
      assert.equal(inviteDirector.status, 403);
      assert.equal(inviteDirector.body.code, 'DIRECTOR_PROTECTED');
      const demoteDirector = await call(base, 'PATCH', '/api/team/members/21/role', mgr, { role: 'SDR' });
      assert.equal(demoteDirector.status, 403);
      const removeDirector = await call(base, 'DELETE', '/api/team/members/21', mgr);
      assert.equal(removeDirector.status, 403);
      const promoteSelf = await call(base, 'PATCH', '/api/team/members/22/role', mgr, { role: 'AGENCY_DIRECTOR' });
      assert.equal(promoteSelf.status, 400); // own role

      // Manager can invite non-directors and change their roles.
      const mgrInvite = await call(base, 'POST', '/api/team/invite', mgr, { email: 'sdr@org4.test', role: 'SDR' });
      assert.equal(mgrInvite.status, 201);

      // Director removes the second director: soft-deactivate, access gone.
      const remove = await call(base, 'DELETE', '/api/team/members/6', admin());
      assert.equal(remove.status, 200);
      assert.equal(remove.body.user.status, 'suspended');
      assert.ok(remove.body.user.deactivatedAt);
      const removedAccess = await call(base, 'GET', '/api/team', headersFor('director2-token'));
      assert.equal(removedAccess.status, 403);
      assert.equal(removedAccess.body.code, 'ACCOUNT_INACTIVE');
      const removeAgain = await call(base, 'DELETE', '/api/team/members/6', admin());
      assert.equal(removeAgain.status, 409);
      assert.equal(removeAgain.body.code, 'MEMBER_ALREADY_REMOVED');

      // Removed member can be re-invited (reactivated as a fresh invite).
      const reinvite = await call(base, 'POST', '/api/team/invite', admin(), {
        email: 'director2@org1.test', role: 'SALES_MANAGER',
      });
      assert.equal(reinvite.status, 201);
      assert.equal(reinvite.body.reactivated, true);
      assert.equal(reinvite.body.user.status, 'invited');

      const removedAudit = await getAuditStore().list(1, { action: 'team.member_removed' });
      assert.ok(removedAudit.entries.some((e) => e.outcome === 'success' && e.resourceId === '6'));
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 cross-org isolation: foreign ids are 404, lists never leak', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      const invite = await call(base, 'POST', '/api/team/invite', admin(), { email: 'iso@org1.test', role: 'SDR' });
      assert.equal(invite.status, 201);
      const org2 = headersFor('org2-token');

      assert.equal((await call(base, 'PATCH', '/api/team/members/3/role', org2, { role: 'SDR' })).status, 404);
      assert.equal((await call(base, 'DELETE', '/api/team/members/3', org2)).status, 404);
      assert.equal((await call(base, 'POST', `/api/team/invites/${invite.body.user.id}/resend`, org2)).status, 404);
      assert.equal((await call(base, 'POST', `/api/team/invites/${invite.body.user.id}/revoke`, org2)).status, 404);

      const team2 = await call(base, 'GET', '/api/team', org2);
      const emails = [...team2.body.members, ...team2.body.invites].map((m: any) => m.email);
      assert.deepEqual(emails, ['director@org2.test']);

      // Inviting an email that belongs to another org does not reveal it.
      const foreign = await call(base, 'POST', '/api/team/invite', org2, { email: 'sdr@org1.test', role: 'SDR' });
      assert.equal(foreign.status, 409);
      assert.equal(foreign.body.code, 'EMAIL_EXISTS');
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 role change + expired invite resend + reactivation seat check', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      // Manager changes an SDR's role; audited.
      const change = await call(base, 'PATCH', '/api/team/members/3/role', headersFor('manager-token'), { role: 'ACCOUNT_EXECUTIVE' });
      assert.equal(change.status, 200);
      assert.equal(change.body.user.role, 'ACCOUNT_EXECUTIVE');
      const roleAudit = await getAuditStore().list(1, { action: 'team.role_change' });
      assert.ok(roleAudit.entries.some((e) => e.resourceId === '3' && (e.newData as any)?.role === 'ACCOUNT_EXECUTIVE'));

      // SDR cannot change roles.
      const sdrChange = await call(base, 'PATCH', '/api/team/members/3/role', headersFor('sdr-token'), { role: 'SDR' });
      assert.equal(sdrChange.status, 403);
      assert.equal(sdrChange.body.code, 'PERMISSION_DENIED');

      // Expired invite holds no seat; resend renews it.
      const invite = await call(base, 'POST', '/api/team/invite', admin(), { email: 'exp@org1.test', role: 'SDR' });
      assert.equal(invite.status, 201);
      await updateDbTeamUser(1, invite.body.user.id, { inviteExpiresAt: new Date(Date.now() - 1000) });
      const teamExpired = await call(base, 'GET', '/api/team', admin());
      const expired = teamExpired.body.invites.find((i: any) => i.email === 'exp@org1.test');
      assert.equal(expired.inviteExpired, true);
      const seatsWithExpired = teamExpired.body.seats.used;
      const resend = await call(base, 'POST', `/api/team/invites/${invite.body.user.id}/resend`, admin());
      assert.equal(resend.status, 200);
      const teamResent = await call(base, 'GET', '/api/team', admin());
      assert.equal(teamResent.body.seats.used, seatsWithExpired + 1);

      // Reactivation consumes a seat: org 6 is full (2/2) after invite.
      const org6 = headersFor('org6-token');
      const suspend = await call(base, 'PATCH', '/api/team/members/41/status', org6, { status: 'suspended' });
      assert.equal(suspend.status, 200);
      const fill = await call(base, 'POST', '/api/team/invite', org6, { email: 'fill@org6.test', role: 'SDR' });
      assert.equal(fill.status, 201);
      const reactivate = await call(base, 'PATCH', '/api/team/members/41/status', org6, { status: 'active' });
      assert.equal(reactivate.status, 402);
      assert.equal(reactivate.body.code, 'PLAN_SEAT_LIMIT');
    });
  } finally { auth.cleanup(); }
});

test('MCA-053 permission enforcement on billing/sender/audit/export/delete/settings routes', async () => {
  const auth = setup();
  try {
    await withServer(async (base) => {
      const sdr = headersFor('sdr-token');
      const analyst = headersFor('analyst-token');
      const manager = headersFor('manager-token');

      // Billing: SDR denied, manager passes the gate (400 unknown plan).
      const sdrCheckout = await call(base, 'POST', '/api/billing/checkout', sdr, { planId: 'nope' });
      assert.equal(sdrCheckout.status, 403);
      assert.equal(sdrCheckout.body.permission, 'billing.manage');
      const mgrCheckout = await call(base, 'POST', '/api/billing/checkout', manager, { planId: 'nope' });
      assert.equal(mgrCheckout.status, 400);

      // Senders: SDR denied, manager passes the gate (400 bad number).
      const sdrSender = await call(base, 'POST', '/api/senders', sdr, { phoneE164: 'bad' });
      assert.equal(sdrSender.status, 403);
      assert.equal(sdrSender.body.permission, 'sender.manage');
      const mgrSender = await call(base, 'POST', '/api/senders', manager, { phoneE164: 'bad' });
      assert.equal(mgrSender.status, 400);
      const sdrSenderLegacy = await call(base, 'POST', '/api/sender-identities', sdr, { phoneE164: 'bad' });
      assert.equal(sdrSenderLegacy.status, 403);

      // Audit: analyst + manager allowed, SDR denied.
      assert.equal((await call(base, 'GET', '/api/audit-logs', analyst)).status, 200);
      assert.equal((await call(base, 'GET', '/api/audit-logs', manager)).status, 200);
      const sdrAudit = await call(base, 'GET', '/api/audit-logs', sdr);
      assert.equal(sdrAudit.status, 403);
      assert.equal(sdrAudit.body.permission, 'audit.read');

      // Export: SDR denied, analyst allowed through the gate.
      const sdrExport = await call(base, 'GET', '/api/sms/export', sdr);
      assert.equal(sdrExport.status, 403);
      assert.equal(sdrExport.body.permission, 'leads.export');
      const analystExport = await call(base, 'GET', '/api/sms/export', analyst);
      assert.notEqual(analystExport.status, 403);

      // Delete: SDR + analyst denied, manager passes the gate (400 empty).
      const sdrDelete = await call(base, 'POST', '/api/leads/bulk-delete', sdr, { leadIds: [] });
      assert.equal(sdrDelete.status, 403);
      assert.equal(sdrDelete.body.permission, 'leads.delete');
      assert.equal((await call(base, 'POST', '/api/leads/bulk-delete', analyst, { leadIds: [] })).status, 403);
      assert.equal((await call(base, 'DELETE', '/api/leads/123', sdr)).status, 403);
      assert.equal((await call(base, 'POST', '/api/leads/bulk-delete', manager, { leadIds: [] })).status, 400);

      // Settings: director only; manager denied.
      const mgrSettings = await call(base, 'PUT', '/api/settings/agency', manager, {});
      assert.equal(mgrSettings.status, 403);
      assert.equal(mgrSettings.body.permission, 'settings.manage');
      assert.notEqual((await call(base, 'PUT', '/api/settings/agency', admin(), {})).status, 403);

      // Every denial above left an audit row.
      const denied = await getAuditStore().list(1, { action: 'permission.denied', limit: 500 });
      const perms = new Set(denied.entries.map((e) => e.resourceId));
      for (const p of ['billing.manage', 'sender.manage', 'audit.read', 'leads.export', 'leads.delete', 'settings.manage']) {
        assert.ok(perms.has(p), `audit denial for ${p}`);
      }
    });
  } finally { auth.cleanup(); }
});
