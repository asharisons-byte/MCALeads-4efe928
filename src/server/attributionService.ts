/**
 * Attribution + cost-per-meeting (Sprint 6 batch A, MCA-051).
 *
 * Everything is derived from real stored events — no invented funnel
 * numbers:
 * - Cohort = leads created in the period (leads.created_at), org-scoped.
 * - Contacted = cohort lead past 'New Lead' stage or with a recorded
 *   first connection attempt.
 * - Replied = cohort lead with an inbound unified-inbox item in the
 *   period (inbox_items direction='inbound').
 * - Meeting = 'appointment_booked' call disposition
 *   (call_disposition_records) in the period.
 * - Won = cohort lead in 'Won'/'Retainer' stage.
 * Cost comes from the MCA-044 ledger (metered usage × configured
 * rates). Cost-per-meeting and campaign ROI are NULL with the reason
 * stated whenever cost is incomplete/unknown or the denominator is
 * zero — never estimated. Campaign cost is only attributed when
 * metering metadata carries the campaign id; otherwise unknown.
 *
 * Scheduled reports: definitions are stored config; snapshots are
 * generated on demand and labelled deliveryStatus='not_sent'. Email
 * delivery is NOT wired here — it may only go through the existing
 * gated email path (MCA-046) in a later batch.
 */
import {
  getAttributionReportDefinition,
  insertAttributionReportDefinition,
  insertAttributionReportSnapshot,
  listAttributionReportDefinitions,
  listAttributionReportSnapshots,
  updateAttributionReportDefinition,
  CostAttributionStoreUnavailableError,
  type AttributionReportDefinition,
} from '../db/costAttributionRepository.js';
import {
  listCallDispositionRecords,
  listInboxItems,
  listSequences,
  listSequenceEnrolments,
} from '../db/callingRepository.js';
import { listCampaignRecipients, listCampaigns } from '../db/leadManagementRepository.js';
import { getDbLeads } from '../db/repository.js';
import { syncAndSummariseLedger } from './aiCostService.js';
import {
  auditCalling,
  callingBad,
  callingNotFound,
  type CallingActor,
  type CallingCtx,
} from './callingCore.js';
import { usagePeriodFor } from './usageMetering.js';

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const WON_STAGES = new Set(['Won', 'Retainer', 'Won Retainer']);

interface LeadRow {
  id: number;
  organizationId: number;
  leadSource: string | null;
  leadStatus: string | null;
  createdAt: Date | null;
  firstConnectionAttempt: Date | null;
  estimatedValue: number | null;
  estimatedRetainer: number | null;
}

function toLeadRow(row: any): LeadRow {
  return {
    id: Number(row.id),
    organizationId: Number(row.organizationId ?? 1),
    leadSource: row.leadSource ?? null,
    leadStatus: row.leadStatus ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt) : null,
    firstConnectionAttempt: row.firstConnectionAttempt
      ? new Date(row.firstConnectionAttempt) : null,
    estimatedValue: row.estimatedValue != null ? Number(row.estimatedValue) : null,
    estimatedRetainer: row.estimatedRetainer != null ? Number(row.estimatedRetainer) : null,
  };
}

export interface FunnelCounts {
  leads: number;
  contacted: number;
  replied: number;
  meetings: number;
  won: number;
}

function funnelFor(
  cohort: LeadRow[],
  repliedLeadIds: Set<number>,
  meetingLeadIds: Set<number>
): FunnelCounts {
  return {
    leads: cohort.length,
    contacted: cohort.filter(
      (l) => (l.leadStatus && l.leadStatus !== 'New Lead') || l.firstConnectionAttempt
    ).length,
    replied: cohort.filter((l) => repliedLeadIds.has(l.id)).length,
    meetings: cohort.filter((l) => meetingLeadIds.has(l.id)).length,
    won: cohort.filter((l) => l.leadStatus && WON_STAGES.has(l.leadStatus)).length,
  };
}

