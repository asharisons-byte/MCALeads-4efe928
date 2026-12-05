import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterAndSortLeads,
  getLeadDisplayNameOrSerial,
  resolveNextLeadInOrderedCollection,
} from '../src/utils/leadSelection.js';
import type { Lead } from '../src/types.js';

function makeLead(overrides: Partial<Lead>): Lead {
  return {
    id: 1,
    lead_id: 'LD-1',
    business_name: 'Default Business',
    city: 'Dallas',
    state: 'TX',
    phone: '(214) 555-0100',
    niche: 'HVAC',
    pipeline_stage: 'New Lead',
    lead_score: 50,
    estimated_retainer: 2000,
    gaps: [],
    owner: 'Sophia',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Lead;
}

test('Next Lead Navigation follows LeadsTable ordering, filters, and handles all edge cases', async (t) => {
  const dataset: Lead[] = [
    makeLead({ id: 101, lead_id: 'LD-101', business_name: 'A-1 Appliance Sales & Service', lead_score: 95, city: 'Austin', pipeline_stage: 'New Lead', is_hot_target: true }),
    makeLead({ id: 102, lead_id: 'LD-102', business_name: 'Zebra Roofing Co', lead_score: 60, city: 'Dallas', pipeline_stage: 'Contacted', is_hot_target: false }),
    makeLead({ id: 103, lead_id: 'LD-103', business_name: 'ABC Plumbing', lead_score: 90, city: 'Austin', pipeline_stage: 'New Lead', is_hot_target: true }),
    makeLead({ id: 104, lead_id: 'LD-104', business_name: 'Midwest Electric', lead_score: 80, city: 'Houston', pipeline_stage: 'Audit Sent', is_hot_target: true }),
    makeLead({ id: 105, lead_id: 'LD-105', business_name: '', lead_score: 75, city: 'Austin', pipeline_stage: 'New Lead', is_hot_target: false }),
  ];

  await t.test('1 & 2. Opens first lead in score-desc order (ignoring numeric Serial No.) and steps consecutively', () => {
    const ordered = filterAndSortLeads(dataset, {
      view: 'All Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    });

    assert.deepEqual(
      ordered.map((l) => l.lead_id),
      ['LD-101', 'LD-103', 'LD-104', 'LD-105', 'LD-102']
    );

    // Current lead is LD-101 (Serial 101); next in score-desc order is LD-103 (ABC Plumbing), NOT Serial 102!
    const step1 = resolveNextLeadInOrderedCollection({
      currentLead: ordered[0],
      orderedLeads: ordered,
      authorizedLeads: dataset,
    });
    assert.equal(step1.nextLead?.lead_id, 'LD-103');
    assert.equal(getLeadDisplayNameOrSerial(step1.nextLead), 'ABC Plumbing');

    // Step consecutively to LD-104
    const step2 = resolveNextLeadInOrderedCollection({
      currentLead: step1.nextLead!,
      orderedLeads: ordered,
      authorizedLeads: dataset,
    });
    assert.equal(step2.nextLead?.lead_id, 'LD-104');
    assert.equal(getLeadDisplayNameOrSerial(step2.nextLead), 'Midwest Electric');

    // Step consecutively to LD-105 (missing business name -> falls back to Serial No.)
    const step3 = resolveNextLeadInOrderedCollection({
      currentLead: step2.nextLead!,
      orderedLeads: ordered,
      authorizedLeads: dataset,
    });
    assert.equal(step3.nextLead?.lead_id, 'LD-105');
    assert.equal(getLeadDisplayNameOrSerial(step3.nextLead), 'Serial No. 105');
  });

  await t.test('3 & 4. Respects active filters, search, and custom sorting', () => {
    // Filter to Austin + sort by business_name asc
    const orderedFiltered = filterAndSortLeads(dataset, {
      view: 'All Leads',
      sortField: 'business_name',
      sortOrder: 'asc',
      searchQuery: 'Austin',
      stages: [],
      locations: [],
      columnFilters: {},
    });

    // Note: in business_name asc: '' (empty string) < 'a-1...' < 'abc...'
    assert.deepEqual(
      orderedFiltered.map((l) => l.lead_id),
      ['LD-105', 'LD-101', 'LD-103']
    );

    const fromA1 = resolveNextLeadInOrderedCollection({
      currentLead: dataset[0], // A-1 Appliance
      orderedLeads: orderedFiltered,
      authorizedLeads: dataset,
    });
    assert.equal(fromA1.nextLead?.lead_id, 'LD-103');
    assert.equal(getLeadDisplayNameOrSerial(fromA1.nextLead), 'ABC Plumbing');

    // Hot Leads view filter
    const hotOrdered = filterAndSortLeads(dataset, {
      view: 'Hot Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
      searchQuery: '',
      stages: [],
      locations: [],
      columnFilters: {},
    });
    assert.deepEqual(
      hotOrdered.map((l) => l.lead_id),
      ['LD-101', 'LD-103', 'LD-104']
    );
  });

  await t.test('5. Last lead in the list returns null (No Next Lead)', () => {
    const ordered = filterAndSortLeads(dataset, {
      view: 'All Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
    });
    const lastLead = ordered[ordered.length - 1];
    const res = resolveNextLeadInOrderedCollection({
      currentLead: lastLead,
      orderedLeads: ordered,
      authorizedLeads: dataset,
    });
    assert.equal(res.nextLead, null);
  });

  await t.test('6. Skips deleted or unauthorized leads safely and preserves fallback if current lead edited out of filter', () => {
    const ordered = filterAndSortLeads(dataset, {
      view: 'Hot Leads',
      sortField: 'lead_score',
      sortOrder: 'desc',
    });
    // Suppose LD-103 was deleted or unauthorized (removed from authorizedLeads)
    const remainingAuthorized = dataset.filter((l) => l.lead_id !== 'LD-103');

    const res = resolveNextLeadInOrderedCollection({
      currentLead: dataset[0], // LD-101
      orderedLeads: ordered,
      authorizedLeads: remainingAuthorized,
    });
    // LD-103 is skipped cleanly -> navigates straight to LD-104
    assert.equal(res.nextLead?.lead_id, 'LD-104');

    // Stage edited out of filter fallback using previousOrderedIds
    const editedOutRes = resolveNextLeadInOrderedCollection({
      currentLead: dataset[0], // LD-101 no longer in filtered list
      orderedLeads: [dataset[2], dataset[3]], // LD-103, LD-104 remain
      authorizedLeads: dataset,
      previousOrderedIds: ['LD-101', 'LD-103', 'LD-104'],
    });
    assert.equal(editedOutRes.nextLead?.lead_id, 'LD-103');
  });
});
