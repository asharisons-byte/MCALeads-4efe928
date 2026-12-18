import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  getDbLeadById,
} from '../src/db/repository.js';
import { app } from '../server.js';
import { setupTestAuth, seedTestConsent } from './helpers/testAuthHelper.js';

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

type BackendMode = 'ok' | 'reject' | 'ambiguous' | 'no-cid';

async function withFakeSophia(
  modeRef: { mode: BackendMode },
  fn: (backendUrl: string, dials: () => number) => Promise<void>
) {
  let dialCount = 0;
  const backend = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') return res.end(JSON.stringify({ ok: true }));
    if (req.url === '/api/outbound/call' && req.method === 'POST') {
      dialCount += 1;
      if (modeRef.mode === 'reject') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid number' }));
      }
      if (modeRef.mode === 'ambiguous') {
        res.statusCode = 500;
        return res.end(JSON.stringify({ error: 'internal' }));
      }
      if (modeRef.mode === 'no-cid') {
        return res.end(JSON.stringify({ accepted: true }));
      }
      return res.end(JSON.stringify({ callControlId: `real-cid-${dialCount}` }));
    }
    if (req.url?.startsWith('/api/call/') && req.url.endsWith('/status')) {
      return res.end(JSON.stringify({ status: 'ended', ended: true, outcome: 'no_answer', turns: [] }));
    }
    if (req.url === '/api/hangup') return res.end(JSON.stringify({ ok: true }));
    res.statusCode = 404;
    return res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const addr = backend.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`, () => dialCount);
  } finally {
    backend.closeAllConnections?.();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
}

function withBackendEnv(url: string | null, fn: () => Promise<void>) {
  const prevUrl = process.env.AI_BACKEND_URL;
  const prevPublic = process.env.AI_BACKEND_PUBLIC_URL;
  if (url) process.env.AI_BACKEND_URL = url;
  else delete process.env.AI_BACKEND_URL;
  delete process.env.AI_BACKEND_PUBLIC_URL;
  return fn().finally(() => {
    if (prevUrl === undefined) delete process.env.AI_BACKEND_URL;
    else process.env.AI_BACKEND_URL = prevUrl;
    if (prevPublic === undefined) delete process.env.AI_BACKEND_PUBLIC_URL;
    else process.env.AI_BACKEND_PUBLIC_URL = prevPublic;
  });
}

async function seedLead(leadId: string, phone: string) {
  await createDbLead({
    lead_id: leadId,
    business_name: `Biz ${leadId}`,
    phone,
    organizationId: 1,
    pipeline_stage: 'New Lead',
  } as any);
}

function startBody(leadId: string, phone: string, idempotencyKey: string) {
  return {
    idempotencyKey,
    leadId,
    leadName: `Biz ${leadId}`,
    leadPhone: phone,
    agentName: 'Sophia',
  };
}

test('AI call: unconfigured backend fails closed (503), never simulates', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550101", "+15035550102", "+15035550103", "+15035550104", "+15035550105"]);
  const auth = setupTestAuth({});
  await seedLead('ACT-UNCONFIGURED', '+15035550101');
  await withBackendEnv(null, async () => {
    await withServer(async (baseUrl) => {
      const health = await fetch(`${baseUrl}/api/ai-calls/health`, { headers: auth.authHeaders });
      assert.equal(health.status, 503);
      assert.equal((await health.json()).code, 'AI_BACKEND_NOT_CONFIGURED');

      const start = await fetch(`${baseUrl}/api/ai-calls/start`, {
        method: 'POST',
        headers: { ...auth.authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(startBody('ACT-UNCONFIGURED', '+15035550101', 'key-unconfigured')),
      });
      assert.equal(start.status, 503);
      assert.equal((await start.json()).code, 'AI_BACKEND_NOT_CONFIGURED');
    });
  });
  auth.cleanup();
});

test('AI call: backend rejection is an honest failure and clears the guard', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550101", "+15035550102", "+15035550103", "+15035550104", "+15035550105"]);
  const auth = setupTestAuth({});
  await seedLead('ACT-REJECT', '+15035550102');
  const modeRef = { mode: 'reject' as BackendMode };
  await withFakeSophia(modeRef, async (backendUrl, dials) => {
    await withBackendEnv(backendUrl, async () => {
      await withServer(async (baseUrl) => {
        const start = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers: { ...auth.authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify(startBody('ACT-REJECT', '+15035550102', 'key-reject-1')),
        });
        assert.equal(start.status, 502);
        const body = await start.json();
        assert.equal(body.code, 'AI_CALL_REJECTED');
        assert.equal(dials(), 1);

        // Explicit rejection placed no call, so a fresh attempt may dial again.
        modeRef.mode = 'ok';
        const retry = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers: { ...auth.authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify(startBody('ACT-REJECT', '+15035550102', 'key-reject-2')),
        });
        assert.equal(retry.status, 200);
        assert.equal(dials(), 2);
      });
    });
  });
  auth.cleanup();
});

test('AI call: idempotency key and in-flight guard prevent double-dial', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550101", "+15035550102", "+15035550103", "+15035550104", "+15035550105"]);
  const auth = setupTestAuth({});
  await seedLead('ACT-IDEMPOTENT', '+15035550103');
  const modeRef = { mode: 'ok' as BackendMode };
  await withFakeSophia(modeRef, async (backendUrl, dials) => {
    await withBackendEnv(backendUrl, async () => {
      await withServer(async (baseUrl) => {
        const headers = { ...auth.authHeaders, 'Content-Type': 'application/json' };
        const first = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-IDEMPOTENT', '+15035550103', 'key-same')),
        });
        assert.equal(first.status, 200);
        const firstBody = await first.json();
        assert.equal(dials(), 1);

        // Client retry with the same key: original outcome, no second dial.
        const retrySameKey = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-IDEMPOTENT', '+15035550103', 'key-same')),
        });
        assert.equal(retrySameKey.status, 200);
        assert.equal((await retrySameKey.json()).callControlId, firstBody.callControlId);
        assert.equal(dials(), 1);

        // A different attempt while the call is active: refused, no second dial.
        const secondAttempt = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-IDEMPOTENT', '+15035550103', 'key-different')),
        });
        assert.equal(secondAttempt.status, 409);
        assert.equal((await secondAttempt.json()).code, 'AI_CALL_ALREADY_IN_PROGRESS');
        assert.equal(dials(), 1);

        // Once the backend reports the call ended, a new attempt may dial.
        const status = await fetch(
          `${baseUrl}/api/ai-calls/${encodeURIComponent(firstBody.callControlId)}/status`,
          { headers: auth.authHeaders }
        );
        assert.equal(status.status, 200);
        const afterEnd = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-IDEMPOTENT', '+15035550103', 'key-after-end')),
        });
        assert.equal(afterEnd.status, 200);
        assert.equal(dials(), 2);
      });
    });
  });
  auth.cleanup();
});

test('AI call: ambiguous outcome keeps the guard — no automatic redial', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550101", "+15035550102", "+15035550103", "+15035550104", "+15035550105"]);
  const auth = setupTestAuth({});
  await seedLead('ACT-AMBIGUOUS', '+15035550104');
  const modeRef = { mode: 'ambiguous' as BackendMode };
  await withFakeSophia(modeRef, async (backendUrl, dials) => {
    await withBackendEnv(backendUrl, async () => {
      await withServer(async (baseUrl) => {
        const headers = { ...auth.authHeaders, 'Content-Type': 'application/json' };
        const start = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-AMBIGUOUS', '+15035550104', 'key-amb-1')),
        });
        assert.equal(start.status, 502);
        assert.equal((await start.json()).code, 'AI_CALL_AMBIGUOUS');
        assert.equal(dials(), 1);

        const retry = await fetch(`${baseUrl}/api/ai-calls/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify(startBody('ACT-AMBIGUOUS', '+15035550104', 'key-amb-2')),
        });
        assert.equal(retry.status, 409);
        assert.equal(dials(), 1, 'ambiguous dial must not be retried automatically');
      });
    });
  });
  auth.cleanup();
});

test('AI call: simulated call results are rejected and never move pipeline stage', async () => {
  __resetInMemorySmsTestState();
  await seedTestConsent(["+15035550101", "+15035550102", "+15035550103", "+15035550104", "+15035550105"]);
  const auth = setupTestAuth({});
  await seedLead('ACT-SIMULATED', '+15035550105');
  await withServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/call-callback`, {
      method: 'POST',
      headers: { ...auth.authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leadId: 'ACT-SIMULATED',
        leadName: 'Biz ACT-SIMULATED',
        leadPhone: '+15035550105',
        callControlId: 'sophia_call_123_ACT-SIMULATED',
        turns: [
          { role: 'assistant', content: 'Hi there' },
          { role: 'user', content: 'Yes I have a minute' },
        ],
        outcome: 'Completed - Connected',
        duration: 26,
        agentName: 'Sophia',
      }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'SIMULATED_CALL_REJECTED');
  });
  const lead: any = await getDbLeadById('ACT-SIMULATED');
  assert.equal(lead?.pipeline_stage || lead?.leadStatus, 'New Lead', 'simulated call must not advance pipeline stage');
  auth.cleanup();
});