export async function attributionView(
  organizationId: number,
  opts: { periodKey?: string; now?: Date; env?: NodeJS.ProcessEnv } = {}
) {
  const periodKey = opts.periodKey || usagePeriodFor(opts.now ?? new Date()).key;
  if (!/^\d{4}-\d{2}$/.test(periodKey)) throw callingBad('period must be YYYY-MM');
  const inPeriod = (d: Date | null) => d != null && usagePeriodFor(d).key === periodKey;

  // --- Source events (each degrades honestly, never fabricated) ---
  let leadsAvailable = true;
  let allLeads: LeadRow[] = [];
  try {
    const rows = await getDbLeads({ organizationId, limit: 25000, offset: 0 });
    allLeads = rows.map(toLeadRow).filter((l) => l.organizationId === organizationId);
  } catch (err: any) {
    console.warn('[attribution] leads unavailable:', err?.message || err);
    leadsAvailable = false;
  }
  const cohort = allLeads.filter((l) => inPeriod(l.createdAt));
  const cohortIds = new Set(cohort.map((l) => l.id));

  let inboxAvailable = true;
  const repliedLeadIds = new Set<number>();
  let inboundReplyEvents = 0;
  try {
    const items = await listInboxItems(organizationId);
    for (const item of items) {
      if (item.direction === 'inbound' && item.leadId != null &&
          inPeriod(item.occurredAt ?? item.createdAt)) {
        repliedLeadIds.add(item.leadId);
        inboundReplyEvents += 1;
      }
    }
  } catch (err: any) {
    console.warn('[attribution] inbox unavailable:', err?.message || err);
    inboxAvailable = false;
  }

  let dispositionsAvailable = true;
  const meetingLeadIds = new Set<number>();
  let meetingEvents = 0;
  try {
    const records = await listCallDispositionRecords(organizationId);
    for (const record of records) {
      if (record.disposition === 'appointment_booked' && inPeriod(record.createdAt)) {
        meetingEvents += 1;
        if (record.leadId != null) meetingLeadIds.add(record.leadId);
      }
    }
  } catch (err: any) {
    console.warn('[attribution] dispositions unavailable:', err?.message || err);
    dispositionsAvailable = false;
  }
  // Meetings in period (all leads, not just cohort) — the
  // cost-per-meeting denominator, matching period cost.
  const meetingsInPeriod = meetingEvents;

  const funnel = funnelFor(cohort, repliedLeadIds, meetingLeadIds);

  // --- By source ---
  const bySourceMap = new Map<string, LeadRow[]>();
  for (const lead of cohort) {
    const source = lead.leadSource?.trim() || 'unknown';
    bySourceMap.set(source, [...(bySourceMap.get(source) ?? []), lead]);
  }
  const bySource = [...bySourceMap.entries()]
    .map(([source, leads]) => ({ source, ...funnelFor(leads, repliedLeadIds, meetingLeadIds) }))
    .sort((a, b) => b.leads - a.leads);

  // --- Cost + cost-per-meeting ---
  const ledger = await syncAndSummariseLedger(organizationId, {
    periodKey, env: opts.env,
  });
  const costKnown = ledger.costComplete && ledger.totalCostUsd != null;
  const costPerMeetingUsd = costKnown && meetingsInPeriod > 0
    ? round4(ledger.totalCostUsd! / meetingsInPeriod)
    : null;
  const costPerMeetingNote = !ledger.usageAvailable
    ? 'Usage metering unavailable; cost-per-meeting unknown.'
    : ledger.totalCostUsd == null
      ? 'Cost unknown: no unit rates configured (COST_PER_*_USD); cost-per-meeting is not estimated.'
      : !ledger.costComplete
        ? `Cost incomplete: unrated usage (${ledger.unratedMetrics.join(', ')}); cost-per-meeting withheld until every used metric is rated.`
        : meetingsInPeriod === 0
          ? 'No meetings (appointment_booked dispositions) recorded in this period; cost-per-meeting undefined.'
          : 'Ledger cost for the period divided by meetings booked in the period.';

  // --- By campaign (recipients are the attribution join) ---
  let campaignsAvailable = true;
  const byCampaign: any[] = [];
  try {
    const campaigns = await listCampaigns(organizationId);
    const leadById = new Map(allLeads.map((l) => [l.id, l]));
    for (const campaign of campaigns) {
      const recipients = await listCampaignRecipients(organizationId, campaign.id!)
        .catch(() => []);
      const recipientLeadIds = [...new Set(recipients.map((r) => r.leadId))];
      const sent = recipients.filter((r) => r.status === 'sent').length;
      const replied = recipientLeadIds.filter((id) => repliedLeadIds.has(id)).length;
      const meetings = recipientLeadIds.filter((id) => meetingLeadIds.has(id)).length;
      const wonLeads = recipientLeadIds
        .map((id) => leadById.get(id))
        .filter((l): l is LeadRow => Boolean(l && l.leadStatus && WON_STAGES.has(l.leadStatus)));
      // Estimated value of won leads — an estimate, labelled as such,
      // never presented as revenue.
      const wonEstimatedValueUsd = wonLeads.length
        ? wonLeads.reduce((s, l) => s + (l.estimatedValue ?? l.estimatedRetainer ?? 0), 0)
        : null;
      // Campaign cost only when metering metadata names the campaign.
      const campaignEntries = ledger.entries.filter(
        (e) => e.metadata?.campaignId != null &&
          String(e.metadata.campaignId) === String(campaign.id)
      );
      const campaignCostKnown = campaignEntries.length > 0 &&
        campaignEntries.every((e) => e.costUsd != null || e.quantity === 0);
      const campaignCostUsd = campaignCostKnown
        ? round4(campaignEntries.reduce((s, e) => s + (e.costUsd ?? 0), 0))
        : null;
      const roi = campaignCostUsd != null && campaignCostUsd > 0 && wonEstimatedValueUsd != null
        ? round4((wonEstimatedValueUsd - campaignCostUsd) / campaignCostUsd)
        : null;
      byCampaign.push({
        campaignId: campaign.id,
        name: campaign.name,
        channel: campaign.channel,
        status: campaign.status,
        recipients: recipients.length,
        sent,
        replied,
        meetings,
        won: wonLeads.length,
        wonEstimatedValueUsd,
        costUsd: campaignCostUsd,
        roi,
        roiNote: roi != null
          ? 'ROI uses the estimated value of won leads (not booked revenue) minus metered campaign cost, divided by cost.'
          : campaignCostUsd == null
            ? 'Campaign cost unknown: metering does not attribute usage to this campaign (no campaign id in usage metadata), so ROI is not estimated.'
            : wonEstimatedValueUsd == null
              ? 'No won leads attributed to this campaign yet; ROI undefined.'
              : 'Campaign cost is zero; ROI undefined.',
      });
    }
  } catch (err: any) {
    console.warn('[attribution] campaigns unavailable:', err?.message || err);
    campaignsAvailable = false;
  }

  // --- By sequence (enrolments are the attribution join) ---
  let sequencesAvailable = true;
  const bySequence: any[] = [];
  try {
    const sequences = await listSequences(organizationId);
    const enrolments = await listSequenceEnrolments(organizationId);
    for (const sequence of sequences) {
      const rows = enrolments.filter((e) => e.sequenceId === sequence.id);
      const leadIds = [...new Set(rows.map((e) => e.leadId))];
      bySequence.push({
        sequenceId: sequence.id,
        name: sequence.name,
        status: sequence.status,
        enrolments: rows.length,
        replied: leadIds.filter((id) => repliedLeadIds.has(id)).length,
        meetings: leadIds.filter((id) => meetingLeadIds.has(id)).length,
      });
    }
  } catch (err: any) {
    console.warn('[attribution] sequences unavailable:', err?.message || err);
    sequencesAvailable = false;
  }

  return {
    periodKey,
    storeAvailable: ledger.storeAvailable,
    sources: {
      leadsAvailable, inboxAvailable, dispositionsAvailable,
      campaignsAvailable, sequencesAvailable,
      usageAvailable: ledger.usageAvailable,
    },
    definitions: {
      cohort: 'Leads created in the period (leads.created_at), organisation-scoped.',
      contacted: 'Cohort lead past New Lead stage or with a recorded first connection attempt.',
      replied: 'Cohort lead with an inbound unified-inbox item in the period.',
      meeting: 'appointment_booked call disposition in the period.',
      won: 'Cohort lead in Won/Retainer stage.',
      costPerMeeting: 'Period ledger cost (metered usage × configured rates) / meetings booked in the period.',
    },
    funnel,
    cohortLeadCount: cohortIds.size,
    events: { inboundReplyEvents, meetingEvents },
    bySource,
    byCampaign,
    bySequence,
    cost: {
      totalCostUsd: ledger.totalCostUsd,
      costComplete: ledger.costComplete,
      unratedMetrics: ledger.unratedMetrics,
      entryCount: ledger.entryCount,
      note: ledger.note,
    },
    meetingsInPeriod,
    costPerMeetingUsd,
    costPerMeetingNote,
  };
}

