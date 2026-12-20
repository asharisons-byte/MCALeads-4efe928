import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  executeKeepOnlyLeads,
  KeepOnlyLeadsError,
  validateKeepLeadIds,
  type KeepOnlyLeadRow,
  type KeepOnlyLeadsStore,
} from '../src/server/keepOnlyLeads.js';

function fakeStore(initial: KeepOnlyLeadRow[]) {
  let leads = initial.map((l) => ({ ...l }));
  const audits: any[] = [];
  const store: KeepOnlyLeadsStore = {
    async withTransaction(fn) {
      const snapshot = leads.map((l) => ({ ...l }));
      try {
        return await fn({
          async loadActiveLeads(organizationId) {
            return leads
              .filter((l) => !l.deletedAt && Number(l.organizationId ?? 1) === organizationId)
              .map((l) => ({ ...l }));
          },
          async archiveOthers(organizationId, keepLeadIds, now) {
            let archived = 0;
            for (const lead of leads) {
              if (
                !lead.deletedAt &&
                Number(lead.organizationId ?? 1) === organizationId &&
                !keepLeadIds.includes(lead.leadId)
              ) {
                lead.deletedAt = now;
                lead.leadStatus = 'Archived';
                lead.updatedAt = now;
                archived += 1;
              }
            }
            return archived;
          },
        });
      } catch (err) {
        leads = snapshot;
        throw err;
      }
    },
    async audit(entry) {
      audits.push(entry);
    },
  };
  return { store, audits, leads: () => leads };
}

const seed = (): KeepOnlyLeadRow[] => [
  { leadId: 'MCA-1', businessName: 'Keep One', organizationId: 1, leadStatus: 'Contacted' },
  { leadId: 'MCA-2', businessName: 'Keep Two', organizationId: null, leadStatus: 'New Lead' },
  { leadId: 'MCA-3', businessName: 'Archive Me', organizationId: 1, leadStatus: 'Contacted' },
  { leadId: 'MCA-4', businessName: 'Other Org', organizationId: 2, leadStatus: 'Contacted' },
  {
    leadId: 'MCA-5',
    businessName: 'Already Deleted',
    organizationId: 1,
    leadStatus: 'Archived',
    deletedAt: new Date('2026-01-01T00:00:00Z'),
  },
];

test('validation: 1-100 unique non-empty IDs', () => {
  assert.deepEqual(validateKeepLeadIds([' MCA-1 ', 'MCA-2', 'MCA-1']), ['MCA-1', 'MCA-2']);
  assert.throws(() => validateKeepLeadIds([]), KeepOnlyLeadsError);
  assert.throws(() => validateKeepLeadIds('MCA-1'), KeepOnlyLeadsError);
  assert.throws(() => validateKeepLeadIds(['', '  ']), KeepOnlyLeadsError);
  assert.throws(
    () => validateKeepLeadIds(Array.from({ length: 101 }, (_, i) => `MCA-${i}`)),
    KeepOnlyLeadsError
  );
});

test('dry-run returns counts and kept businesses, mutates nothing, audits nothing', async () => {
  const fake = fakeStore(seed());
  const result = await executeKeepOnlyLeads({
    organizationId: 1,
    keepLeadIds: ['MCA-1', 'MCA-2'],
    dryRun: true,
    store: fake.store,
  });
  assert.equal(result.activeTotal, 3);
  assert.equal(result.keepCount, 2);
  assert.equal(result.archiveCount, 1);
  assert.equal(result.archivedCount, 0);
  assert.equal(result.remainingCount, 3);
  assert.deepEqual(result.keepLeads, [
    { id: 'MCA-1', business: 'Keep One' },
    { id: 'MCA-2', business: 'Keep Two' },
  ]);
  assert.equal(fake.leads().find((l) => l.leadId === 'MCA-3')?.deletedAt, undefined);
  assert.equal(fake.audits.length, 0);
});

