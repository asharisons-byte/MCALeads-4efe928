import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { app } from '../server.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';
import {
  __resetInMemoryTestState,
  addDbLeadNote,
  addDbLeadSms,
  createDbLead,
  getDbLeadById,
  getDbLeads,
  updateDbLead,
} from '../src/db/repository.js';
import {
  __resetMemoryAuditForTest,
  getAuditStore,
} from '../src/db/sprint2Repository.js';
import {
  __resetMemoryBillingForTest,
  __seedMemorySubscriptionForTest,
} from '../src/db/billingRepository.js';
import { __resetMemoryUsageForTest } from '../src/db/usageRepository.js';
import { __resetMemoryLeadManagementForTest } from '../src/db/leadManagementRepository.js';
import {
  __resetInMemoryJobStoreForTest,
  getJobStore,
} from '../src/db/jobQueueRepository.js';
import { drainJobQueue } from '../src/server/jobQueue.js';
import { leadImportJobHandler, validateImportRow } from '../src/server/leadImportService.js';
import {
  runLeadEnrichment,
  runLeadVerification,
  verifyEmailLocal,
  verifyPhoneLocal,
} from '../src/server/leadVerificationService.js';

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
const org2 = () => headersFor('org2-token');
const sdr = () => headersFor('sdr-token');
const manager = () => headersFor('manager-token');
const org5 = () => headersFor('org5-token');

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

function setup() {
  __resetInMemoryTestState();
  __resetMemoryLeadManagementForTest();
  __resetMemoryAuditForTest();
  __resetMemoryBillingForTest();
  __resetMemoryUsageForTest();
  __resetInMemoryJobStoreForTest();
  setupTestAuth({
    extraUsers: [
      { token: 'manager-token', id: 2, uid: 'uid-im-manager', email: 'manager@org1.test', role: 'SALES_MANAGER', organizationId: 1 },
      { token: 'sdr-token', id: 3, uid: 'uid-im-sdr', email: 'sdr@org1.test', role: 'SDR', organizationId: 1 },
      { token: 'org2-token', id: 10, uid: 'uid-im-org2', email: 'director@org2.test', role: 'AGENCY_DIRECTOR', organizationId: 2 },
      { token: 'org5-token', id: 30, uid: 'uid-im-org5', email: 'director@org5.test', role: 'AGENCY_DIRECTOR', organizationId: 5 },
    ],
  });
  // Org 5 on the trial plan: 500 contacts/month cap.
  __seedMemorySubscriptionForTest({ organizationId: 5, planId: 'trial', status: 'active' });
}

const director = { userId: 1, email: 'admin@mcaleads.test', role: 'AGENCY_DIRECTOR' };

test('MCA-033 local verification: format/heuristics only, never "verified"', () => {
  const ok = verifyPhoneLocal('(503) 555-2142');
  assert.equal(ok.status, 'format_valid_unverified');
  assert.equal(ok.normalizedValue, '+15035552142');

  const fictional = verifyPhoneLocal('(503) 555-0101');
  assert.equal(fictional.status, 'format_invalid');
  assert.ok(fictional.flags.some((f) => f.code === 'fictional_555'));

  const tollFree = verifyPhoneLocal('1-800-555-2142');
  assert.equal(tollFree.status, 'format_valid_unverified');
  assert.ok(tollFree.flags.some((f) => f.code === 'toll_free'));

  assert.equal(verifyPhoneLocal('').status, 'missing');
  assert.equal(verifyPhoneLocal('123').status, 'format_invalid');

  const email = verifyEmailLocal('info@mailinator.com');
  assert.equal(email.status, 'format_valid_unverified');
  assert.ok(email.flags.some((f) => f.code === 'disposable_domain'));
  assert.ok(email.flags.some((f) => f.code === 'role_account'));

  const typo = verifyEmailLocal('owner@gmial.com');
  assert.ok(typo.flags.some((f) => f.code === 'possible_typo'));

  assert.equal(verifyEmailLocal('not-an-email').status, 'format_invalid');
  assert.equal(verifyEmailLocal(null).status, 'missing');

  assert.deepEqual(validateImportRow({ phone: '5035550142' }), ['Business name is required']);
  assert.ok(validateImportRow({ business_name: 'X', email: 'bad' }).length > 0);
  assert.deepEqual(
    validateImportRow({ business_name: 'X', email: 'a@b.com', phone: '5035550142' }),
    []
  );
});