// ---------------------------------------------------------------------------
// Scheduled report definitions + on-demand snapshots
// ---------------------------------------------------------------------------

export function publicReportDefinition(d: AttributionReportDefinition) {
  return {
    id: d.id, name: d.name, periodType: d.periodType,
    scheduleCron: d.scheduleCron, recipients: d.recipients ?? [],
    isActive: d.isActive, createdByUserId: d.createdByUserId,
    archivedAt: d.archivedAt?.toISOString() ?? null,
    createdAt: d.createdAt?.toISOString() ?? null,
    updatedAt: d.updatedAt?.toISOString() ?? null,
    deliveryNote: 'Snapshots are generated on demand and labelled not_sent. Scheduled email delivery is not wired in batch A; sending may only use the existing gated email path.',
  };
}

export async function reportDefinitionsView(organizationId: number) {
  let definitions: AttributionReportDefinition[] = [];
  let snapshots: Awaited<ReturnType<typeof listAttributionReportSnapshots>> = [];
  let storeAvailable = true;
  try {
    definitions = await listAttributionReportDefinitions(organizationId);
    snapshots = await listAttributionReportSnapshots(organizationId);
  } catch (err: any) {
    if (err instanceof CostAttributionStoreUnavailableError) storeAvailable = false;
    else throw err;
  }
  return {
    storeAvailable,
    definitions: definitions.filter((d) => !d.archivedAt).map(publicReportDefinition),
    snapshots: [...snapshots]
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
      .slice(0, 50)
      .map((s) => ({
        id: s.id, definitionId: s.definitionId, periodKey: s.periodKey,
        deliveryStatus: s.deliveryStatus, deliveryNote: s.deliveryNote,
        generatedByUserId: s.generatedByUserId,
        createdAt: s.createdAt?.toISOString() ?? null,
        summary: {
          funnel: (s.payload as any)?.funnel ?? null,
          costPerMeetingUsd: (s.payload as any)?.costPerMeetingUsd ?? null,
          meetingsInPeriod: (s.payload as any)?.meetingsInPeriod ?? null,
        },
      })),
  };
}

