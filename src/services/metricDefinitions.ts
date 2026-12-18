import type { Client, Lead, PipelineStage } from '../types';

/**
 * Single metric definition layer (Sprint 1, MCA-023).
 *
 * Every dashboard that shows Won MRR / Pipeline MRR / potential value must
 * compute it here so the same metric can never disagree between screens.
 *
 * Definitions (org-scoped input: callers pass only the authenticated
 * organisation's leads/clients; an optional organizationId further filters
 * records that carry one):
 * - Won MRR (confirmed): sum of actual_mrr on leads in Won/Retainer stage.
 *   Estimated retainer is NEVER counted as confirmed revenue. Won leads
 *   without an actual_mrr are counted in wonDealsMissingActualMrr so the
 *   gap is visible instead of silently estimated.
 * - Client MRR: sum of actual_mrr on non-churned client records. This is a
 *   separate, explicitly labelled metric — client records are local until
 *   the server-side client module ships, so it must not be presented as
 *   the same number as Won MRR.
 * - Pipeline MRR (estimated): sum of estimated_retainer on active pipeline
 *   stages (Contacted, Audit Sent, Proposal Sent). No invented defaults:
 *   a lead with no estimate contributes 0.
 * - Potential value: New Lead + active pipeline estimated retainer.
 * - Empty input yields zeros (honest empty state), never seeded numbers.
 */

export const ACTIVE_PIPELINE_STAGES: PipelineStage[] = [
  'Contacted',
  'Audit Sent',
  'Proposal Sent',
];

export const WON_STAGES: PipelineStage[] = ['Won', 'Retainer'];

export interface RevenueMetrics {
  /** Confirmed recurring revenue from Won/Retainer leads (actual_mrr only). */
  wonMrr: number;
  /** Estimated retainer across active pipeline stages. */
  pipelineMrr: number;
  /** New Lead + active pipeline estimated retainer. */
  potentialValue: number;
  /** Non-churned client-record MRR (separate source, label separately). */
  clientMrr: number;
  totalLeads: number;
  activeOpportunities: number;
  wonDeals: number;
  /** Won/Retainer leads with no actual_mrr recorded (excluded from wonMrr). */
  wonDealsMissingActualMrr: number;
  activeClients: number;
  atRiskClients: number;
  atRiskMrr: number;
  conversionRate: number;
  avgWonRetainer: number;
}

function orgOf(record: unknown): number | null {
  const r = record as Record<string, unknown> | null;
  if (!r) return null;
  const raw = r.organization_id ?? r.organizationId;
  const n = raw == null ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function inOrg(record: unknown, organizationId?: number): boolean {
  if (organizationId == null) return true;
  const org = orgOf(record);
  // Records without an org stamp come from the org-scoped API/local store
  // the caller already filtered; only exclude a *different* explicit org.
  return org == null || org === organizationId;
}

function money(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function computeRevenueMetrics(
  leads: Lead[] = [],
  clients: Client[] = [],
  organizationId?: number,
): RevenueMetrics {
  const scopedLeads = (leads || []).filter((l) => inOrg(l, organizationId));
  const scopedClients = (clients || []).filter((c) => inOrg(c, organizationId));

  let wonMrr = 0;
  let pipelineMrr = 0;
  let potentialValue = 0;
  let activeOpportunities = 0;
  let wonDeals = 0;
  let wonDealsMissingActualMrr = 0;

  for (const lead of scopedLeads) {
    if (WON_STAGES.includes(lead.pipeline_stage)) {
      wonDeals += 1;
      const actual = money(lead.actual_mrr);
      if (actual > 0) {
        wonMrr += actual;
      } else {
        wonDealsMissingActualMrr += 1;
      }
    } else if (ACTIVE_PIPELINE_STAGES.includes(lead.pipeline_stage)) {
      activeOpportunities += 1;
      pipelineMrr += money(lead.estimated_retainer);
      potentialValue += money(lead.estimated_retainer);
    } else if (lead.pipeline_stage === 'New Lead') {
      potentialValue += money(lead.estimated_retainer);
    }
  }

  const liveClients = scopedClients.filter((c) => c.status !== 'Churned');
  const atRisk = scopedClients.filter((c) => c.status === 'At Risk');
  const totalLeads = scopedLeads.length;

  return {
    wonMrr,
    pipelineMrr,
    potentialValue,
    clientMrr: liveClients.reduce((sum, c) => sum + money(c.actual_mrr), 0),
    totalLeads,
    activeOpportunities,
    wonDeals,
    wonDealsMissingActualMrr,
    activeClients: liveClients.length,
    atRiskClients: atRisk.length,
    atRiskMrr: atRisk.reduce((sum, c) => sum + money(c.actual_mrr), 0),
    conversionRate: totalLeads > 0 ? (wonDeals / totalLeads) * 100 : 0,
    avgWonRetainer: wonDeals > 0 ? Math.round(wonMrr / wonDeals) : 0,
  };
}

/**
 * Opt-out count from every real source, deduplicated. The registry alone
 * undercounts (server-side STOPs land on leads/messages first), which is
 * how the registry showed 0 while the analyzer showed 12.
 */
export function countOptOuts(input: {
  registryPhones?: Array<string | null | undefined>;
  leads?: Array<Pick<Lead, 'phone' | 'phone_e164' | 'sms_opt_out'>>;
  messagePhones?: Array<string | null | undefined>;
}): number {
  const keys = new Set<string>();
  const add = (phone: string | null | undefined) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length >= 7) keys.add(digits.slice(-10));
  };
  (input.registryPhones || []).forEach(add);
  (input.messagePhones || []).forEach(add);
  (input.leads || [])
    .filter((l) => l.sms_opt_out)
    .forEach((l) => add(l.phone_e164 || l.phone));
  return keys.size;
}