test('MCA-033 provider verification/enrichment: fail-closed without keys, whitelisted with', async () => {
  setup();
  const lead: any = await createDbLead({
    lead_id: 'VER-1', business_name: 'Verify Roofing', city: 'Portland', state: 'OR',
    phone: '(503) 555-2142', email: 'owner@verifyroofing.com',
    website: 'https://verifyroofing.com',
  }, undefined, { organizationId: 1 });

  // No provider env: honest unverified + enrichment unavailable, no fields.
  const local = await runLeadVerification(1, director, {}, lead.id, { env: {} });
  assert.equal(local.providerConfigured, false);
  for (const v of local.verifications) {
    assert.equal(v.status, 'format_valid_unverified');
    assert.equal(v.verified, false);
  }
  const noProvider = await runLeadEnrichment(1, director, {}, lead.id, { env: {} });
  assert.equal(noProvider.enrichment.status, 'unavailable');
  assert.deepEqual(noProvider.enrichment.fields, {});
  assert.equal(noProvider.enrichment.derived.websiteDomain, 'verifyroofing.com');
  assert.equal(noProvider.enrichment.derived.emailDomainMatchesWebsite, true);

  // Configured provider (injected fetch): verified only from its response.
  const env = {
    LEAD_VERIFICATION_PROVIDER_URL: 'https://provider.example/verify',
    LEAD_VERIFICATION_PROVIDER_API_KEY: 'test-key',
    LEAD_VERIFICATION_PROVIDER_NAME: 'test-provider',
    LEAD_ENRICHMENT_PROVIDER_URL: 'https://provider.example/enrich',
    LEAD_ENRICHMENT_PROVIDER_API_KEY: 'test-key',
  } as NodeJS.ProcessEnv;
  const fetchOk: any = async (url: string, init: any) => {
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    const payload = JSON.parse(init.body);
    if (String(url).endsWith('/verify')) {
      assert.ok(['phone', 'email'].includes(payload.channel));
      return { ok: true, status: 200, json: async () => ({ status: 'verified', details: { lineType: 'landline', apiKey: 'must-not-be-stored' } }) };
    }
    // Enrichment must not receive phone/email.
    assert.equal(payload.phone, undefined);
    assert.equal(payload.email, undefined);
    return {
      ok: true, status: 200,
      json: async () => ({ fields: { employeeRange: '11-50', foundedYear: 2009, secretSauce: 'drop-me' } }),
    };
  };
  const provided = await runLeadVerification(1, director, {}, lead.id, { env, fetchFn: fetchOk });
  for (const v of provided.verifications) {
    assert.equal(v.status, 'provider_verified');
    assert.equal(v.provider, 'test-provider');
    assert.equal((v.details.provider as any).apiKey, undefined, 'provider secrets are never stored');
  }
  const enriched = await runLeadEnrichment(1, director, {}, lead.id, { env, fetchFn: fetchOk });
  assert.equal(enriched.enrichment.status, 'enriched');
  assert.deepEqual(enriched.enrichment.fields, { employeeRange: '11-50', foundedYear: 2009 });

  // Provider down: falls back to local unverified, enrichment failed/empty.
  const fetchDown: any = async () => { throw new Error('connection refused'); };
  const fallback = await runLeadVerification(1, director, {}, lead.id, { env, fetchFn: fetchDown });
  for (const v of fallback.verifications) {
    assert.equal(v.status, 'format_valid_unverified');
    assert.ok(v.flags.some((f: any) => f.code === 'provider_error'));
  }
  const failedEnrich = await runLeadEnrichment(1, director, {}, lead.id, { env, fetchFn: fetchDown });
  assert.equal(failedEnrich.enrichment.status, 'failed');
  assert.deepEqual(failedEnrich.enrichment.fields, {});
});

