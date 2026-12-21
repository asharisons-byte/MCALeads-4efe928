import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  getDbLeads,
  recordDbInboundSms,
  getDbUnreadSmsSummary,
  markDbSingleSmsMessageAsRead,
} from '../src/db/repository.js';
import { app } from '../server.js';
import { getLeads, getLastLeadsFetchError, addActivity, getActivities } from '../src/services/leadService.js';
import { saveCommunication, getCommunications } from '../src/services/communicationService.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

async function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('getDbUnreadSmsSummary includeMessages returns unread inbound messages and excludes read ones', async () => {
  __resetInMemorySmsTestState();
  const adminUser = __upsertInMemoryUserForTest({
    id: 901,
    uid: 'uid-perf-admin',
    email: 'perf-admin@marketingcharm.com',
    displayName: 'Perf Admin',
    role: 'ADMIN',
  });

  await createDbLead({
    lead_id: 'PERF-LEAD-1',
    business_name: 'Cascade Heating LLC',
    phone: '+15035558101',
    phone_e164: '+15035558101',
  });

  await recordDbInboundSms({
    phone: '+15035558101',
    message: 'Inbound reply 1',
    externalMessageId: 'perf-in-1',
  });
  await recordDbInboundSms({
    phone: '+15035558101',
    message: 'Inbound reply 2',
    externalMessageId: 'perf-in-2',
  });

  const summary = await getDbUnreadSmsSummary(adminUser, { includeMessages: true });
  assert.equal(summary.totalUnread, 2);
  assert.equal(summary.unreadMessages?.length, 2);
  assert.equal(summary.unreadMessages?.[0]?.businessName, 'Cascade Heating LLC');

  const firstId = summary.unreadMessages?.[0]?.id;
  assert.ok(typeof firstId === 'number');
  await markDbSingleSmsMessageAsRead(adminUser, firstId);

  const afterRead = await getDbUnreadSmsSummary(adminUser, { includeMessages: true });
  assert.equal(afterRead.totalUnread, 1);
  assert.equal(afterRead.unreadMessages?.length, 1);
  assert.notEqual(afterRead.unreadMessages?.[0]?.id, firstId);
});

test('getDbLeads supports >5000 leads with explicit limit; /api/leads defaults to 100-page with true total (low-usage)', async () => {
  __resetInMemorySmsTestState();

  const leadsRef = (await import('../src/db/repository.js')).getInMemorySmsRepositoryRefs().leads;
  for (let i = 0; i < 5100; i++) {
    leadsRef.push({
      id: 10000 + i,
      leadId: `BULK-LIMIT-${i}`,
      businessName: `Test Business Number ${i} with Extra Searchable Padding Words`,
      phone: `(503) 555-${String(i).padStart(4, '0')}`,
      leadStatus: 'New Lead',
      leadScore: 75,
      createdAt: new Date(Date.now() - i * 1000),
      updatedAt: new Date(),
      deletedAt: null,
      rawPayload: { note: 'Padding payload to exceed 32KB threshold for gzip verification' },
    });
  }

  const all = await getDbLeads({ limit: 10000 });
  assert.equal(all.length, 5100);

  const auth = setupTestAuth();
  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/leads`, {
      headers: { 'Accept-Encoding': 'gzip', ...auth.authHeaders },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.leads.length, 100);
    assert.equal(json.total, 5100);
    assert.equal(json.stageCounts['New Lead'], 5100);
    assert.ok(!('rawPayload' in json.leads[0]));
  } finally {
    auth.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('getLeads deduplicates concurrent fetches, reports errors without throwing, and localStorage caches are capped at 250 items', async () => {
  const storage = new Map<string, string>();
  const origLocalStorage = (globalThis as any).localStorage;
  const origFetch = globalThis.fetch;

  (globalThis as any).localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return new Response(JSON.stringify({ leads: [{ leadId: 'DEDUP-FETCH-1', businessName: 'Acme Co' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const [a, b, c] = await Promise.all([getLeads(), getLeads(), getLeads()]);
    assert.equal(fetchCalls, 1, 'Concurrent getLeads calls must share a single in-flight request');
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.equal(c.length, 1);
    assert.equal(getLastLeadsFetchError(), null);

    // Failed fetch sets getLastLeadsFetchError()
    globalThis.fetch = (async () => new Response('Server overloaded', { status: 503 })) as any;
    const failed = await getLeads();
    assert.deepEqual(failed, []);
    assert.match(getLastLeadsFetchError() || '', /503/);

    // Verify localStorage caps at 250 items for activities and communications
    for (let i = 0; i < 275; i++) {
      addActivity({
        id: `act-${i}`,
        activity_id: `act-${i}`,
        lead_id: 'PERF-1',
        lead_name: 'Perf',
        timestamp: new Date(Date.now() + i).toISOString(),
        type: 'note_added',
        activity_type: 'note_added',
        channel: 'SYSTEM',
        title: 'Note',
        description: `Entry ${i}`,
        author: 'Test',
        source: 'Test',
      });
      saveCommunication({
        lead_id: 'PERF-1',
        channel: 'SMS',
        direction: 'OUTBOUND',
        status: 'SENT',
        content: `Msg ${i}`,
      });
    }
    assert.equal(getActivities().length, 250);
    assert.equal(getCommunications().length, 250);
  } finally {
    globalThis.fetch = origFetch;
    if (origLocalStorage === undefined) {
      delete (globalThis as any).localStorage;
    } else {
      (globalThis as any).localStorage = origLocalStorage;
    }
  }
});
