import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRevenueMetrics, countOptOuts } from '../src/services/metricDefinitions.js';
import { calculateRevenueMetrics } from '../src/services/commandCenterService.js';
import type { Client, Lead } from '../src/types.js';

function lead(partial: Partial<Lead>): Lead {
  return {
    lead_id: partial.lead_id || `lead-${Math.random()}`,
    business_name: 'Test Co',
    lead_score: 50,
    estimated_retainer: 0,
    pipeline_stage: 'New Lead',
    is_hot_target: false,
    ...partial,
  } as Lead;
}

const leads: Lead[] = [
  lead({ lead_id: 'won-actual', pipeline_stage: 'Won', actual_mrr: 3000, estimated_retainer: 2500 }),
  lead({ lead_id: 'retainer-actual', pipeline_stage: 'Retainer', actual_mrr: 2000, estimated_retainer: 1800 }),
  lead({ lead_id: 'won-missing', pipeline_stage: 'Won', estimated_retainer: 4000 }),
  lead({ lead_id: 'contacted', pipeline_stage: 'Contacted', estimated_retainer: 1500 }),
  lead({ lead_id: 'audit', pipeline_stage: 'Audit Sent', estimated_retainer: 1000 }),
  lead({ lead_id: 'proposal', pipeline_stage: 'Proposal Sent', estimated_retainer: 500 }),
  lead({ lead_id: 'new', pipeline_stage: 'New Lead', estimated_retainer: 700 }),
  lead({ lead_id: 'archived', pipeline_stage: 'Archived', estimated_retainer: 9999 }),
  lead({ lead_id: 'no-estimate', pipeline_stage: 'Contacted', estimated_retainer: 0 }),
];

test('Won MRR counts actual_mrr only, never estimated retainer', () => {
  const m = computeRevenueMetrics(leads);
  assert.equal(m.wonMrr, 5000);
  assert.equal(m.wonDeals, 3);
  assert.equal(m.wonDealsMissingActualMrr, 1);
});

test('Pipeline MRR is active stages only; potential adds New Lead; archived excluded', () => {
  const m = computeRevenueMetrics(leads);
  assert.equal(m.pipelineMrr, 3000);
  assert.equal(m.potentialValue, 3700);
  assert.equal(m.activeOpportunities, 4);
});

test('Empty input is honest zero, never seeded numbers', () => {
  const m = computeRevenueMetrics([], []);
  assert.equal(m.wonMrr, 0);
  assert.equal(m.pipelineMrr, 0);
  assert.equal(m.potentialValue, 0);
  assert.equal(m.clientMrr, 0);
  assert.equal(m.conversionRate, 0);
});

test('Client MRR is separate from Won MRR and excludes churned', () => {
  const clients = [
    { client_id: 'c1', actual_mrr: 1200, status: 'Active' },
    { client_id: 'c2', actual_mrr: 800, status: 'At Risk' },
    { client_id: 'c3', actual_mrr: 5000, status: 'Churned' },
  ] as Client[];
  const m = computeRevenueMetrics(leads, clients);
  assert.equal(m.wonMrr, 5000);
  assert.equal(m.clientMrr, 2000);
  assert.equal(m.atRiskMrr, 800);
  assert.equal(m.activeClients, 2);
});

test('Organisation filter excludes other-org records', () => {
  const mixed = [
    lead({ lead_id: 'org1', pipeline_stage: 'Won', actual_mrr: 1000, organization_id: 1 } as Partial<Lead>),
    lead({ lead_id: 'org2', pipeline_stage: 'Won', actual_mrr: 9000, organization_id: 2 } as Partial<Lead>),
  ];
  assert.equal(computeRevenueMetrics(mixed, [], 1).wonMrr, 1000);
  assert.equal(computeRevenueMetrics(mixed, [], 2).wonMrr, 9000);
});

test('Command Center revenue delegates to the single definition', () => {
  const m = computeRevenueMetrics(leads);
  const cc = calculateRevenueMetrics(leads);
  assert.equal(cc.confirmedWonMRR, m.wonMrr);
  assert.equal(cc.estimatedPipelineMRR, m.pipelineMrr);
  assert.equal(cc.potentialTotalPipelineValue, m.potentialValue);
  assert.equal(cc.wonDealsCount, m.wonDeals);
});

test('Opt-out count unions registry, messages and leads deduped by phone', () => {
  const count = countOptOuts({
    registryPhones: ['+1 (503) 555-0100'],
    messagePhones: ['5035550100', '+15035550101'],
    leads: [
      lead({ phone: '503-555-0101', sms_opt_out: true }),
      lead({ phone: '503-555-0102', sms_opt_out: true }),
      lead({ phone: '503-555-0103', sms_opt_out: false }),
    ],
  });
  assert.equal(count, 3);
  assert.equal(countOptOuts({}), 0);
});