function validateCron(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const cron = String(value).trim().slice(0, 120);
  const parts = cron.split(/\s+/);
  if (parts.length !== 5 || parts.some((p) => !/^[\d*\/,-]+$/.test(p))) {
    throw callingBad('scheduleCron must be a 5-field cron expression', 'REPORT_CRON_INVALID');
  }
  return cron;
}

function validateRecipients(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw callingBad('recipients must be an array of at most 20 email addresses');
  }
  return value.map((raw: any) => {
    const email = String(raw || '').trim().slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw callingBad(`Invalid recipient email: ${email}`);
    }
    return email;
  });
}

export async function createReportDefinition(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any
) {
  const name = String(input?.name || '').trim().slice(0, 120);
  if (!name) throw callingBad('name is required');
  const created = await insertAttributionReportDefinition({
    id: null, organizationId, name, periodType: 'monthly',
    scheduleCron: validateCron(input?.scheduleCron),
    recipients: validateRecipients(input?.recipients),
    isActive: input?.isActive === undefined ? true : Boolean(input.isActive),
    createdByUserId: actor.userId, archivedAt: null,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'attribution.report_definition.create',
    'attribution_report_definition', String(created!.id), 'success', null,
    { name, scheduleCron: created!.scheduleCron, recipientCount: created!.recipients.length });
  return reportDefinitionsView(organizationId);
}

export async function archiveReportDefinition(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, id: number
) {
  const existing = await getAttributionReportDefinition(organizationId, id);
  if (!existing || existing.archivedAt) throw callingNotFound('Report definition');
  await updateAttributionReportDefinition(organizationId, id, {
    archivedAt: new Date(), isActive: false,
  });
  await auditCalling(organizationId, actor, ctx, 'attribution.report_definition.archive',
    'attribution_report_definition', String(id), 'success');
  return reportDefinitionsView(organizationId);
}

/** Generate + store a snapshot now. Never sends email (not_sent). */
export async function generateReportSnapshot(
  organizationId: number, actor: CallingActor, ctx: CallingCtx, input: any,
  opts: { env?: NodeJS.ProcessEnv } = {}
) {
  const definitionId = input?.definitionId != null ? Number(input.definitionId) : null;
  if (definitionId != null) {
    const definition = await getAttributionReportDefinition(organizationId, definitionId);
    if (!definition || definition.archivedAt) throw callingNotFound('Report definition');
  }
  const periodKey = input?.period ? String(input.period) : undefined;
  const payload = await attributionView(organizationId, { periodKey, env: opts.env });
  const snapshot = await insertAttributionReportSnapshot({
    id: null, organizationId, definitionId,
    periodKey: payload.periodKey,
    payload: payload as unknown as Record<string, unknown>,
    deliveryStatus: 'not_sent',
    deliveryNote: 'Generated on demand. No email was sent; scheduled delivery may only use the existing gated email path.',
    generatedByUserId: actor.userId,
    createdAt: null, updatedAt: null,
  });
  await auditCalling(organizationId, actor, ctx, 'attribution.report_snapshot.generate',
    'attribution_report_snapshot', String(snapshot!.id), 'success', null,
    { definitionId, periodKey: payload.periodKey, deliveryStatus: 'not_sent' });
  return {
    snapshot: {
      id: snapshot!.id, definitionId, periodKey: payload.periodKey,
      deliveryStatus: 'not_sent', deliveryNote: snapshot!.deliveryNote,
      createdAt: snapshot!.createdAt?.toISOString() ?? null,
    },
    report: payload,
  };
}