test('MCA-033 async import: enqueue, dedup, per-row errors, progress, cross-org, cap', async () => {
  setup();
  const existing: any = await createDbLead({
    lead_id: 'IMP-EXISTING', business_name: 'Alpha Roofing', city: 'Portland',
    state: 'OR', phone: '(503) 555-0142',
  }, undefined, { organizationId: 1 });
  await createDbLead({
    lead_id: 'IMP-BETA', business_name: 'Beta Plumbing', city: 'Seattle',
    state: 'WA', phone: '(206) 555-0143',
  }, undefined, { organizationId: 1 });

  await withServer(async (base) => {
    const rows = [
      { business_name: 'Gamma Electric', city: 'Salem', state: 'OR', phone: '(971) 555-2144', email: 'hi@gammaelectric.com' },
      { city: 'Nowhere' },
      { business_name: 'Bad Email Co', email: 'not-an-email' },
      // Confirmed duplicate of Alpha (same name+phone), carries a new email.
      { business_name: 'Alpha Roofing', city: 'Portland', state: 'OR', phone: '(503) 555-0142', email: 'alpha@alpharoofing.com' },
      // Possible duplicate of Beta (exact name + city, no identifiers).
      { business_name: 'Beta Plumbing', city: 'Seattle', state: 'WA' },
      { business_name: 'Delta HVAC', city: 'Eugene', state: 'OR', phone: '(541) 555-2145' },
    ];
    const enqueued = await call(base, 'POST', '/api/lead-management/imports', admin(), {
      rows, fileName: 'leads.csv', idempotencyKey: 'batch-1', verifyContacts: true,
    });
    assert.equal(enqueued.status, 202);
    assert.equal(enqueued.body.run.status, 'queued');
    assert.equal(enqueued.body.run.totalRows, 6);
    const runId = enqueued.body.run.id;

    // Idempotent re-enqueue returns the same run, no second job.
    const again = await call(base, 'POST', '/api/lead-management/imports', admin(), {
      rows, fileName: 'leads.csv', idempotencyKey: 'batch-1',
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.run.id, runId);

    // Cross-org cannot see the run.
    const cross = await call(base, 'GET', `/api/lead-management/imports/${runId}`, org2());
    assert.equal(cross.status, 404);

    // Drain the durable queue like the cron worker does.
    const stats = await drainJobQueue(getJobStore(), { lead_import: leadImportJobHandler }, { workerId: 'test' });
    assert.equal(stats.succeeded, 1);

    const done = await call(base, 'GET', `/api/lead-management/imports/${runId}`, admin());
    assert.equal(done.status, 200);
    const run = done.body.run;
    assert.equal(run.status, 'completed_with_errors');
    assert.equal(run.progressPercent, 100);
    assert.equal(run.processedRows, 6);
    assert.equal(run.insertedCount, 2);
    assert.equal(run.mergedCount, 1);
    assert.equal(run.possibleDuplicateCount, 1);
    assert.equal(run.failedCount, 2);

    const byIndex = new Map<number, any>(done.body.rowResults.map((r: any) => [r.rowIndex, r]));
    assert.equal(byIndex.get(0).status, 'inserted');
    assert.equal(byIndex.get(0).verification.phone, 'format_valid_unverified');
    assert.equal(byIndex.get(1).status, 'error');
    assert.match(byIndex.get(1).errors[0], /Business name/);
    assert.equal(byIndex.get(2).status, 'error');
    assert.match(byIndex.get(2).errors[0], /Invalid email/);
    assert.equal(byIndex.get(3).status, 'merged');
    assert.equal(byIndex.get(4).status, 'possible_duplicate');
    assert.equal(byIndex.get(5).status, 'inserted');

    // Dedup merged the new email into the existing lead; no duplicate created.
    const alpha = await getDbLeadById(existing.id);
    assert.equal(alpha.email, 'alpha@alpharoofing.com');
    const orgLeads = await getDbLeads({ organizationId: 1 });
    assert.equal(orgLeads.filter((l: any) => l.businessName === 'Alpha Roofing').length, 1);
    assert.equal(orgLeads.length, 4);

    // Errors-only report.
    const errors = await call(base, 'GET', `/api/lead-management/imports/${runId}?errorsOnly=true`, admin());
    assert.equal(errors.body.rowResultsTotal, 3);

    // Row cap.
    const tooMany = await call(base, 'POST', '/api/lead-management/imports', admin(), {
      rows: Array.from({ length: 5001 }, (_, i) => ({ business_name: `Co ${i}` })),
    });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.code, 'LEAD_IMPORT_ROW_CAP');

    // Contact cap: org 5 trial = 500/month, whole-file check.
    const overCap = await call(base, 'POST', '/api/lead-management/imports', org5(), {
      rows: Array.from({ length: 501 }, (_, i) => ({ business_name: `Cap Co ${i}` })),
    });
    assert.equal(overCap.status, 402);
    assert.equal(overCap.body.code, 'USAGE_CAP_EXCEEDED');

    // Cancel a queued run; it must not process afterwards.
    const queued = await call(base, 'POST', '/api/lead-management/imports', admin(), {
      rows: [{ business_name: 'Never Imported Co', city: 'Bend', state: 'OR' }],
      idempotencyKey: 'batch-cancel',
    });
    const cancelId = queued.body.run.id;
    const cancelled = await call(base, 'POST', `/api/lead-management/imports/${cancelId}/cancel`, admin(), {});
    assert.equal(cancelled.body.run.status, 'cancelled');
    await drainJobQueue(getJobStore(), { lead_import: leadImportJobHandler }, { workerId: 'test' });
    const after = await getDbLeads({ organizationId: 1 });
    assert.equal(after.some((l: any) => l.businessName === 'Never Imported Co'), false);

    // Audit trail for the import lifecycle.
    const audit = await getAuditStore().list(1, { limit: 50 });
    assert.ok(audit.entries.some((e) => e.action === 'lead.import_enqueued'));
    assert.ok(audit.entries.some((e) => e.action === 'lead.import_completed'));
  });
});

