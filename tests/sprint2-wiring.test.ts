import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import { __resetInMemoryJobStoreForTest } from '../src/db/jobQueueRepository.js';
import { lookupTelnyxMessageStatus } from '../src/services/telnyxSmsSender.js';

process.env.CRON_SECRET = 'test-cron-secret-sprint2';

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

test('MCA-018 jobs API: enqueue idempotent, list org-scoped, campaign progress/pause', async () => {
  __resetInMemoryJobStoreForTest();
  const auth = setupTestAuth();
  await withServer(async (base) => {
    const headers = { 'Content-Type': 'application/json', ...auth.authHeaders };
    const payload = {
      jobType: 'sms', idempotencyKey: 'job-key-1', campaignId: 'camp-1',
      payload: { to: '+12125550123', content: 'hello', idempotencyKey: 'sms-key-1' },
    };
    const first = await fetch(`${base}/api/jobs`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(first.status, 201);
    const dup = await fetch(`${base}/api/jobs`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).duplicate, true);

    const list = await fetch(`${base}/api/jobs?campaignId=camp-1`, { headers });
    const listBody: any = await list.json();
    assert.equal(listBody.total, 1);

    const progress = await fetch(`${base}/api/jobs/campaigns/camp-1/progress`, { headers });
    assert.equal((await progress.json()).progress.PENDING, 1);

    const pause = await fetch(`${base}/api/jobs/campaigns/camp-1/pause`, { method: 'POST', headers });
    assert.equal((await pause.json()).changed, 1);
    const resume = await fetch(`${base}/api/jobs/campaigns/camp-1/resume`, { method: 'POST', headers });
    assert.equal((await resume.json()).changed, 1);
  });
});

test('MCA-018 cron drain requires secret; gate-blocked SMS job dead-letters, never sends', async () => {
  __resetInMemoryJobStoreForTest();
  const auth = setupTestAuth();
  await withServer(async (base) => {
    const headers = { 'Content-Type': 'application/json', ...auth.authHeaders };
    await fetch(`${base}/api/jobs`, {
      method: 'POST', headers,
      body: JSON.stringify({
        jobType: 'sms', idempotencyKey: 'job-blocked-1', campaignId: 'camp-2',
        payload: { to: '+12125550199', content: 'marketing', idempotencyKey: 'sms-blocked-1' },
      }),
    });
    const unauth = await fetch(`${base}/api/cron/drain-jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unauth.status, 401);
    const drain = await fetch(`${base}/api/cron/drain-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-cron-secret-sprint2' },
      body: JSON.stringify({ maxJobs: 5 }),
    });
    assert.equal(drain.status, 200);
    const stats: any = await drain.json();
    assert.equal(stats.claimed, 1);
    // No consent record for this number: consent gate blocks, job terminal.
    assert.equal(stats.deadLetter, 1);
    assert.equal(stats.succeeded, 0);
  });
});

test('MCA-014 sender registry API rejects type mismatch; verification is attested (MCA-030)', async () => {
  const auth = setupTestAuth();
  await withServer(async (base) => {
    const headers = { 'Content-Type': 'application/json', ...auth.authHeaders };
    const bad = await fetch(`${base}/api/sender-identities`, {
      method: 'POST', headers,
      body: JSON.stringify({ phoneE164: '+18333130053', senderType: '10dlc', channel: 'sms' }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'SENDER_TYPE_MISMATCH');
    // No direct-to-verified creation: registration starts unverified.
    const direct = await fetch(`${base}/api/sender-identities`, {
      method: 'POST', headers,
      body: JSON.stringify({ phoneE164: '+18333130053', senderType: 'toll_free', channel: 'both', verificationStatus: 'verified' }),
    });
    assert.equal(direct.status, 400);
    assert.equal((await direct.json()).code, 'SENDER_VERIFICATION_ATTESTATION_REQUIRED');
    const good = await fetch(`${base}/api/sender-identities`, {
      method: 'POST', headers,
      body: JSON.stringify({ phoneE164: '+18333130053', senderType: 'toll_free', channel: 'both' }),
    });
    assert.equal(good.status, 201);
    const sender = (await good.json()).sender;
    assert.equal(sender.verificationStatus, 'unverified');
    const pending = await fetch(`${base}/api/senders/${sender.id}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({ verificationStatus: 'pending', evidenceNote: 'Submitted to Telnyx toll-free verification' }),
    });
    assert.equal(pending.status, 200);
    const verified = await fetch(`${base}/api/senders/${sender.id}`, {
      method: 'PATCH', headers,
      body: JSON.stringify({
        verificationStatus: 'verified',
        evidenceNote: 'Telnyx portal shows toll-free verification approved',
        proofReference: 'tfv-test-1',
      }),
    });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).sender.verificationStatus, 'verified');
    const list = await fetch(`${base}/api/sender-identities`, { headers });
    assert.ok((await list.json()).senders.length >= 1);
  });
});

test('MCA-026 leads pagination returns true total and page metadata', async () => {
  const auth = setupTestAuth();
  await withServer(async (base) => {
    const headers = { ...auth.authHeaders };
    const res = await fetch(`${base}/api/leads?page=1&pageSize=2`, { headers });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.ok(Array.isArray(body.leads));
    assert.ok(body.leads.length <= 2);
    assert.equal(typeof body.total, 'number');
    assert.ok(body.total >= body.leads.length);
    assert.equal(body.pageSize, 2);
    const diag = await fetch(`${base}/api/leads/count-diagnostics`, { headers });
    assert.equal(diag.status, 200);
    const diagBody: any = await diag.json();
    assert.equal(
      diagBody.diagnostics.totalRows,
      diagBody.diagnostics.visibleToApi + diagBody.diagnostics.softDeleted
    );
  });
});

test('MCA-019 Telnyx status lookup maps sent/failed/unknown without guessing', async () => {
  const mk = (status: string, http = 200) => async () =>
    new Response(JSON.stringify({ data: { to: [{ status }] } }), { status: http });
  assert.equal((await lookupTelnyxMessageStatus({ apiKey: 'k', providerMessageId: 'm1', fetchImpl: mk('delivered') as any })).outcome, 'sent');
  assert.equal((await lookupTelnyxMessageStatus({ apiKey: 'k', providerMessageId: 'm1', fetchImpl: mk('delivery_failed') as any })).outcome, 'failed');
  assert.equal((await lookupTelnyxMessageStatus({ apiKey: 'k', providerMessageId: 'm1', fetchImpl: mk('weird') as any })).outcome, 'unknown');
  assert.equal((await lookupTelnyxMessageStatus({ apiKey: 'k', providerMessageId: 'missing', fetchImpl: mk('sent', 404) as any })).outcome, 'unknown');
});
