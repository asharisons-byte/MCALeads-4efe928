/**
 * Lead-management repositories (Sprint 4 batch A: MCA-031 custom fields /
 * tags / segments / saved views, MCA-032 pipelines / stages / lead
 * pipeline assignments / assignment rules; batch B: MCA-033 async import
 * runs / contact verifications / enrichments, MCA-034 merge records;
 * batch C: MCA-035 call-recording metadata only — Telnyx stores the
 * audio, MCA-039 per-tenant number assignments + campaigns, MCA-046
 * email consent/suppression/send attempts).
 *
 * Every query is organisation-scoped (organization_id in every WHERE /
 * INSERT); migration 0012 adds FORCE RLS as the backstop. In-memory
 * mirrors keep tests/dev (no DB) on identical semantics, matching the
 * Sprint 2/3 repository pattern. Pre-migration (0012 not applied) DB
 * access fails with a coded 503 — never fabricated state; the service
 * layer decides which reads degrade to empty/virtual-default.
 *
 * Implementation: one small generic CRUD core over a hardcoded table
 * whitelist (identifiers never come from user input; values are always
 * bound parameters), so all ten tenant tables share org-scoping,
 * conflict and error handling instead of ten hand-copied variants.
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';

export class LeadManagementStoreUnavailableError extends Error {
  code = 'LEAD_MANAGEMENT_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'Lead-management storage is not available yet (database migration 0012 not applied)'
  ) {
    super(message);
  }
}

export type CustomFieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'select'
  | 'multi_select';

export interface CustomFieldDefinition {
  id: number | null;
  organizationId: number;
  key: string;
  label: string;
  fieldType: CustomFieldType;
  options: string[];
  isRequired: boolean;
  helpText: string | null;
  sortOrder: number;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadCustomFieldValue {
  id: number | null;
  organizationId: number;
  leadId: number;
  fieldDefinitionId: number;
  value: unknown;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadTag {
  id: number | null;
  organizationId: number;
  name: string;
  slug: string;
  color: string | null;
  description: string | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadTagAssignment {
  id: number | null;
  organizationId: number;
  leadId: number;
  tagId: number;
  assignedByUserId: number | null;
  createdAt: Date | null;
}

export interface SegmentRule {
  field: string;
  operator: string;
  value?: unknown;
}

export interface LeadSegment {
  id: number | null;
  organizationId: number;
  name: string;
  description: string | null;
  matchType: 'all' | 'any';
  rules: SegmentRule[];
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadSavedView {
  id: number | null;
  organizationId: number;
  ownerUserId: number | null;
  name: string;
  visibility: 'private' | 'org';
  segmentId: number | null;
  filters: Record<string, unknown>;
  columns: string[];
  sort: Record<string, unknown>;
  isDefault: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface Pipeline {
  id: number | null;
  organizationId: number;
  name: string;
  slug: string;
  description: string | null;
  isDefault: boolean;
  sortOrder: number;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface PipelineStage {
  id: number | null;
  organizationId: number;
  pipelineId: number;
  name: string;
  stageKey: string;
  sortOrder: number;
  color: string | null;
  probability: number | null;
  isWon: boolean;
  isLost: boolean;
  isTerminal: boolean;
  slaHours: number | null;
  legacyStageName: string | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadPipelineAssignment {
  id: number | null;
  organizationId: number;
  leadId: number;
  pipelineId: number;
  stageId: number;
  enteredStageAt: Date;
  slaDueAt: Date | null;
  slaBreachedAt: Date | null;
  escalatedAt: Date | null;
  escalationLevel: number;
  assignedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AssignmentMatchCriteria {
  states?: string[];
  cities?: string[];
  postalPrefixes?: string[];
  industries?: string[];
  niches?: string[];
  sources?: string[];
}

export interface AssignmentRule {
  id: number | null;
  organizationId: number;
  name: string;
  ruleType: 'round_robin' | 'territory';
  priority: number;
  isActive: boolean;
  matchCriteria: AssignmentMatchCriteria;
  assigneeUserIds: number[];
  lastAssignedUserId: number | null;
  lastAssignedAt: Date | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}


// ---------------------------------------------------------------------------
// Sprint 4 batch B (MCA-033 / MCA-034)
// ---------------------------------------------------------------------------

export type LeadImportRunStatus =
  | 'queued' | 'running' | 'completed' | 'completed_with_errors'
  | 'failed' | 'cancelled' | 'blocked';

export interface LeadImportRun {
  id: number | null;
  organizationId: number;
  status: LeadImportRunStatus;
  fileName: string;
  totalRows: number;
  processedRows: number;
  insertedCount: number;
  skippedCount: number;
  mergedCount: number;
  duplicateCount: number;
  possibleDuplicateCount: number;
  failedCount: number;
  /** Resume cursor: rows before this index are already accounted for. */
  nextRowIndex: number;
  /** Staged source rows; cleared to [] when the run reaches a terminal state. */
  rows: any[];
  /** Per-row outcomes (inserted/merged/skipped/possible/error) with reasons. */
  rowResults: any[];
  options: Record<string, unknown>;
  jobId: number | null;
  idempotencyKey: string;
  error: string | null;
  createdByUserId: number | null;
  actorEmail: string | null;
  actorRole: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type ContactVerificationStatus =
  | 'missing' | 'format_invalid' | 'format_valid_unverified'
  | 'provider_verified' | 'provider_invalid' | 'provider_unknown';

