import { Lead, PipelineStage } from '../types';
import { validateYelpUrl, resolveYelpUrlAlias } from './yelpUrl.js';

export function mapDbLeadRowToLead(dbLead: any): Lead {
  const raw = dbLead?.rawPayload || dbLead?.original_data || {};
  const resolvedYelpRaw =
    dbLead && 'yelpUrl' in dbLead
      ? dbLead.yelpUrl
      : dbLead && 'yelp_url' in dbLead
      ? dbLead.yelp_url
      : resolveYelpUrlAlias(raw);
  const yelpCheck = validateYelpUrl(resolvedYelpRaw);
  const resolvedScore = dbLead?.leadScore ?? dbLead?.lead_score ?? raw?.lead_score ?? 70;

  return {
    ...raw,
    id: dbLead?.id,
    lead_id: dbLead?.leadId || dbLead?.lead_id || raw?.lead_id,
    business_name: dbLead?.businessName || dbLead?.business_name || raw?.business_name || '',
    contact_name:
      dbLead?.contactName ||
      dbLead?.contact_name ||
      raw?.contact_name ||
      dbLead?.businessName ||
      raw?.business_name ||
      '',
    phone: dbLead?.phone || raw?.phone || '',
    phone_e164:
      dbLead?.phoneE164 || dbLead?.phone_e164 || raw?.phone_e164 || dbLead?.phone || raw?.phone || '',
    email: dbLead?.email || raw?.email || 'Not provided',
    website: dbLead?.website || raw?.website || 'Not provided',
    yelp_url: yelpCheck.valid ? yelpCheck.normalized : undefined,
    address: dbLead?.address || raw?.address || '',
    city: dbLead?.city || raw?.city || null,
    county: dbLead?.county || raw?.county || null,
    state: dbLead?.stateRegion || dbLead?.state || raw?.state || null,
    country: dbLead?.country || raw?.country || 'USA',
    postal_code: dbLead?.postalCode || dbLead?.postal_code || raw?.postal_code || null,
    niche: dbLead?.niche || raw?.niche || 'General Contractor',
    gmb_status: (() => {
      const v = String(dbLead?.gmbStatus || dbLead?.gmb_status || raw?.gmb_status || '');
      const lower = v.toLowerCase();
      if (lower.includes('gmb found')) return 'Established';
      if (v) return v as Lead['gmb_status'];
      const st = String(raw?.Status || raw?.status || '').toLowerCase();
      if (st.includes('no gmb')) return 'No GMB';
      if (st.includes('gmb found') || raw?.gmbName || raw?.gmbMapsUrl) {
        const rc = Number(raw?.gmbReviews ?? 0);
        return rc > 20 ? 'Established' : rc > 0 ? 'Thin GMB' : 'Needs Optimization';
      }
      return 'No GMB';
    })(),
    gmb_rating: dbLead?.googleRating
      ? Number(dbLead.googleRating)
      : dbLead?.gmb_rating || raw?.gmb_rating || null,
    gmb_review_count:
      dbLead?.reviewCount || dbLead?.gmb_review_count || raw?.gmb_review_count || null,
    google_maps_url: dbLead?.googleMapsUrl || dbLead?.google_maps_url || raw?.google_maps_url || '',
    google_place_id: dbLead?.googlePlaceId || dbLead?.google_place_id || raw?.google_place_id || undefined,
    website_status: dbLead?.websiteStatus || dbLead?.website_status || raw?.website_status || null,
    google_ads_status: dbLead?.googleAdsDetected ? 'Active' : raw?.google_ads_status || 'No Ads',
    meta_pixel_status: dbLead?.metaPixelDetected ? 'Installed' : raw?.meta_pixel_status || 'No Pixel',
    seo_status: (dbLead?.seo_status as any) || raw?.seo_status || 'Needs Technical SEO',
    lead_score: resolvedScore,
    score_breakdown: {
      business_fit: 12,
      gmb_opportunity: 12,
      website_opportunity: 12,
      seo_opportunity: 8,
      google_ads_opportunity: 8,
      meta_ads_opportunity: 8,
      reputation: 8,
      contactability: 8,
      revenue_potential: 4,
      total: resolvedScore,
      ...(raw?.score_breakdown || {}),
      ...(dbLead?.score_breakdown || {}),
    },
    gaps: raw?.gaps || dbLead?.gaps || ['Missing Local Schema', 'Needs Technical SEO'],
    owner: dbLead?.assignedTo || dbLead?.owner || raw?.owner || 'Sophia (AI Sales Rep)',
    original_data: raw,
    pipeline_stage: (dbLead?.leadStatus ||
      dbLead?.pipeline_stage ||
      raw?.pipeline_stage ||
      'New Lead') as PipelineStage,
    estimated_retainer:
      dbLead?.estimatedRetainer || dbLead?.estimated_retainer || raw?.estimated_retainer || 2500,
    is_hot_target:
      dbLead?.isHotTarget !== undefined
        ? dbLead.isHotTarget
        : raw?.is_hot_target !== undefined
        ? raw.is_hot_target
        : (dbLead?.leadScore || raw?.lead_score || 0) >= 80,
    opportunity_angle:
      dbLead?.opportunityAngle ||
      dbLead?.opportunity_angle ||
      raw?.opportunity_angle ||
      'Local Search & Conversion Optimization',
    recommended_service:
      dbLead?.recommendedService ||
      dbLead?.recommended_service ||
      raw?.recommended_service ||
      'SEO & GMB Optimization',
    notes: (dbLead?.notes && dbLead.notes.length > 0 ? dbLead.notes : raw?.notes || []).map(
      (n: any) => ({
        id: String(n.id || `n-${Date.now()}`),
        timestamp: n.createdAt
          ? new Date(n.createdAt).toISOString()
          : n.timestamp || new Date().toISOString(),
        author: n.authorName || n.author || 'Sophia',
        content: n.content,
        activity_type: n.noteType || n.activity_type || 'Note',
        is_ai_generated: n.authorName?.includes('Sophia') || n.is_ai_generated || false,
      })
    ),
    stage_history: (dbLead?.statusHistory && dbLead.statusHistory.length > 0
      ? dbLead.statusHistory
      : raw?.stage_history || []
    ).map((h: any) => ({
      id: String(h.id || `sh-${Date.now()}`),
      previous_stage: h.previousStatus || h.previous_stage || 'Initial Import',
      new_stage: h.newStatus || h.new_stage || 'New Lead',
      timestamp: h.createdAt
        ? new Date(h.createdAt).toISOString()
        : h.timestamp || new Date().toISOString(),
      changed_by: h.changedBy || h.changed_by || 'Sophia',
      reason: h.reason || 'Pipeline progression',
    })),
    first_connection_attempt: dbLead?.firstConnectionAttempt
      ? new Date(dbLead.firstConnectionAttempt).toISOString()
      : dbLead?.first_connection_attempt || raw?.first_connection_attempt || undefined,
    first_connection_label:
      raw?.first_connection_label ||
      dbLead?.firstConnectionLabel ||
      dbLead?.first_connection_label ||
      undefined,
    last_contact_method:
      raw?.last_contact_method ||
      dbLead?.lastContactMethod ||
      dbLead?.last_contact_method ||
      undefined,
    last_contacted_at:
      raw?.last_contacted_at ||
      (dbLead?.lastContactedAt ? new Date(dbLead.lastContactedAt).toISOString() : undefined) ||
      undefined,
    last_activity_at:
      raw?.last_activity_at ||
      (dbLead?.lastActivityAt ? new Date(dbLead.lastActivityAt).toISOString() : undefined) ||
      undefined,
    created_at: dbLead?.createdAt
      ? new Date(dbLead.createdAt).toISOString()
      : raw?.created_at || new Date().toISOString(),
    updated_at: dbLead?.updatedAt
      ? new Date(dbLead.updatedAt).toISOString()
      : raw?.updated_at || new Date().toISOString(),
  };
}