test('missing/other-org/deleted keep ID aborts with missing list, no partial archive', async () => {
  const fake = fakeStore(seed());
  await assert.rejects(
    executeKeepOnlyLeads({
      organizationId: 1,
      keepLeadIds: ['MCA-1', 'MCA-4', 'MCA-5', 'MCA-404'],
      dryRun: false,
      confirmText: 'KEEP 4',
      store: fake.store,
    }),
    (err: any) => {
      assert.ok(err instanceof KeepOnlyLeadsError);
      assert.deepEqual(err.missingLeadIds, ['MCA-4', 'MCA-5', 'MCA-404']);
      return true;
    }
  );
  assert.equal(fake.leads().find((l) => l.leadId === 'MCA-3')?.deletedAt, undefined);
  assert.equal(fake.audits.length, 0);
});

test('confirm mismatch blocks execute', async () => {
  const fake = fakeStore(seed());
  await assert.rejects(
    executeKeepOnlyLeads({
      organizationId: 1,
      keepLeadIds: ['MCA-1', 'MCA-2'],
      dryRun: false,
      confirmText: 'KEEP 14',
      store: fake.store,
    }),
    /KEEP 2/
  );
  assert.equal(fake.leads().find((l) => l.leadId === 'MCA-3')?.deletedAt, undefined);
});

test('execute soft-deletes only other active org leads and audits', async () => {
  const fake = fakeStore(seed());
  const now = new Date('2026-12-21T00:00:00Z');
  const result = await executeKeepOnlyLeads({
    organizationId: 1,
    keepLeadIds: ['MCA-1', 'MCA-2'],
    dryRun: false,
    confirmText: 'KEEP 2',
    store: fake.store,
    now,
  });
  assert.equal(result.archivedCount, 1);
  assert.equal(result.remainingCount, 2);
  const archived = fake.leads().find((l) => l.leadId === 'MCA-3');
  assert.equal(archived?.deletedAt?.toISOString(), now.toISOString());
  assert.equal(archived?.leadStatus, 'Archived');
  assert.equal(archived?.updatedAt?.toISOString(), now.toISOString());
  assert.equal(fake.leads().find((l) => l.leadId === 'MCA-4')?.deletedAt, undefined);
  assert.equal(
    fake.leads().find((l) => l.leadId === 'MCA-5')?.deletedAt?.toISOString(),
    '2026-01-01T00:00:00.000Z'
  );
  assert.equal(fake.audits.length, 1);
  assert.equal(fake.audits[0].action, 'lead.keep_only');
  assert.deepEqual(fake.audits[0].newData.keepLeadIds, ['MCA-1', 'MCA-2']);
  assert.equal(fake.audits[0].newData.archivedCount, 1);
});

test('route and UI wiring: permission, endpoint, preview + KEEP confirm, no hardcoded IDs', () => {
  const routes = readFileSync(new URL('../src/routes/databaseRoutes.ts', import.meta.url), 'utf8');
  assert.match(routes, /\/leads\/keep-only/);
  assert.match(routes, /requirePermission\('leads\.delete'\)/);
  const repo = readFileSync(
    new URL('../src/db/keepOnlyLeadsRepository.ts', import.meta.url),
    'utf8'
  );
  assert.match(repo, /db\.transaction/);
  assert.match(repo, /deleted_at = /);
  assert.match(repo, /lead_status = 'Archived'/);
  assert.doesNotMatch(repo, /DELETE FROM leads/i);
  const ui = readFileSync(
    new URL('../src/components/MigrationAdminView.tsx', import.meta.url),
    'utf8'
  );
  assert.match(ui, /Keep only listed leads/);
  assert.match(ui, /\/api\/leads\/keep-only/);
  assert.match(ui, /dryRun,/);
  assert.match(ui, /KEEP \$\{/);
  assert.doesNotMatch(ui, /MCA-5576625|MCA-5583340/);
});
