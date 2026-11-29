import test from 'node:test';
import assert from 'node:assert/strict';
import type { Lead } from '../src/types';
import {
  prepareLeadScoreRecalculation,
  recalculateAndUpdateLeadScore,
} from '../src/services/aiWorkforceService';

function createBaseLead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: 101,
    lead_id: 'TEST-SCORE-101',
    business_name: 'Cascade Valley Services',
    contact_name: 'Alex Morgan',
    phone: '',
    email: 'Not provided',
    website: 'https://cascadevalley.example.com',
    address: '123 Main St',
    city: 'Portland',
    state: 'OR',
    niche: 'Landscaping',
    gmb_status: 'Established',
    gmb_rating: 4.1,
    gmb_review_count: 14,
    gmb_url: 'https://maps.google.com/?cid=123',
    website_status: 'Active',
    pagespeed_score: 82,
    google_ads_status: 'Active',
    meta_pixel_status: 'Installed',
    seo_status: 'Average',
    lead_score: 49,
    score_breakdown: {
      business_fit: 12,
      gmb_opportunity: 11,
      website_opportunity: 6,
      seo_opportunity: 7,
      google_ads_opportunity: 3,
      meta_ads_opportunity: 3,
      reputation: 8,
      contactability: 2,
      revenue_potential: 0,
      total: 49,
    },
    gaps: [],
    opportunity_angle: 'Local growth',
    recommended_service: 'Website SEO',
    estimated_retainer: 1200,
    is_hot_target: false,
    pipeline_stage: 'New Lead',
    owner: 'Sophia (AI Sales Rep)',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    notes: [],
    original_data: {},
    ...overrides,
  };
}

test('recalculates lead_score, score_breakdown, and is_hot_target when scoring-relevant fields change', async () => {
  const baseLead = createBaseLead();

  const result = await recalculateAndUpdateLeadScore(
    baseLead,
    {
      niche: 'Emergency Plumbing',
      phone: '503-555-0144',
      email: 'owner@cascadeplumbing.com',
      website_status: 'No Website',
      website: 'Not provided',
      google_ads_status: 'No Ads',
      meta_pixel_status: 'No Pixel',
      seo_status: 'Weak',
      estimated_retainer: 2800,
      gaps: ['No Website', 'No Google Ads', 'Weak SEO'],
    },
    { persist: false, triggerSource: 'test-suite' }
  );

  assert.ok(result, 'Expected non-null recalculation result');
  assert.equal(result.previous_score, 49);
  assert.ok(result.new_score >= 85, `Expected high recalculated score >= 85, got ${result.new_score}`);
  assert.equal(result.score_changed, true);
  assert.equal(result.is_hot_target, true);
  assert.equal(result.updates_with_score.lead_score, result.new_score);
  assert.equal(result.updates_with_score.is_hot_target, true);
  assert.equal(result.updates_with_score.score_breakdown?.total, result.new_score);
  assert.equal(result.updated_lead.lead_score, result.new_score);
  assert.ok(result.intelligence.overall_priority_score > 0);
});

test('preserves explicit lead_score override while syncing breakdown total', () => {
  const baseLead = createBaseLead();

  const result = prepareLeadScoreRecalculation(
    baseLead,
    {
      phone: '503-555-0199',
      lead_score: 91,
    },
    { triggerSource: 'ai-enrichment' }
  );

  assert.equal(result.new_score, 91);
  assert.equal(result.updates_with_score.lead_score, 91);
  assert.equal(result.updates_with_score.score_breakdown?.total, 91);
  assert.equal(result.updated_lead.lead_score, 91);
});

test('does not overwrite existing lead_score when updating non-scoring fields', () => {
  const baseLead = createBaseLead({ lead_score: 77 });

  const result = prepareLeadScoreRecalculation(
    baseLead,
    {
      contact_name: 'Jordan Taylor',
      address: '456 Oak Ave',
      yelp_url: 'https://www.yelp.com/biz/cascade-valley-services-portland',
    },
    { triggerSource: 'profile-edit' }
  );

  assert.equal(result.score_changed, false);
  assert.equal(result.new_score, 77);
  assert.equal(result.updates_with_score.lead_score, undefined);
  assert.equal(result.updated_lead.lead_score, 77);
});

test('recalculates multi-dimensional intelligence when pipeline_stage advances without overwriting core lead_score', () => {
  const baseLead = createBaseLead({
    lead_score: 74,
    phone: '503-555-0122',
    email: 'info@cascade.com',
  });

  const result = prepareLeadScoreRecalculation(
    baseLead,
    {
      pipeline_stage: 'Proposal Sent',
      engagement_score: 80,
    },
    { triggerSource: 'pipeline-move' }
  );

  assert.equal(result.new_score, 74);
  assert.equal(result.updates_with_score.lead_score, undefined);
  assert.ok(
    (result.updates_with_score.buying_intent_score ?? 0) >= 75,
    `Expected buying_intent_score >= 75 on Proposal Sent, got ${result.updates_with_score.buying_intent_score}`
  );
  assert.ok(result.updates_with_score.intelligence);
});
