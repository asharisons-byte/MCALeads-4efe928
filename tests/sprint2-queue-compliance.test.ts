import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryJobStore,
  UnknownOutcomeError,
  drainJobQueue,
  retryBackoffMs,
} from '../src/server/jobQueue.js';
import {
  checkComplianceGate,
  isQuietHours,
  nextAllowedSendTime,
  timezoneForLead,
  DEFAULT_COMPLIANCE_CONFIG,
} from '../src/server/complianceGate.js';
import {
  deriveSenderType,
  evaluateSender,
  normalizeE164,
} from '../src/server/senderRegistry.js';
import { InMemoryAuditStore, recordAudit } from '../src/server/auditLog.js';

test('MCA-018 queue: idempotent enqueue, claim once, progress, pause/cancel', async () => {
  const store = new InMemoryJobStore();
  const a = await store.enqueue({ organizationId: 1, jobType: 'sms', idempotencyKey: 'k1', payload: { to: '+1' }, campaignId: 'c1' });
  const dup = await store.enqueue({ organizationId: 1, jobType: 'sms', idempotencyKey: 'k1', payload: { to: '+1' }, campaignId: 'c1' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.job.id, a.job.id);
  const otherOrg = await store.enqueue({ organizationId: 2, jobType: 'sms', idempotencyKey: 'k1', payload: {}, campaignId: 'c1' });
  assert.equal(otherOrg.duplicate, false);

  await store.enqueue({ organizationId: 1, jobType: 'sms', idempotencyKey: 'k2', payload: {}, campaignId: 'c1' });
  const paused = await store.setCampaignStatus(1, 'c1', 'PAUSED');
  assert.equal(paused, 2);
  await store.setCampaignStatus(2, 'c1', 'PAUSED');
  assert.equal(await store.claimNext('w1', new Date(), 1000), null, 'paused campaign not claimable');
  await store.setCampaignStatus(1, 'c1', 'PENDING');
  const claimed = await store.claimNext('w1', new Date(), 1000);
  assert.ok(claimed);
  const second = await store.claimNext('w2', new Date(), 1000);
  assert.ok(second && second.id !== claimed.id, 'each job claimed once');
  const progress = await store.campaignProgress(1, 'c1');
  assert.equal(progress.total, 2);
  assert.equal(progress.RUNNING, 2);
});

test('MCA-018/019 queue: retry backoff, DLQ, UNKNOWN parks until resolved, replay', async () => {
  const store = new InMemoryJobStore();
  const now = new Date('2026-12-19T12:00:00Z');
  await store.enqueue({ organizationId: 1, jobType: 'sms', idempotencyKey: 'f1', payload: {}, maxAttempts: 2, runAfter: now });
  let stats = await drainJobQueue(store, { sms: async () => { throw new Error('provider 500'); } }, { workerId: 'w', now: () => now });
  assert.equal(stats.failed, 1);
  const job = (await store.listJobs(1)).jobs[0];
  assert.equal(job.status, 'PENDING');
  assert.ok(job.runAfter.getTime() > now.getTime(), 'backoff applied');
  const later = new Date(job.runAfter.getTime() + 1000);
  stats = await drainJobQueue(store, { sms: async () => { throw new Error('provider 500'); } }, { workerId: 'w', now: () => later });
  assert.equal(stats.deadLetter, 1);
  assert.equal((await store.getJob(1, job.id))?.status, 'DEAD_LETTER');
  assert.equal(await store.replayDeadLetter(1, job.id, later), true);
  assert.equal((await store.getJob(1, job.id))?.attempts, 0);

  await store.enqueue({ organizationId: 1, jobType: 'sms', idempotencyKey: 'u1', payload: {}, runAfter: now });
  stats = await drainJobQueue(
    store,
    { sms: async (j) => { if (j.idempotencyKey === 'u1') throw new UnknownOutcomeError('timeout', 'msg_123'); return { result: {} }; } },
    { workerId: 'w', now: () => later }
  );
  assert.equal(stats.unknown, 1);
  const unknown = (await store.listJobs(1, { status: 'UNKNOWN' })).jobs[0];
  assert.equal(unknown.providerRef, 'msg_123');
  // UNKNOWN is never claimed for blind retry
  const claimed = await store.claimNext('w', new Date(later.getTime() + 3600_000), 1000);
  assert.notEqual(claimed?.id, unknown.id);
  const resolved = await store.resolveUnknown(unknown.id, 'succeeded', later);
  assert.equal(resolved.status, 'SUCCEEDED');
  assert.ok(retryBackoffMs(1) < retryBackoffMs(2));
});

test('MCA-013 compliance gate: quiet hours, caps, disclosure, unknown timezone fail-closed', () => {
  const cfg = DEFAULT_COMPLIANCE_CONFIG;
  // 2026-12-19T04:00Z = 23:00 previous day in New York (EST) -> quiet
  const night = new Date('2026-12-19T04:00:00Z');
  assert.equal(isQuietHours(night, 'America/New_York', cfg), true);
  const day = new Date('2026-12-19T17:00:00Z'); // 12:00 EST
  assert.equal(isQuietHours(day, 'America/New_York', cfg), false);
  assert.equal(timezoneForLead({ stateRegion: 'TX' }), 'America/Chicago');
  assert.equal(timezoneForLead({ stateRegion: 'XX' }), null);

  const base = { channel: 'sms' as const, now: day, leadTimezone: 'America/New_York', sentLast24h: 0, sentLast7d: 0, totalAttempts: 0 };
  assert.equal(checkComplianceGate(base, cfg).allowed, true);
  assert.equal(checkComplianceGate({ ...base, now: night }, cfg).code, 'QUIET_HOURS');
  assert.equal(checkComplianceGate({ ...base, leadTimezone: null }, cfg).code, 'TIMEZONE_UNKNOWN');
  assert.equal(checkComplianceGate({ ...base, sentLast24h: 1 }, cfg).code, 'FREQUENCY_CAP_DAILY');
  assert.equal(checkComplianceGate({ ...base, sentLast7d: 3 }, cfg).code, 'FREQUENCY_CAP_WEEKLY');
  assert.equal(checkComplianceGate({ ...base, totalAttempts: 10 }, cfg).code, 'ATTEMPT_CAP');
  assert.equal(checkComplianceGate({ ...base, isAiGenerated: true }, cfg).code, 'AI_DISCLOSURE_REQUIRED');
  assert.equal(checkComplianceGate({ ...base, isAiGenerated: true, aiDisclosureIncluded: true }, cfg).allowed, true);
  // transactional reply bypasses quiet hours/caps but not disclosure
  assert.equal(checkComplianceGate({ ...base, now: night, transactional: true }, cfg).allowed, true);
  const next = nextAllowedSendTime(night, 'America/New_York', cfg);
  assert.equal(isQuietHours(next, 'America/New_York', cfg), false);
});

test('MCA-014 sender registry: toll-free vs 10DLC, unverified cannot send', () => {
  assert.equal(normalizeE164('833-313-0053'), '+18333130053');
  assert.equal(deriveSenderType('+18333130053'), 'toll_free');
  assert.equal(deriveSenderType('+12125550123'), '10dlc');
  const verifiedTf = [{ organizationId: 1, phoneE164: '+18333130053', senderType: 'toll_free' as const, channel: 'both' as const, verificationStatus: 'verified' as const, provider: 'Telnyx' }];
  assert.equal(evaluateSender(verifiedTf, { organizationId: 1, fromNumber: '+18333130053', channel: 'sms' }).allowed, true);
  assert.equal(evaluateSender(verifiedTf, { organizationId: 2, fromNumber: '+18333130053', channel: 'sms' }).code, 'SENDER_NOT_REGISTERED');
  const mislabelled = [{ ...verifiedTf[0], senderType: '10dlc' as const }];
  assert.equal(evaluateSender(mislabelled, { organizationId: 1, fromNumber: '+18333130053', channel: 'sms' }).code, 'SENDER_TYPE_MISMATCH');
  const pending = [{ ...verifiedTf[0], verificationStatus: 'pending' as const }];
  assert.equal(evaluateSender(pending, { organizationId: 1, fromNumber: '+18333130053', channel: 'sms' }).code, 'SENDER_NOT_VERIFIED');
  const dlcNoCampaign = [{ organizationId: 1, phoneE164: '+12125550123', senderType: '10dlc' as const, channel: 'sms' as const, verificationStatus: 'verified' as const, provider: 'Telnyx' }];
  assert.equal(evaluateSender(dlcNoCampaign, { organizationId: 1, fromNumber: '+12125550123', channel: 'sms' }).code, 'SENDER_10DLC_INCOMPLETE');
});

test('MCA-010 audit store: org-scoped, denied outcomes recorded', async () => {
  const store = new InMemoryAuditStore();
  await recordAudit(store, { organizationId: 1, action: 'sms.send', resourceType: 'lead', resourceId: '42', outcome: 'denied', reason: 'CONSENT_REQUIRED', actorEmail: 'a@example.com' });
  await recordAudit(store, { organizationId: 2, action: 'sms.send', resourceType: 'lead', resourceId: '42' });
  const org1 = await store.list(1, { action: 'sms.send' });
  assert.equal(org1.total, 1);
  assert.equal(org1.entries[0].outcome, 'denied');
  assert.equal(org1.entries[0].reason, 'CONSENT_REQUIRED');
});