export interface LeadContactVerification {
  id: number | null;
  organizationId: number;
  leadId: number;
  channel: 'phone' | 'email';
  value: string | null;
  normalizedValue: string | null;
  status: ContactVerificationStatus;
  method: 'local_format' | 'provider';
  provider: string | null;
  flags: Array<{ code: string; label: string }>;
  details: Record<string, unknown>;
  checkedAt: Date | null;
  checkedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadEnrichment {
  id: number | null;
  organizationId: number;
  leadId: number;
  provider: string;
  status: 'unavailable' | 'enriched' | 'no_data' | 'failed';
  /** Only fields actually returned by the provider; {} without one. */
  fields: Record<string, unknown>;
  /** Locally derived facts from data already on the lead (not enrichment). */
  derived: Record<string, unknown>;
  error: string | null;
  checkedAt: Date | null;
  checkedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Sprint 4 batch C (MCA-035 recordings metadata / MCA-039 numbers+campaigns /
// MCA-046 email). USER OVERRIDE (MCA-035): Telnyx already records and stores
// the audio — call_recordings holds METADATA / REFERENCES ONLY. There is
// deliberately no audio, blob, base64 or download-URL column; playback
// fetches from Telnyx on demand and proxy-streams without persisting media.
// ---------------------------------------------------------------------------

export type CallRecordingStatus =
  | 'saved' | 'completed' | 'failed' | 'unavailable' | 'unknown';

export interface CallRecording {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  /** Local calls.id when the webhook matched a call row; reference only. */
  callId: number | null;
  provider: string;
  /** Telnyx recording id when known (webhook or on-demand lookup). */
  telnyxRecordingId: string | null;
  callControlId: string | null;
  callSessionId: string | null;
  callLegId: string | null;
  direction: string | null;
  fromNumber: string | null;
  toNumber: string | null;
  status: CallRecordingStatus;
  durationSeconds: number | null;
  channels: string | null;
  /** Sprint 2 recording-disclosure gate evidence: included|not_included|unknown. */
  disclosureStatus: 'included' | 'not_included' | 'unknown';
  recordingStartedAt: Date | null;
  recordingEndedAt: Date | null;
  /** Transcript text is stored ONLY when a user explicitly requests storage. */
  transcriptStatus: 'none' | 'stored' | 'failed';
  transcriptText: string | null;
  transcriptProvider: string | null;
  transcriptRequestedByUserId: number | null;
  transcriptStoredAt: Date | null;
  lastPlaybackAt: Date | null;
  lastPlaybackByUserId: number | null;
  sourceEventId: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface OrgSenderAssignment {
  id: number | null;
  organizationId: number;
  senderIdentityId: number;
  channel: 'sms' | 'voice';
  purpose: string;
  isDefault: boolean;
  assignedByUserId: number | null;
  notes: string | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type CampaignChannel = 'sms' | 'email';
export type CampaignStatus =
  | 'draft' | 'scheduled' | 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';

export interface Campaign {
  id: number | null;
  organizationId: number;
  name: string;
  channel: CampaignChannel;
  status: CampaignStatus;
  segmentId: number | null;
  audienceType: 'segment' | 'lead_ids';
  leadIds: number[];
  senderIdentityId: number | null;
  fromNumber: string | null;
  fromEmail: string | null;
  fromName: string | null;
  domainIdentityId: number | null;
  subject: string | null;
  messageTemplate: string;
  /** Marketing campaigns pass consent/suppression gates per recipient. */
  kind: 'marketing' | 'transactional';
  scheduledAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  audienceCount: number;
  eligibleCount: number;
  blockedCount: number;
  blockedReasons: Record<string, number>;
  idempotencyKey: string | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type CampaignRecipientStatus =
  | 'pending' | 'queued' | 'blocked' | 'sent' | 'failed' | 'unknown' | 'cancelled';

export interface CampaignRecipient {
  id: number | null;
  organizationId: number;
  campaignId: number;
  leadId: number;
  channel: CampaignChannel;
  destination: string;
  status: CampaignRecipientStatus;
  blockCode: string | null;
  blockReason: string | null;
  jobId: number | null;
  providerRef: string | null;
  outcomeAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface EmailConsent {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  email: string;
  normalizedEmail: string;
  status: 'granted' | 'revoked';
  source: string;
  method: string | null;
  scope: string | null;
  proof: string | null;
  capturedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  recordedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface EmailSuppression {
  id: number | null;
  organizationId: number;
  email: string;
  normalizedEmail: string;
  reason: 'unsubscribe' | 'bounce' | 'complaint' | 'manual' | 'invalid';
  source: string;
  detail: string | null;
  suppressedAt: Date | null;
  createdByUserId: number | null;
  liftedAt: Date | null;
  liftedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type EmailSendAttemptStatus =
  | 'queued' | 'sending' | 'sent' | 'failed' | 'blocked' | 'unknown' | 'cancelled';

export interface EmailSendAttempt {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  campaignId: number | null;
  campaignRecipientId: number | null;
  jobId: number | null;
  idempotencyKey: string;
  toEmail: string;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  /** Body is kept so the durable job can send after a restart; not media. */
  bodyText: string;
  bodyHtml: string | null;
  kind: 'marketing' | 'transactional';
  status: EmailSendAttemptStatus;
  provider: string | null;
  providerMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  sentAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LeadMergeRecord {
  id: number | null;
  organizationId: number;
  survivorLeadId: number;
  mergedLeadId: number;
  status: 'merging' | 'completed' | 'failed' | 'failed_partial' | 'undone';
  dedupBatchId: string | null;
  fieldChoices: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  movedCounts: Record<string, unknown>;
  note: string | null;
  error: string | null;
  createdByUserId: number | null;
  undoneByUserId: number | null;
  undoneAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic org-scoped CRUD core (hardcoded whitelist; bound values only)
// ---------------------------------------------------------------------------

interface TableSpec {
  table: string;
  /** camelCase field -> column name (id/organizationId implicit). */
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
  hasUpdatedAt: boolean;
}

function spec(
  table: string,
  columns: Record<string, string>,
  opts: { json?: string[]; dates?: string[]; bools?: string[]; updatedAt?: boolean } = {}
): TableSpec {
  return {
    table,
    columns: { id: 'id', organizationId: 'organization_id', ...columns },
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
    hasUpdatedAt: opts.updatedAt !== false,
  };
}

const SPECS = {
  customFieldDefinitions: spec(
    'custom_field_definitions',
    {
      key: 'key', label: 'label', fieldType: 'field_type', options: 'options',
      isRequired: 'is_required', helpText: 'help_text', sortOrder: 'sort_order',
      createdByUserId: 'created_by_user_id', archivedAt: 'archived_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['options'], dates: ['archivedAt'], bools: ['isRequired'] }
  ),
  leadCustomFieldValues: spec(
    'lead_custom_field_values',
    {
      leadId: 'lead_id', fieldDefinitionId: 'field_definition_id', value: 'value',
      updatedByUserId: 'updated_by_user_id', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['value'] }
  ),
  leadTags: spec(
    'lead_tags',
    {
      name: 'name', slug: 'slug', color: 'color', description: 'description',
      createdByUserId: 'created_by_user_id', archivedAt: 'archived_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['archivedAt'] }
  ),
  leadTagAssignments: spec(
    'lead_tag_assignments',
    {
      leadId: 'lead_id', tagId: 'tag_id', assignedByUserId: 'assigned_by_user_id',
      createdAt: 'created_at',
    },
    { updatedAt: false }
  ),
  leadSegments: spec(
    'lead_segments',
    {
      name: 'name', description: 'description', matchType: 'match_type', rules: 'rules',
      createdByUserId: 'created_by_user_id', archivedAt: 'archived_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['rules'], dates: ['archivedAt'] }
  ),
  leadSavedViews: spec(
    'lead_saved_views',
    {
      ownerUserId: 'owner_user_id', name: 'name', visibility: 'visibility',
      segmentId: 'segment_id', filters: 'filters', columns: 'columns', sort: 'sort',
      isDefault: 'is_default', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['filters', 'columns', 'sort'], bools: ['isDefault'] }
  ),
  pipelines: spec(
    'pipelines',
    {
      name: 'name', slug: 'slug', description: 'description', isDefault: 'is_default',
      sortOrder: 'sort_order', createdByUserId: 'created_by_user_id',
      archivedAt: 'archived_at', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['archivedAt'], bools: ['isDefault'] }
  ),
  pipelineStages: spec(
    'pipeline_stages',
    {
      pipelineId: 'pipeline_id', name: 'name', stageKey: 'stage_key',
      sortOrder: 'sort_order', color: 'color', probability: 'probability',
      isWon: 'is_won', isLost: 'is_lost', isTerminal: 'is_terminal',
      slaHours: 'sla_hours', legacyStageName: 'legacy_stage_name',
      archivedAt: 'archived_at', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['archivedAt'], bools: ['isWon', 'isLost', 'isTerminal'] }
  ),
  leadPipelineAssignments: spec(
    'lead_pipeline_assignments',
    {
      leadId: 'lead_id', pipelineId: 'pipeline_id', stageId: 'stage_id',
      enteredStageAt: 'entered_stage_at', slaDueAt: 'sla_due_at',
      slaBreachedAt: 'sla_breached_at', escalatedAt: 'escalated_at',
      escalationLevel: 'escalation_level', assignedByUserId: 'assigned_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['enteredStageAt', 'slaDueAt', 'slaBreachedAt', 'escalatedAt'] }
  ),
  assignmentRules: spec(
    'assignment_rules',
    {
      name: 'name', ruleType: 'rule_type', priority: 'priority', isActive: 'is_active',
      matchCriteria: 'match_criteria', assigneeUserIds: 'assignee_user_ids',
      lastAssignedUserId: 'last_assigned_user_id', lastAssignedAt: 'last_assigned_at',
      createdByUserId: 'created_by_user_id', archivedAt: 'archived_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    {
      json: ['matchCriteria', 'assigneeUserIds'],
      dates: ['lastAssignedAt', 'archivedAt'],
      bools: ['isActive'],
    }
  ),
  leadImportRuns: spec(
    'lead_import_runs',
    {
      status: 'status', fileName: 'file_name', totalRows: 'total_rows',
      processedRows: 'processed_rows', insertedCount: 'inserted_count',
      skippedCount: 'skipped_count', mergedCount: 'merged_count',
      duplicateCount: 'duplicate_count',
      possibleDuplicateCount: 'possible_duplicate_count',
      failedCount: 'failed_count', nextRowIndex: 'next_row_index',
      rows: 'rows', rowResults: 'row_results', options: 'options',
      jobId: 'job_id', idempotencyKey: 'idempotency_key', error: 'error',
      createdByUserId: 'created_by_user_id', actorEmail: 'actor_email',
      actorRole: 'actor_role', startedAt: 'started_at',
      completedAt: 'completed_at', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['rows', 'rowResults', 'options'], dates: ['startedAt', 'completedAt'] }
  ),
  leadContactVerifications: spec(
    'lead_contact_verifications',
    {
      leadId: 'lead_id', channel: 'channel', value: 'value',
      normalizedValue: 'normalized_value', status: 'status', method: 'method',
      provider: 'provider', flags: 'flags', details: 'details',
      checkedAt: 'checked_at', checkedByUserId: 'checked_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['flags', 'details'], dates: ['checkedAt'] }
  ),
  leadEnrichments: spec(
    'lead_enrichments',
    {
      leadId: 'lead_id', provider: 'provider', status: 'status',
      fields: 'fields', derived: 'derived', error: 'error',
      checkedAt: 'checked_at', checkedByUserId: 'checked_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['fields', 'derived'], dates: ['checkedAt'] }
  ),
  leadMergeRecords: spec(
    'lead_merge_records',
    {
      survivorLeadId: 'survivor_lead_id', mergedLeadId: 'merged_lead_id',
      status: 'status', dedupBatchId: 'dedup_batch_id',
      fieldChoices: 'field_choices', snapshot: 'snapshot',
      movedCounts: 'moved_counts', note: 'note', error: 'error',
      createdByUserId: 'created_by_user_id',
      undoneByUserId: 'undone_by_user_id', undoneAt: 'undone_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { json: ['fieldChoices', 'snapshot', 'movedCounts'], dates: ['undoneAt'] }
  ),
  // --- Sprint 4 batch C ---
  // MCA-035: metadata/reference ONLY — no audio/blob/download-URL fields.
  callRecordings: spec(
    'call_recordings',
    {
      leadId: 'lead_id', callId: 'call_id', provider: 'provider',
      telnyxRecordingId: 'telnyx_recording_id',
      callControlId: 'call_control_id', callSessionId: 'call_session_id',
      callLegId: 'call_leg_id', direction: 'direction',
      fromNumber: 'from_number', toNumber: 'to_number', status: 'status',
      durationSeconds: 'duration_seconds', channels: 'channels',
      disclosureStatus: 'disclosure_status',
      recordingStartedAt: 'recording_started_at',
      recordingEndedAt: 'recording_ended_at',
      transcriptStatus: 'transcript_status', transcriptText: 'transcript_text',
      transcriptProvider: 'transcript_provider',
      transcriptRequestedByUserId: 'transcript_requested_by_user_id',
      transcriptStoredAt: 'transcript_stored_at',
      lastPlaybackAt: 'last_playback_at',
      lastPlaybackByUserId: 'last_playback_by_user_id',
      sourceEventId: 'source_event_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    {
      dates: [
        'recordingStartedAt', 'recordingEndedAt', 'transcriptStoredAt',
        'lastPlaybackAt',
      ],
    }
  ),
  orgSenderAssignments: spec(
    'org_sender_assignments',
    {
      senderIdentityId: 'sender_identity_id', channel: 'channel',
      purpose: 'purpose', isDefault: 'is_default',
      assignedByUserId: 'assigned_by_user_id', notes: 'notes',
      archivedAt: 'archived_at', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['archivedAt'], bools: ['isDefault'] }
  ),
  campaigns: spec(
    'campaigns',
    {
      name: 'name', channel: 'channel', status: 'status',
      segmentId: 'segment_id', audienceType: 'audience_type',
      leadIds: 'lead_ids', senderIdentityId: 'sender_identity_id',
      fromNumber: 'from_number', fromEmail: 'from_email',
      fromName: 'from_name', domainIdentityId: 'domain_identity_id',
      subject: 'subject', messageTemplate: 'message_template', kind: 'kind',
      scheduledAt: 'scheduled_at', startedAt: 'started_at',
      completedAt: 'completed_at', audienceCount: 'audience_count',
      eligibleCount: 'eligible_count', blockedCount: 'blocked_count',
      blockedReasons: 'blocked_reasons', idempotencyKey: 'idempotency_key',
      createdByUserId: 'created_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    {
      json: ['leadIds', 'blockedReasons'],
      dates: ['scheduledAt', 'startedAt', 'completedAt'],
    }
  ),
  campaignRecipients: spec(
    'campaign_recipients',
    {
      campaignId: 'campaign_id', leadId: 'lead_id', channel: 'channel',
      destination: 'destination', status: 'status', blockCode: 'block_code',
      blockReason: 'block_reason', jobId: 'job_id',
      providerRef: 'provider_ref', outcomeAt: 'outcome_at',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['outcomeAt'] }
  ),
  emailConsents: spec(
    'email_consents',
    {
      leadId: 'lead_id', email: 'email', normalizedEmail: 'normalized_email',
      status: 'status', source: 'source', method: 'method', scope: 'scope',
      proof: 'proof', capturedAt: 'captured_at', expiresAt: 'expires_at',
      revokedAt: 'revoked_at', recordedByUserId: 'recorded_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['capturedAt', 'expiresAt', 'revokedAt'] }
  ),
  emailSuppressions: spec(
    'email_suppressions',
    {
      email: 'email', normalizedEmail: 'normalized_email', reason: 'reason',
      source: 'source', detail: 'detail', suppressedAt: 'suppressed_at',
      createdByUserId: 'created_by_user_id', liftedAt: 'lifted_at',
      liftedByUserId: 'lifted_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['suppressedAt', 'liftedAt'] }
  ),
  emailSendAttempts: spec(
    'email_send_attempts',
    {
      leadId: 'lead_id', campaignId: 'campaign_id',
      campaignRecipientId: 'campaign_recipient_id', jobId: 'job_id',
      idempotencyKey: 'idempotency_key', toEmail: 'to_email',
      fromEmail: 'from_email', fromName: 'from_name', subject: 'subject',
      bodyText: 'body_text', bodyHtml: 'body_html', kind: 'kind',
      status: 'status', provider: 'provider',
      providerMessageId: 'provider_message_id', errorCode: 'error_code',
      errorMessage: 'error_message', sentAt: 'sent_at',
      createdByUserId: 'created_by_user_id',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    { dates: ['sentAt'] }
  ),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  customFieldDefinitions: [],
  leadCustomFieldValues: [],
  leadTags: [],
  leadTagAssignments: [],
  leadSegments: [],
  leadSavedViews: [],
  pipelines: [],
  pipelineStages: [],
  leadPipelineAssignments: [],
  assignmentRules: [],
  leadImportRuns: [],
  leadContactVerifications: [],
  leadEnrichments: [],
  leadMergeRecords: [],
  callRecordings: [],
  orgSenderAssignments: [],
  campaigns: [],
  campaignRecipients: [],
  emailConsents: [],
  emailSuppressions: [],
  emailSendAttempts: [],
};
const memorySeq: Record<TableName, number> = {
  customFieldDefinitions: 1,
  leadCustomFieldValues: 1,
  leadTags: 1,
  leadTagAssignments: 1,
  leadSegments: 1,
  leadSavedViews: 1,
  pipelines: 1,
  pipelineStages: 1,
  leadPipelineAssignments: 1,
  assignmentRules: 1,
  leadImportRuns: 1,
  leadContactVerifications: 1,
  leadEnrichments: 1,
  leadMergeRecords: 1,
  callRecordings: 1,
  orgSenderAssignments: 1,
  campaigns: 1,
  campaignRecipients: 1,
  emailConsents: 1,
  emailSuppressions: 1,
  emailSendAttempts: 1,
};

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new LeadManagementStoreUnavailableError();
  }
  throw err;
}

function mapRow(table: TableName, row: any): any {
  const s = SPECS[table];
  const out: any = {};
  for (const [field, column] of Object.entries(s.columns)) {
    let v = row[column];
    if (v === undefined) v = null;
    if (s.dateFields.has(field)) v = v ? new Date(v) : null;
    else if (field === 'id' || field === 'organizationId') v = v == null ? null : Number(v);
    else if (s.boolFields.has(field)) v = Boolean(v);
    else if (typeof v === 'string' && /^-?\d+$/.test(v) && column.endsWith('_id')) v = Number(v);
    out[field] = v;
  }
  return out;
}

function param(table: TableName, field: string, value: unknown) {
  const s = SPECS[table];
  if (value === undefined) value = null;
  if (s.jsonFields.has(field)) {
    return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
  }
  return sql`${value as any}`;
}

function clone<T>(v: T): T {
  return v == null ? v : JSON.parse(JSON.stringify(v, (_k, val) => val));
}

function memoryClone(row: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? new Date(v) : clone(v);
  }
  return out;
}

async function listRows<T>(
  table: TableName,
  organizationId: number,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses = [sql`"organization_id" = ${organizationId}`];
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)} WHERE ${sql.join(clauses, sql` AND `)} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        r.organizationId === organizationId &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) => a.id - b.id)
    .map(memoryClone);
}

async function getRow<T>(
  table: TableName,
  organizationId: number,
  id: number
): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

/**
 * Insert; with `conflictFields` a unique conflict either returns null
 * (mode 'nothing') or updates the conflicting row with the record's
 * non-key fields (mode 'update'). Memory mirror matches.
 */
async function insertRow<T extends { id: number | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now };
  if (s.hasUpdatedAt) normalized.updatedAt = now;
  const fields = Object.keys(s.columns).filter(
    (f) => f !== 'id' && normalized[f] !== undefined
  );

  if (isDbConfigured && db) {
    try {
      const cols = fields.map((f) => sql.raw(`"${s.columns[f]}"`));
      const vals = fields.map((f) => param(table, f, normalized[f]));
      let conflict = sql``;
      if (opts.conflictFields?.length) {
        const target = opts.conflictFields.map((f) => sql.raw(`"${s.columns[f]}"`));
        if (opts.conflictMode === 'update') {
          const sets = fields
            .filter((f) => !opts.conflictFields!.includes(f) && f !== 'createdAt')
            .map((f) => sql`${sql.raw(`"${s.columns[f]}"`)} = EXCLUDED.${sql.raw(`"${s.columns[f]}"`)}`);
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO UPDATE SET ${sql.join(sets, sql`, `)}`;
        } else {
          conflict = sql` ON CONFLICT (${sql.join(target, sql`, `)}) DO NOTHING`;
        }
      }
      const res: any = await db.execute(
        sql`INSERT INTO ${sql.raw(`"${s.table}"`)} (${sql.join(cols, sql`, `)})
            VALUES (${sql.join(vals, sql`, `)})${conflict} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }

  if (opts.conflictFields?.length) {
    const existing = memory[table].find((r) =>
      opts.conflictFields!.every((f) => r[f] === normalized[f])
    );
    if (existing) {
      if (opts.conflictMode !== 'update') return null;
      for (const f of fields) {
        if (!opts.conflictFields.includes(f) && f !== 'createdAt') {
          existing[f] = normalized[f] instanceof Date ? new Date(normalized[f]) : clone(normalized[f]);
        }
      }
      return memoryClone(existing);
    }
  }
  const saved = { ...normalized, id: memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number,
  patch: Record<string, unknown>
): Promise<T | null> {
  const s = SPECS[table];
  const fields = Object.keys(patch).filter(
    (f) => f !== 'id' && f !== 'organizationId' && s.columns[f]
  );
  if (isDbConfigured && db) {
    try {
      const sets = fields.map(
        (f) => sql`${sql.raw(`"${s.columns[f]}"`)} = ${param(table, f, patch[f])}`
      );
      if (s.hasUpdatedAt) sets.push(sql`"updated_at" = now()`);
      const res: any = await db.execute(
        sql`UPDATE ${sql.raw(`"${s.table}"`)} SET ${sql.join(sets, sql`, `)}
            WHERE "id" = ${id} AND "organization_id" = ${organizationId} RETURNING *`
      );
      const rows = res.rows || res;
      return rows[0] ? mapRow(table, rows[0]) : null;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const row = memory[table].find(
    (r) => r.id === id && r.organizationId === organizationId
  );
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  if (s.hasUpdatedAt) row.updatedAt = new Date();
  return memoryClone(row);
}

async function deleteRows(
  table: TableName,
  organizationId: number,
  where: Record<string, unknown>
): Promise<number> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses = [sql`"organization_id" = ${organizationId}`];
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const res: any = await db.execute(
        sql`DELETE FROM ${sql.raw(`"${s.table}"`)} WHERE ${sql.join(clauses, sql` AND `)} RETURNING "id"`
      );
      return (res.rows || res).length;
    } catch (err: any) {
      rethrow(err);
    }
  }
  const before = memory[table].length;
  memory[table] = memory[table].filter(
    (r) =>
      !(
        r.organizationId === organizationId &&
        Object.entries(where).every(([f, v]) => r[f] === v)
      )
  );
  // Memory mirror of ON DELETE CASCADE / SET NULL for the child tables.
  if (table === 'leadTags') {
    const gone = new Set(
      // tag ids removed above are no longer visible; recompute by where
      where.id != null ? [Number(where.id)] : []
    );
    memory.leadTagAssignments = memory.leadTagAssignments.filter(
      (a) => !(a.organizationId === organizationId && gone.has(a.tagId))
    );
  }
  if (table === 'customFieldDefinitions' && where.id != null) {
    memory.leadCustomFieldValues = memory.leadCustomFieldValues.filter(
      (v) => !(v.organizationId === organizationId && v.fieldDefinitionId === Number(where.id))
    );
  }
  if (table === 'leadSegments' && where.id != null) {
    for (const view of memory.leadSavedViews) {
      if (view.organizationId === organizationId && view.segmentId === Number(where.id)) {
        view.segmentId = null;
      }
    }
  }
  if (table === 'pipelines' && where.id != null) {
    memory.pipelineStages = memory.pipelineStages.filter(
      (st) => !(st.organizationId === organizationId && st.pipelineId === Number(where.id))
    );
  }
  return before - memory[table].length;
}

// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped)
// ---------------------------------------------------------------------------

export const listCustomFieldDefinitions = (org: number) =>
  listRows<CustomFieldDefinition>('customFieldDefinitions', org);
export const getCustomFieldDefinition = (org: number, id: number) =>
  getRow<CustomFieldDefinition>('customFieldDefinitions', org, id);
export const insertCustomFieldDefinition = (r: CustomFieldDefinition) =>
  insertRow('customFieldDefinitions', r, {
    conflictFields: ['organizationId', 'key'],
    conflictMode: 'nothing',
  });
export const updateCustomFieldDefinition = (org: number, id: number, patch: Partial<CustomFieldDefinition>) =>
  updateRow<CustomFieldDefinition>('customFieldDefinitions', org, id, patch as any);
export const deleteCustomFieldDefinition = (org: number, id: number) =>
  deleteRows('customFieldDefinitions', org, { id });

export const listLeadCustomFieldValues = (org: number) =>
  listRows<LeadCustomFieldValue>('leadCustomFieldValues', org);
export const listLeadCustomFieldValuesForLead = (org: number, leadId: number) =>
  listRows<LeadCustomFieldValue>('leadCustomFieldValues', org, { leadId });
export const upsertLeadCustomFieldValue = (r: LeadCustomFieldValue) =>
  insertRow('leadCustomFieldValues', r, {
    conflictFields: ['organizationId', 'leadId', 'fieldDefinitionId'],
    conflictMode: 'update',
  });
export const deleteLeadCustomFieldValue = (org: number, leadId: number, fieldDefinitionId: number) =>
  deleteRows('leadCustomFieldValues', org, { leadId, fieldDefinitionId });

export const listLeadTags = (org: number) => listRows<LeadTag>('leadTags', org);
export const getLeadTag = (org: number, id: number) => getRow<LeadTag>('leadTags', org, id);
export const insertLeadTag = (r: LeadTag) =>
  insertRow('leadTags', r, { conflictFields: ['organizationId', 'slug'], conflictMode: 'nothing' });
export const updateLeadTag = (org: number, id: number, patch: Partial<LeadTag>) =>
  updateRow<LeadTag>('leadTags', org, id, patch as any);
export const deleteLeadTag = (org: number, id: number) => deleteRows('leadTags', org, { id });

export const listLeadTagAssignments = (org: number) =>
  listRows<LeadTagAssignment>('leadTagAssignments', org);
export const insertLeadTagAssignment = (r: LeadTagAssignment) =>
  insertRow('leadTagAssignments', r, {
    conflictFields: ['organizationId', 'leadId', 'tagId'],
    conflictMode: 'nothing',
  });
export const deleteLeadTagAssignment = (org: number, leadId: number, tagId: number) =>
  deleteRows('leadTagAssignments', org, { leadId, tagId });

export const listLeadSegments = (org: number) => listRows<LeadSegment>('leadSegments', org);
export const getLeadSegment = (org: number, id: number) =>
  getRow<LeadSegment>('leadSegments', org, id);
export const insertLeadSegment = (r: LeadSegment) => insertRow('leadSegments', r);
export const updateLeadSegment = (org: number, id: number, patch: Partial<LeadSegment>) =>
  updateRow<LeadSegment>('leadSegments', org, id, patch as any);
export const deleteLeadSegment = (org: number, id: number) =>
  deleteRows('leadSegments', org, { id });

export const listLeadSavedViews = (org: number) =>
  listRows<LeadSavedView>('leadSavedViews', org);
export const getLeadSavedView = (org: number, id: number) =>
  getRow<LeadSavedView>('leadSavedViews', org, id);
export const insertLeadSavedView = (r: LeadSavedView) => insertRow('leadSavedViews', r);
export const updateLeadSavedView = (org: number, id: number, patch: Partial<LeadSavedView>) =>
  updateRow<LeadSavedView>('leadSavedViews', org, id, patch as any);
export const deleteLeadSavedView = (org: number, id: number) =>
  deleteRows('leadSavedViews', org, { id });

export const listPipelines = (org: number) => listRows<Pipeline>('pipelines', org);
export const getPipeline = (org: number, id: number) => getRow<Pipeline>('pipelines', org, id);
export const insertPipeline = (r: Pipeline) =>
  insertRow('pipelines', r, { conflictFields: ['organizationId', 'slug'], conflictMode: 'nothing' });
export const updatePipeline = (org: number, id: number, patch: Partial<Pipeline>) =>
  updateRow<Pipeline>('pipelines', org, id, patch as any);
export const deletePipeline = (org: number, id: number) => deleteRows('pipelines', org, { id });

export const listPipelineStages = (org: number) =>
  listRows<PipelineStage>('pipelineStages', org);
export const getPipelineStage = (org: number, id: number) =>
  getRow<PipelineStage>('pipelineStages', org, id);
export const insertPipelineStage = (r: PipelineStage) =>
  insertRow('pipelineStages', r, {
    conflictFields: ['pipelineId', 'stageKey'],
    conflictMode: 'nothing',
  });
export const updatePipelineStage = (org: number, id: number, patch: Partial<PipelineStage>) =>
  updateRow<PipelineStage>('pipelineStages', org, id, patch as any);
export const deletePipelineStage = (org: number, id: number) =>
  deleteRows('pipelineStages', org, { id });

export const listLeadPipelineAssignments = (org: number) =>
  listRows<LeadPipelineAssignment>('leadPipelineAssignments', org);
export const getLeadPipelineAssignment = async (org: number, leadId: number) => {
  const rows = await listRows<LeadPipelineAssignment>('leadPipelineAssignments', org, { leadId });
  return rows[0] ?? null;
};
export const upsertLeadPipelineAssignment = (r: LeadPipelineAssignment) =>
  insertRow('leadPipelineAssignments', r, {
    conflictFields: ['organizationId', 'leadId'],
    conflictMode: 'update',
  });
export const updateLeadPipelineAssignment = (
  org: number,
  id: number,
  patch: Partial<LeadPipelineAssignment>
) => updateRow<LeadPipelineAssignment>('leadPipelineAssignments', org, id, patch as any);
export const deleteLeadPipelineAssignment = (org: number, leadId: number) =>
  deleteRows('leadPipelineAssignments', org, { leadId });

export const listAssignmentRules = (org: number) =>
  listRows<AssignmentRule>('assignmentRules', org);
export const getAssignmentRule = (org: number, id: number) =>
  getRow<AssignmentRule>('assignmentRules', org, id);
export const insertAssignmentRule = (r: AssignmentRule) => insertRow('assignmentRules', r);
export const updateAssignmentRule = (org: number, id: number, patch: Partial<AssignmentRule>) =>
  updateRow<AssignmentRule>('assignmentRules', org, id, patch as any);
export const deleteAssignmentRule = (org: number, id: number) =>
  deleteRows('assignmentRules', org, { id });


// --- MCA-033: async import runs / verifications / enrichments ---
export const listLeadImportRuns = (org: number) =>
  listRows<LeadImportRun>('leadImportRuns', org);
export const getLeadImportRun = (org: number, id: number) =>
  getRow<LeadImportRun>('leadImportRuns', org, id);
export const insertLeadImportRun = (r: LeadImportRun) =>
  insertRow('leadImportRuns', r, {
    conflictFields: ['organizationId', 'idempotencyKey'],
    conflictMode: 'nothing',
  });
export const updateLeadImportRun = (org: number, id: number, patch: Partial<LeadImportRun>) =>
  updateRow<LeadImportRun>('leadImportRuns', org, id, patch as any);

export const listLeadContactVerificationsForLead = (org: number, leadId: number) =>
  listRows<LeadContactVerification>('leadContactVerifications', org, { leadId });
export const listLeadContactVerifications = (org: number) =>
  listRows<LeadContactVerification>('leadContactVerifications', org);
export const upsertLeadContactVerification = (r: LeadContactVerification) =>
  insertRow('leadContactVerifications', r, {
    conflictFields: ['organizationId', 'leadId', 'channel'],
    conflictMode: 'update',
  });
export const deleteLeadContactVerification = (org: number, leadId: number, channel: string) =>
  deleteRows('leadContactVerifications', org, { leadId, channel });

export const listLeadEnrichmentsForLead = (org: number, leadId: number) =>
  listRows<LeadEnrichment>('leadEnrichments', org, { leadId });
export const listLeadEnrichments = (org: number) =>
  listRows<LeadEnrichment>('leadEnrichments', org);
export const upsertLeadEnrichment = (r: LeadEnrichment) =>
  insertRow('leadEnrichments', r, {
    conflictFields: ['organizationId', 'leadId', 'provider'],
    conflictMode: 'update',
  });
export const deleteLeadEnrichment = (org: number, leadId: number, provider: string) =>
  deleteRows('leadEnrichments', org, { leadId, provider });

// --- MCA-034: duplicate merge records ---
export const listLeadMergeRecords = (org: number) =>
  listRows<LeadMergeRecord>('leadMergeRecords', org);
export const getLeadMergeRecord = (org: number, id: number) =>
  getRow<LeadMergeRecord>('leadMergeRecords', org, id);
export const insertLeadMergeRecord = (r: LeadMergeRecord) =>
  insertRow('leadMergeRecords', r);
export const updateLeadMergeRecord = (org: number, id: number, patch: Partial<LeadMergeRecord>) =>
  updateRow<LeadMergeRecord>('leadMergeRecords', org, id, patch as any);

// --- MCA-035: call recording metadata (no audio/URL storage) ---
export const listCallRecordings = (org: number) =>
  listRows<CallRecording>('callRecordings', org);
export const listCallRecordingsForLead = (org: number, leadId: number) =>
  listRows<CallRecording>('callRecordings', org, { leadId });
export const getCallRecording = (org: number, id: number) =>
  getRow<CallRecording>('callRecordings', org, id);
export const insertCallRecording = (r: CallRecording) =>
  insertRow('callRecordings', r);
export const updateCallRecording = (org: number, id: number, patch: Partial<CallRecording>) =>
  updateRow<CallRecording>('callRecordings', org, id, patch as any);

// --- MCA-039: per-tenant number assignments + campaigns ---
export const listOrgSenderAssignments = (org: number) =>
  listRows<OrgSenderAssignment>('orgSenderAssignments', org);
export const getOrgSenderAssignment = (org: number, id: number) =>
  getRow<OrgSenderAssignment>('orgSenderAssignments', org, id);
export const insertOrgSenderAssignment = (r: OrgSenderAssignment) =>
  insertRow('orgSenderAssignments', r);
export const updateOrgSenderAssignment = (
  org: number, id: number, patch: Partial<OrgSenderAssignment>
) => updateRow<OrgSenderAssignment>('orgSenderAssignments', org, id, patch as any);

export const listCampaigns = (org: number) => listRows<Campaign>('campaigns', org);
export const getCampaign = (org: number, id: number) =>
  getRow<Campaign>('campaigns', org, id);
export const insertCampaign = (r: Campaign) =>
  insertRow('campaigns', r, {
    conflictFields: r.idempotencyKey ? ['organizationId', 'idempotencyKey'] : undefined,
    conflictMode: 'nothing',
  });
export const updateCampaign = (org: number, id: number, patch: Partial<Campaign>) =>
  updateRow<Campaign>('campaigns', org, id, patch as any);

export const listCampaignRecipients = (org: number, campaignId: number) =>
  listRows<CampaignRecipient>('campaignRecipients', org, { campaignId });
export const getCampaignRecipient = (org: number, id: number) =>
  getRow<CampaignRecipient>('campaignRecipients', org, id);
export const insertCampaignRecipient = (r: CampaignRecipient) =>
  insertRow('campaignRecipients', r, {
    conflictFields: ['organizationId', 'campaignId', 'leadId'],
    conflictMode: 'nothing',
  });
export const updateCampaignRecipient = (
  org: number, id: number, patch: Partial<CampaignRecipient>
) => updateRow<CampaignRecipient>('campaignRecipients', org, id, patch as any);

// --- MCA-046: email consent / suppression / send attempts ---
export const listEmailConsents = (org: number) =>
  listRows<EmailConsent>('emailConsents', org);
export const upsertEmailConsent = (r: EmailConsent) =>
  insertRow('emailConsents', r, {
    conflictFields: ['organizationId', 'normalizedEmail'],
    conflictMode: 'update',
  });

export const listEmailSuppressions = (org: number) =>
  listRows<EmailSuppression>('emailSuppressions', org);
export const getEmailSuppression = (org: number, id: number) =>
  getRow<EmailSuppression>('emailSuppressions', org, id);
export const upsertEmailSuppression = (r: EmailSuppression) =>
  insertRow('emailSuppressions', r, {
    conflictFields: ['organizationId', 'normalizedEmail'],
    conflictMode: 'update',
  });
export const updateEmailSuppression = (
  org: number, id: number, patch: Partial<EmailSuppression>
) => updateRow<EmailSuppression>('emailSuppressions', org, id, patch as any);

export const listEmailSendAttempts = (org: number) =>
  listRows<EmailSendAttempt>('emailSendAttempts', org);
export const getEmailSendAttempt = (org: number, id: number) =>
  getRow<EmailSendAttempt>('emailSendAttempts', org, id);
export const insertEmailSendAttempt = (r: EmailSendAttempt) =>
  insertRow('emailSendAttempts', r, {
    conflictFields: ['organizationId', 'idempotencyKey'],
    conflictMode: 'nothing',
  });
export const updateEmailSendAttempt = (
  org: number, id: number, patch: Partial<EmailSendAttempt>
) => updateRow<EmailSendAttempt>('emailSendAttempts', org, id, patch as any);

export function __resetMemoryLeadManagementForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}