test('MCA-034 candidates scored, manual merge with survivorship + history, undo, cross-org', async () => {
  setup();
  const survivor: any = await createDbLead({
    lead_id: 'MRG-SURVIVOR', business_name: 'Summit Roofing', city: 'Portland',
    state: 'OR', phone: '(503) 555-0160', email: 'keep@summitroofing.com',
    website: 'https://summitroofing.com', pipeline_stage: 'Contacted',
  }, undefined, { organizationId: 1 });
  const merged: any = await createDbLead({
    lead_id: 'MRG-DUP', business_name: 'Summit Roofing LLC', city: 'Portland',
    state: 'OR', phone: '(503) 555-0161', email: 'dup@summitroofing.com',
    website: 'https://summit-roofing.example.com', pipeline_stage: 'New Lead',
  }, undefined, { organizationId: 1, allowPossibleDuplicate: true });
  // Make it a confirmed duplicate (same normalized phone) as legacy data would.
  await updateDbLead(merged.id, { phone: '(503) 555-0160' }, { skipDuplicateCheck: true });
  const mergedRow = await getDbLeadById(merged.id);
  mergedRow.doNotContact = true;

  const org2Lead: any = await createDbLead({
    lead_id: 'MRG-ORG2', business_name: 'Summit Roofing', city: 'Portland',
    state: 'OR', phone: '(503) 555-0160',
  }, undefined, { organizationId: 2 });

  // History on the merged lead.
  await addDbLeadNote(merged.id, { content: 'Merged lead note', author: 'Tester' });
  await addDbLeadSms(merged.leadId, {
    phone: '+15035550160', message: 'History SMS', direction: 'Outbound',
    status: 'SENT', externalMessageId: 'sms_merge_1',
  });

  await withServer(async (base) => {
    // Batch A state: tags, custom field, pipeline on merged; verification.
    const vip = await call(base, 'POST', '/api/lead-management/tags', admin(), { name: 'VIP' });
    await call(base, 'POST', '/api/lead-management/tags/assign', admin(), {
      leadIds: [merged.id], tagIds: [vip.body.tag.id], action: 'add',
    });
    const field = await call(base, 'POST', '/api/lead-management/custom-fields', admin(), {
      label: 'Territory', fieldType: 'text',
    });
    const fieldId = field.body.field.id;
    await call(base, 'PUT', `/api/lead-management/leads/${survivor.id}/custom-values`, admin(), {
      values: { territory: 'North' },
    });
    await call(base, 'PUT', `/api/lead-management/leads/${merged.id}/custom-values`, admin(), {
      values: { territory: 'South' },
    });
    const pipeline = await call(base, 'POST', '/api/lead-management/pipelines', admin(), {
      name: 'Sales', stages: [{ name: 'Working' }, { name: 'Done' }],
    });
    const stageId = pipeline.body.pipeline.stages[0].id;
    await call(base, 'PUT', `/api/lead-management/leads/${merged.id}/pipeline`, admin(), {
      pipelineId: pipeline.body.pipeline.id, stageId,
    });
    await call(base, 'POST', `/api/lead-management/leads/${merged.id}/verification/run`, admin(), {});

    // Candidates: scored, confirmed, never auto-merged; SDR cannot see them.
    const sdrCandidates = await call(base, 'GET', '/api/lead-management/duplicates/candidates', sdr());
    assert.equal(sdrCandidates.status, 403);
    const candidates = await call(base, 'GET', '/api/lead-management/duplicates/candidates', manager());
    assert.equal(candidates.status, 200);
    assert.equal(candidates.body.autoMerge, false);
    const pair = candidates.body.candidates.find(
      (c: any) => [c.leadA.id, c.leadB.id].includes(Number(survivor.id)) &&
        [c.leadA.id, c.leadB.id].includes(Number(merged.id))
    );
    assert.ok(pair, 'confirmed phone duplicate is a candidate');
    assert.equal(pair.classification, 'confirmed');
    assert.ok(pair.score >= 90);
    assert.ok(pair.matchedFields.includes('phone'));
    assert.equal(pair.autoMerge, false);
    // Org 2's identical lead never appears in org 1 candidates.
    assert.equal(
      candidates.body.candidates.some(
        (c: any) => c.leadA.id === Number(org2Lead.id) || c.leadB.id === Number(org2Lead.id)
      ),
      false
    );

    // Preview shows survivorship + locked do-not-contact.
    const preview = await call(base, 'POST', '/api/lead-management/duplicates/preview', admin(), {
      survivorId: survivor.id, mergedId: merged.id,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.evaluation.classification, 'confirmed');
    assert.equal(preview.body.doNotContact.result, true);
    assert.equal(preview.body.doNotContact.locked, true);
    const emailField = preview.body.fields.find((f: any) => f.field === 'email');
    assert.equal(emailField.differs, true);
    assert.equal(emailField.defaultChoice, 'survivor');

    // No confirm = no merge.
    const unconfirmed = await call(base, 'POST', '/api/lead-management/duplicates/merge', admin(), {
      survivorId: survivor.id, mergedId: merged.id,
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.body.code, 'MERGE_CONFIRMATION_REQUIRED');

    // Cross-org merge is a 404, indistinguishable from missing.
    const cross = await call(base, 'POST', '/api/lead-management/duplicates/merge', admin(), {
      survivorId: survivor.id, mergedId: org2Lead.id, confirm: true,
    });
    assert.equal(cross.status, 404);

    // Merge: keep survivor email, take merged website + custom territory.
    const merge = await call(base, 'POST', '/api/lead-management/duplicates/merge', admin(), {
      survivorId: survivor.id,
      mergedId: merged.id,
      confirm: true,
      fieldChoices: { website: 'merged', [`customField:${fieldId}`]: 'merged' },
      note: 'Same business, duplicate import',
    });
    assert.equal(merge.status, 200, JSON.stringify(merge.body));
    assert.equal(merge.body.merge.status, 'completed');
    assert.equal(merge.body.undoAvailable, true);
    const mergeId = merge.body.merge.id;

    const survivorAfter = await getDbLeadById(survivor.id);
    assert.equal(survivorAfter.email, 'keep@summitroofing.com');
    assert.equal(survivorAfter.website, 'https://summit-roofing.example.com');
    assert.equal(survivorAfter.doNotContact, true, 'opt-out is never merged away');
    assert.ok((survivorAfter.notes ?? []).some((n: any) => n.content === 'Merged lead note'));
    assert.ok((survivorAfter.sms ?? []).some((m: any) => m.message === 'History SMS' || m.body === 'History SMS'));
    const mergedAfter = await getDbLeadById(merged.id);
    assert.ok(mergedAfter.deletedAt, 'merged lead is archived, not hard-deleted');

    const survivorTags = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/tags`, admin());
    assert.ok(survivorTags.body.tags.some((t: any) => t.name === 'VIP'));
    const survivorValues = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/custom-values`, admin());
    assert.equal(
      survivorValues.body.fields.find((v: any) => v.key === 'territory')?.value,
      'South'
    );
    const survivorPipeline = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/pipeline`, admin());
    assert.equal(survivorPipeline.body.assignment?.pipelineId, pipeline.body.pipeline.id);
    const survivorVerification = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/verification`, admin());
    assert.ok(survivorVerification.body.verifications.length >= 2);

    // Undo restores both leads and the moved Sprint 4 state.
    const undo = await call(base, 'POST', `/api/lead-management/duplicates/merges/${mergeId}/undo`, admin(), {
      confirm: true,
    });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(undo.body.merge.status, 'undone');

    const survivorRestored = await getDbLeadById(survivor.id);
    assert.equal(survivorRestored.website, 'https://summitroofing.com');
    assert.equal(survivorRestored.email, 'keep@summitroofing.com');
    const mergedRestored = await getDbLeadById(merged.id);
    assert.equal(mergedRestored.deletedAt ?? null, null);
    assert.ok((mergedRestored.notes ?? []).some((n: any) => n.content === 'Merged lead note'));

    const tagsAfterUndo = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/tags`, admin());
    assert.equal(tagsAfterUndo.body.tags.some((t: any) => t.name === 'VIP'), false);
    const mergedTags = await call(base, 'GET', `/api/lead-management/leads/${merged.id}/tags`, admin());
    assert.ok(mergedTags.body.tags.some((t: any) => t.name === 'VIP'));
    const valuesAfterUndo = await call(base, 'GET', `/api/lead-management/leads/${survivor.id}/custom-values`, admin());
    assert.equal(
      valuesAfterUndo.body.fields.find((v: any) => v.key === 'territory')?.value,
      'North'
    );
    const mergedValues = await call(base, 'GET', `/api/lead-management/leads/${merged.id}/custom-values`, admin());
    assert.equal(
      mergedValues.body.fields.find((v: any) => v.key === 'territory')?.value,
      'South'
    );
    const pipelineAfterUndo = await call(base, 'GET', `/api/lead-management/leads/${merged.id}/pipeline`, admin());
    assert.equal(pipelineAfterUndo.body.assignment?.pipelineId, pipeline.body.pipeline.id);

    // Second undo is refused; merge history + audit are visible.
    const undoAgain = await call(base, 'POST', `/api/lead-management/duplicates/merges/${mergeId}/undo`, admin(), {
      confirm: true,
    });
    assert.equal(undoAgain.status, 409);
    const history = await call(base, 'GET', '/api/lead-management/duplicates/merges', admin());
    assert.equal(history.body.merges[0].status, 'undone');
    const crossHistory = await call(base, 'GET', '/api/lead-management/duplicates/merges', org2());
    assert.equal(crossHistory.body.merges.length, 0);
    const audit = await getAuditStore().list(1, { limit: 50 });
    assert.ok(audit.entries.some((e) => e.action === 'lead.merged'));
    assert.ok(audit.entries.some((e) => e.action === 'lead.merge_undone'));
  });
});

test('MCA-033/034 migration 0012 batch B tables: org NOT NULL + FORCE RLS', () => {
  const sqlText = fs.readFileSync(
    path.join(process.cwd(), 'drizzle/0012_sprint4_lead_management.sql'),
    'utf8'
  );
  const tables = [
    'lead_import_runs', 'lead_contact_verifications',
    'lead_enrichments', 'lead_merge_records',
    // Batch C (MCA-035/039/046) appended to the same migration file.
    'call_recordings', 'org_sender_assignments', 'campaigns',
    'campaign_recipients', 'email_consents', 'email_suppressions',
    'email_send_attempts',
  ];
  for (const table of tables) {
    assert.match(sqlText, new RegExp(`CREATE TABLE IF NOT EXISTS "${table}"`), table);
    assert.match(sqlText, new RegExp(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`), table);
  }
  // 10 batch A + 4 batch B + 7 batch C tables, one policy + org NOT NULL each.
  assert.equal((sqlText.match(/CREATE POLICY "tenant_isolation"/g) || []).length, 21);
  assert.equal((sqlText.match(/"organization_id" integer NOT NULL/g) || []).length, 21);
});
