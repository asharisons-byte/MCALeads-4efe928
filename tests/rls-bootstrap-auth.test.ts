import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDbUserByAuthWithClient } from '../src/db/repository.js';

// RLS bootstrap regression: under FORCE RLS (migration 0008) the pre-auth
// users lookup must run on the 'service'-context transaction client, or it
// returns 0 rows and every login is rejected NO_INVITE (live staging bug).
// These tests pin the raw-client lookup semantics used inside that
// transaction; the set_config('service') itself is applied by
// withOrganizationTransaction (src/db/rls.ts).

function fakeClient(rowsByUid: Record<string, any>, rowsByEmail: Record<string, any>) {
  const queries: { text: string; params?: any[] }[] = [];
  return {
    queries,
    async query(text: string, params?: any[]) {
      queries.push({ text, params });
      if (text.startsWith('UPDATE users SET uid')) return { rows: [] };
      if (text.includes('WHERE uid = $1')) {
        const row = rowsByUid[params![0]];
        return { rows: row ? [row] : [] };
      }
      if (text.includes('WHERE email = $1')) {
        const row = rowsByEmail[params![0]];
        return { rows: row ? [row] : [] };
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  };
}

const adminRow = {
  id: 7,
  uid: 'firebase-uid-1',
  email: 'admin@example.com',
  displayName: 'Staging Admin',
  role: 'Admin',
  status: 'active',
  organizationId: 1,
};

test('bootstrap lookup finds existing user by uid on service client', async () => {
  const client = fakeClient({ 'firebase-uid-1': adminRow }, {});
  const user = await resolveDbUserByAuthWithClient(client, {
    uid: 'firebase-uid-1',
    email: 'admin@example.com',
    email_verified: true,
  });
  assert.equal(user?.id, 7);
  assert.equal(user?.organizationId, 1);
  assert.equal(user?.status, 'active');
  assert.equal(client.queries.length, 1);
});

test('bootstrap lookup claims unclaimed invite via verified email', async () => {
  const inviteRow = { ...adminRow, uid: 'invite_abc', status: 'invited' };
  const client = fakeClient({}, { 'admin@example.com': inviteRow });
  const user = await resolveDbUserByAuthWithClient(client, {
    uid: 'firebase-uid-9',
    email: 'Admin@Example.com',
    email_verified: true,
  });
  assert.equal(user?.uid, 'firebase-uid-9');
  const update = client.queries.find((q) => q.text.startsWith('UPDATE users SET uid'));
  assert.deepEqual(update?.params, ['firebase-uid-9', 7]);
});

test('bootstrap lookup does not claim via unverified email or unknown uid', async () => {
  const inviteRow = { ...adminRow, uid: 'invite_abc', status: 'invited' };
  const client = fakeClient({}, { 'admin@example.com': inviteRow });
  const unverified = await resolveDbUserByAuthWithClient(client, {
    uid: 'firebase-uid-9',
    email: 'admin@example.com',
    email_verified: false,
  });
  assert.equal(unverified, null);
  assert.equal(client.queries.some((q) => q.text.includes('WHERE email')), false);

  const unknown = await resolveDbUserByAuthWithClient(client, { uid: 'nobody' });
  assert.equal(unknown, null);
});

test('bootstrap lookup does not steal an already-claimed email row', async () => {
  const client = fakeClient({}, { 'admin@example.com': adminRow });
  const user = await resolveDbUserByAuthWithClient(client, {
    uid: 'someone-else',
    email: 'admin@example.com',
    email_verified: true,
  });
  assert.equal(user, null);
  assert.equal(client.queries.some((q) => q.text.startsWith('UPDATE')), false);
});
