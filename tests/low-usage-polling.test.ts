import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  __resetInMemorySmsTestState,
  __upsertInMemoryUserForTest,
  createDbLead,
  recordDbInboundSms,
  getDbSmsCounts,
} from '../src/db/repository.js';
import { SHARED_SMS_POLL_INTERVAL_MS, SMS_PAGE_SIZE } from '../src/services/messagingService.js';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('Hobby-safe polling: unread every 120s, SMS page 100, no messages fetch on unchanged poll', () => {
  assert.equal(SHARED_SMS_POLL_INTERVAL_MS, 120_000);
  assert.equal(SMS_PAGE_SIZE, 100);
  const svc = read('src/services/messagingService.ts');
  assert.ok(!svc.includes('const syncLimit = 200'), 'sync must not fetch 200');
  assert.ok(!svc.includes("fetch('/api/sms/messages?limit=200'"), 'backfill check must not fetch 200');
  assert.match(svc, /unreadChanged \|\| \(force && options\?\.syncMessages\)/);
  assert.match(svc, /document\.hidden/);
  const view = read('src/components/SMSOutreachView.tsx');
  assert.match(view, /fetchSmsCounts/);
  assert.match(view, /Load older/);
  assert.match(view, /Showing last \$\{uniqueMessages\.length\} of \$\{metrics\.total\} messages/);
  assert.match(view, /searchSMSMessagesServer/);
  assert.ok(!view.includes('    loadArchiveSummary();'), 'archive summary must be lazy');
  const analyzer = read('src/components/SophiaSmsAnalyzerPanel.tsx');
  assert.match(analyzer, /useState\(true\); \/\/ collapsed until user opens/);
  assert.match(analyzer, /if \(!hasLoaded\) return/);
  const routes = read('src/routes/smsDatabaseRoutes.ts');
  assert.match(routes, /Math\.min\(parsedLimit, 100\)/);
});

test('getDbSmsCounts returns true totals beyond loaded page (in-memory parity)', async () => {
  __resetInMemorySmsTestState();
  const admin = __upsertInMemoryUserForTest({
    id: 977, uid: 'uid-counts', email: 'counts@marketingcharm.com',
    displayName: 'Counts Admin', role: 'ADMIN',
  });
  await createDbLead({ lead_id: 'CNT-1', business_name: 'Counts One', phone: '+15035559001', phone_e164: '+15035559001' });
  await createDbLead({ lead_id: 'CNT-2', business_name: 'Counts Two', phone: '+15035559002', phone_e164: '+15035559002' });
  for (let i = 0; i < 60; i++) {
    await recordDbInboundSms({ phone: i % 2 ? '+15035559001' : '+15035559002', message: `reply ${i}`, externalMessageId: `cnt-${i}` });
  }
  await recordDbInboundSms({ phone: '+15035559099', message: 'STOP', externalMessageId: 'cnt-stop' });
  const counts = await getDbSmsCounts(admin);
  assert.equal(counts.total, 61);
  assert.equal(counts.inbound, 61);
  assert.equal(counts.uniqueContractors, 3);
  assert.equal(counts.unlinked, 1);
  assert.ok(counts.unreadInbound >= 60);
});

test('counts endpoint + cache headers + leads default page cap', () => {
  const routes = read('src/routes/smsDatabaseRoutes.ts');
  assert.match(routes, /'\/sms\/counts'/);
  assert.match(routes, /private, max-age=45/);
  const leadRoutes = read('src/routes/databaseRoutes.ts');
  assert.match(leadRoutes, /DEFAULT_LEADS_PAGE_SIZE = 500/);
  const vercel = JSON.parse(read('vercel.json'));
  for (const c of vercel.crons) assert.match(c.schedule, /^0 \d+ \* \* \*$/, 'crons daily only');
});
