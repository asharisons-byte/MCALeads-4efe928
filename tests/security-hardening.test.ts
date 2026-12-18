import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  findDbUserByEmail,
} from '../src/db/repository.js';
import { setFirebaseTokenVerifierForTest } from '../src/middleware/auth.js';
import { createRateLimiter } from '../src/middleware/security.js';
import { hashInviteToken } from '../src/utils/inviteToken.js';
import { app } from '../server.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      fn(`http://127.0.0.1:${addr.port}`)
        .then(() => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
        .catch((err) => {
          server.closeAllConnections?.();
          server.close(() => reject(err));
        });
    });
    server.on('error', reject);
  });
}

test('MCA-007 rate limiter returns 429 with Retry-After after limit', async () => {
  const limiter = createRateLimiter({ name: 'test-bucket', windowMs: 60_000, max: 2 });
  const run = () =>
    new Promise<{ status: number; headers: Record<string, string>; body: any }>((resolve) => {
      const headers: Record<string, string> = {};
      const req: any = { ip: '203.0.113.9', headers: {}, path: '/api/sms/send', method: 'POST' };
      const res: any = {
        setHeader: (k: string, v: string) => {
          headers[k.toLowerCase()] = v;
        },
        status(code: number) {
          this._code = code;
          return this;
        },
        json(body: any) {
          resolve({ status: this._code, headers, body });
          return this;
        },
      };
      limiter(req, res, () => resolve({ status: 200, headers, body: null }));
    });
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 200);
  const blocked = await run();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
});

test('MCA-007/009/021 headers present, health honest in-memory, bundle/sample paths 404', async () => {
  __resetInMemorySmsTestState();
  const prevDb = process.env.DATABASE_URL;
  const prevPg = process.env.POSTGRES_URL;
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  try {
    await withServer(async (baseUrl) => {
      const health = await fetch(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.match(health.headers.get('content-security-policy') || '', /default-src 'self'/);
      assert.equal(health.headers.get('x-powered-by'), null);
      const body: any = await health.json();
      assert.equal(body.database.mode, 'in-memory');
      assert.equal(body.status, 'degraded');
      assert.equal(body.degraded, true);
      assert.equal(typeof body.providers.telnyx, 'boolean');
      assert.equal(JSON.stringify(body).includes('DATABASE_URL'), false);

      const strict = await fetch(`${baseUrl}/api/health?strict=1`);
      assert.equal(strict.status, 503);

      for (const p of ['/server.mjs', '/server.mjs.map', '/assets/app.js.map', '/repaired_leads.csv']) {
        const res = await fetch(`${baseUrl}${p}`);
        assert.equal(res.status, 404, `${p} must not be public`);
      }
    });
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevPg === undefined) delete process.env.POSTGRES_URL;
    else process.env.POSTGRES_URL = prevPg;
  }
});

test('MCA-008 invite token hashed at rest, unverified blocked, verified claim single-use', async () => {
  __resetInMemorySmsTestState();
  __upsertInMemoryUserForTest({
    id: 1,
    uid: 'uid-admin',
    email: 'admin@mcaleads.test',
    displayName: 'Admin',
    role: 'AGENCY_DIRECTOR',
    status: 'active',
    organizationId: 1,
  });
  const tokens: Record<string, any> = {
    'tok-admin': { uid: 'uid-admin', email: 'admin@mcaleads.test', email_verified: true },
    'tok-unverified': { uid: 'uid-invitee', email: 'invitee@mcaleads.test', email_verified: false },
    'tok-verified': { uid: 'uid-invitee', email: 'invitee@mcaleads.test', email_verified: true },
  };
  setFirebaseTokenVerifierForTest((t: string) => tokens[t] || null);
  try {
    await withServer(async (baseUrl) => {
      const inviteRes = await fetch(`${baseUrl}/api/users/invite`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@mcaleads.test',
          firstName: 'Invitee',
          role: 'SDR',
        }),
      });
      assert.equal(inviteRes.status, 200);
      const inviteBody: any = await inviteRes.json();
      const token = new URLSearchParams(String(inviteBody.inviteLink).split('?')[1]).get('token');
      assert.ok(token);

      const stored = await findDbUserByEmail('invitee@mcaleads.test');
      assert.equal(stored.inviteToken, hashInviteToken(token!));
      assert.notEqual(stored.inviteToken, token);
      assert.equal(String(stored.uid).includes(token!), false);

      const unverified = await fetch(`${baseUrl}/api/users/invite/complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-unverified', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(unverified.status, 403);
      assert.equal((await unverified.json()).code, 'EMAIL_NOT_VERIFIED');

      const verified = await fetch(`${baseUrl}/api/users/invite/complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-verified', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(verified.status, 200);

      const reuse = await fetch(`${baseUrl}/api/users/invite/complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-verified', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(reuse.status, 410);
    });
  } finally {
    setFirebaseTokenVerifierForTest(null);
  }
});
