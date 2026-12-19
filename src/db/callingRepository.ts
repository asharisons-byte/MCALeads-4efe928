/**
 * Calling repositories (Sprint 5 batch A: MCA-036 inbound routing /
 * IVR / voicemail + home-PC Sophia agent registry, MCA-037 number
 * pools + reputation, MCA-038 power dialer + dispositions).
 *
 * Same pattern as leadManagementRepository: every query is
 * organisation-scoped (organization_id in every WHERE / INSERT);
 * migration 0013 adds FORCE RLS as the backstop. In-memory mirrors
 * keep tests/dev (no DB) on identical semantics. Pre-migration (0013
 * not applied) DB access fails with a coded 503 — never fabricated
 * state; the service layer decides which reads degrade to empty.
 *
 * Voicemail rows are METADATA / REFERENCES ONLY (Telnyx holds the
 * audio), matching the MCA-035 recording rule. Sophia agent rows hold
 * a token HASH only, never a token.
 *
 * The few cross-org lookups (agent auth by key, webhook call lookup,
 * called-number -> org resolution) are service-context only: the
 * caller must already hold a verified webhook signature or an agent
 * token, and results are immediately re-scoped to the resolved org.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import { isMissingTableOrColumnError } from './sprint2Repository.js';
import { normalizeE164 } from '../server/senderRegistry.js';

export class CallingStoreUnavailableError extends Error {
  code = 'CALLING_STORE_UNAVAILABLE';
  httpStatus = 503;
  constructor(
    message = 'Calling storage is not available yet (database migration 0013 not applied)'
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface SophiaAgent {
  id: number | null;
  organizationId: number;
  name: string;
  agentKey: string;
  tokenHash: string | null;
  status: 'registered' | 'online' | 'offline' | 'revoked';
  capabilities: Record<string, unknown>;
  agentVersion: string | null;
  lastHeartbeatAt: Date | null;
  registeredAt: Date | null;
  revokedAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface IvrMenuOption {
  digit: string;
  label: string;
  action: 'sophia' | 'voicemail' | 'sales' | 'support' | 'repeat';
}

export interface BusinessHours {
  /** 0=Sunday .. 6=Saturday -> ["HH:MM","HH:MM"] local open/close, or null=closed. */
  days?: Record<string, [string, string] | null>;
}

export type SipFallbackMode = 'ivr' | 'voicemail';
export type SipNoAnswerAction = 'voicemail' | 'ivr' | 'task_only';
export type InboundTransport = 'sip_trunk' | 'call_control';

export interface InboundRoutingConfig {
  id: number | null;
  organizationId: number;
  calledNumberE164: string | null;
  name: string;
  greeting: string;
  menuOptions: IvrMenuOption[];
  businessHours: BusinessHours;
  timezone: string;
  routeToSophia: boolean;
  voicemailEnabled: boolean;
  voicemailPrompt: string | null;
  afterHoursPrompt: string | null;
  isActive: boolean;
  /**
   * Batch D SIP-trunk fit (MCA-036): Telnyx SIP trunk delivers inbound
   * directly to the home-PC Sophia. sipDestination is the SIP URI /
   * registered endpoint identifier exactly as the trunk presents it.
   * SIP credentials/passwords are NEVER stored here (or anywhere in
   * this DB) — they live only in Telnyx and on the home PC.
   */
  sipDestination?: string | null;
  sipTrunkId?: string | null;
  sipTrunkName?: string | null;
  sipRingTimeoutSeconds?: number | null;
  sipFallbackMode?: SipFallbackMode | null;
  sipNoAnswerAction?: SipNoAnswerAction | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type InboundRoutingDecision =
  | 'sophia' | 'ivr' | 'voicemail' | 'after_hours_voicemail' | 'unrouted';

export interface InboundCall {
  /** UUID: legacy runtime-created inbound_calls.id is uuid (migration 0013). */
  id: string | null;
  organizationId: number;
  callControlId: string;
  callSessionId: string | null;
  callLegId: string | null;
  fromNumber: string | null;
  toNumber: string | null;
  leadId: number | null;
  agentId: number | null;
  status: string;
  routingDecision: InboundRoutingDecision;
  routingReason: string | null;
  ivrChoice: string | null;
  disposition: string | null;
  summary: string | null;
  transcriptStatus: 'none' | 'stored' | 'failed';
  durationSeconds: number | null;
  /** Published Sophia config version active for this call (MCA-041). */
  sophiaConfigVersion: number | null;
  /** Batch D: how the leg reached us + SIP destination/heartbeat state
   *  recorded with the routing decision. NULL on pre-batch-D rows. */
  transport?: InboundTransport | null;
  sipDestination?: string | null;
  sipTrunkId?: string | null;
  agentOnlineAtRouting?: boolean | null;
  hangupCause?: string | null;
  sipResponseCode?: number | null;
  startedAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  sourceEventId: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface VoicemailMessage {
  id: number | null;
  organizationId: number;
  inboundCallId: string | null;
  leadId: number | null;
  fromNumber: string | null;
  toNumber: string | null;
  /** Telnyx recording reference only — audio stays at Telnyx. */
  telnyxRecordingId: string | null;
  callControlId: string | null;
  durationSeconds: number | null;
  status: 'new' | 'listened' | 'archived';
  transcriptStatus: 'none' | 'stored' | 'failed';
  transcriptText: string | null;
  transcriptProvider: string | null;
  taskId: number | null;
  notificationId: number | null;
  receivedAt: Date | null;
  listenedAt: Date | null;
  listenedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface CallFollowupTask {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  inboundCallId: string | null;
  voicemailId: number | null;
  title: string;
  description: string | null;
  status: 'open' | 'done' | 'cancelled';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  dueAt: Date | null;
  assignedUserId: number | null;
  completedAt: Date | null;
  completedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface CallNotification {
  id: number | null;
  organizationId: number;
  userId: number | null;
  type: string;
  title: string;
  message: string;
  status: 'unread' | 'read';
  relatedType: string | null;
  relatedId: string | null;
  readAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AgentCallSync {
  id: number | null;
  organizationId: number;
  agentId: number | null;
  leadId: number | null;
  inboundCallId: string | null;
  idempotencyKey: string;
  externalCallId: string | null;
  outcome: string | null;
  disposition: string | null;
  summary: string | null;
  transcript: string | null;
  durationSeconds: number | null;
  recordingTelnyxId: string | null;
  recordingCallControlId: string | null;
  payloadHash: string | null;
  /** Active published Sophia config stamped at sync time (MCA-041). */
  sophiaConfigVersionId: number | null;
  sophiaConfigVersion: number | null;
  /** Provider/agent-reported only; NULL when not reported (MCA-041). */
  latencyMs: number | null;
  bargeInCount: number | null;
  /** Batch D transport stamp: 'sip_trunk' when the call arrived over
   *  the Telnyx SIP trunk to the home PC, plus its SIP destination. */
  transport?: InboundTransport | null;
  sipDestination?: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface NumberPool {
  id: number | null;
  organizationId: number;
  name: string;
  purpose: 'voice' | 'sms' | 'both';
  rotationStrategy: 'round_robin' | 'least_used' | 'local_presence_first';
  localPresence: boolean;
  dailyCapPerNumber: number | null;
  isActive: boolean;
  lastSelectedMemberId: number | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type ReputationStatus = 'unknown' | 'good' | 'watch' | 'flagged_spam' | 'blocked';
export type ReputationSource = 'unknown' | 'provider' | 'manual';

export interface NumberPoolMember {
  id: number | null;
  organizationId: number;
  poolId: number;
  senderIdentityId: number | null;
  phoneE164: string;
  status: 'active' | 'paused' | 'quarantined';
  reputationStatus: ReputationStatus;
  reputationSource: ReputationSource;
  reputationNote: string | null;
  attestedBy: string | null;
  attestedAt: Date | null;
  dailyCap: number | null;
  selectionsToday: number;
  selectionsDate: string | null;
  totalSelections: number;
  lastSelectedAt: Date | null;
  quarantinedAt: Date | null;
  quarantineReason: string | null;
  pausedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface NumberReputationEvent {
  id: number | null;
  organizationId: number;
  poolMemberId: number;
  phoneE164: string;
  signal: string;
  source: ReputationSource;
  detail: string | null;
  recordedByUserId: number | null;
  recordedByLabel: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type DialerSessionStatus =
  | 'draft' | 'running' | 'paused' | 'cancelled' | 'completed';

export interface DialerSession {
  id: number | null;
  organizationId: number;
  name: string;
  status: DialerSessionStatus;
  audienceType: 'segment' | 'lead_ids';
  segmentId: number | null;
  leadIds: number[];
  poolId: number | null;
  concurrencyCap: number;
  agentReady: boolean;
  createdByUserId: number | null;
  startedAt: Date | null;
  pausedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type DialerItemStatus =
  | 'queued' | 'blocked' | 'dialing' | 'answered' | 'wrap_up'
  | 'completed' | 'failed' | 'cancelled' | 'skipped';

export interface DialerQueueItem {
  id: number | null;
  organizationId: number;
  sessionId: number;
  leadId: number;
  phoneE164: string | null;
  status: DialerItemStatus;
  blockCode: string | null;
  blockReason: string | null;
  jobId: number | null;
  poolMemberId: number | null;
  fromNumber: string | null;
  disposition: string | null;
  dispositionNote: string | null;
  amdResult: string | null;
  /** Published Sophia config version active at dial time (MCA-041). */
  sophiaConfigVersion: number | null;
  providerCallId: string | null;
  attempts: number;
  queuedAt: Date | null;
  dialedAt: Date | null;
  answeredAt: Date | null;
  completedAt: Date | null;
  idempotencyKey: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface CallDispositionRecord {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  inboundCallId: string | null;
  dialerItemId: number | null;
  disposition: string;
  note: string | null;
  recordedByUserId: number | null;
  recordedByLabel: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}


// ---------------------------------------------------------------------------
// Batch B row types (MCA-040/041/042/043)
// ---------------------------------------------------------------------------

export interface TrackedLink {
  id: number | null;
  organizationId: number;
  code: string;
  destinationUrl: string;
  channel: 'sms' | 'email' | 'other';
  campaignId: number | null;
  leadId: number | null;
  label: string | null;
  status: 'active' | 'disabled' | 'expired';
  expiresAt: Date | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface LinkClickEvent {
  id: number | null;
  organizationId: number;
  trackedLinkId: number;
  leadId: number | null;
  campaignId: number | null;
  channel: string | null;
  userAgent: string | null;
  referer: string | null;
  /** SHA-256 hash only; the raw IP is never stored. */
  ipHash: string | null;
  isBot: boolean;
  botReason: string | null;
  isPrefetch: boolean;
  clickedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface ConversationSlaPolicy {
  id: number | null;
  organizationId: number;
  name: string;
  channel: 'sms' | 'email' | 'voice' | 'any';
  firstResponseMinutes: number;
  escalationAfterMinutes: number | null;
  isActive: boolean;
  isDefault: boolean;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type ConversationSlaStatus =
  | 'pending' | 'responded' | 'breached' | 'escalated' | 'closed';

export interface ConversationSlaTimer {
  id: number | null;
  organizationId: number;
  conversationKey: string;
  leadId: number | null;
  channel: string;
  policyId: number | null;
  assignedUserId: number | null;
  status: ConversationSlaStatus;
  startedAt: Date | null;
  dueAt: Date | null;
  lastInboundAt: Date | null;
  firstResponseAt: Date | null;
  respondedByUserId: number | null;
  breachedAt: Date | null;
  escalatedAt: Date | null;
  escalationLevel: number;
  closedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type SophiaConfigStatus = 'draft' | 'published' | 'superseded' | 'archived';
export type AmdPolicy = 'hangup' | 'voicemail_drop';

export interface SophiaConfigVersion {
  id: number | null;
  organizationId: number;
  version: number;
  status: SophiaConfigStatus;
  prompt: string;
  voice: string | null;
  knowledgeRefs: string[];
  tools: string[];
  disclosureScript: string | null;
  disclosureRequired: boolean;
  amdPolicy: AmdPolicy;
  voicemailDropScript: string | null;
  evalGateRequired: boolean;
  evalPassThresholdPercent: number | null;
  notes: string | null;
  createdByUserId: number | null;
  publishedByUserId: number | null;
  publishedAt: Date | null;
  supersededAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SophiaEvalCase {
  id: number | null;
  organizationId: number;
  name: string;
  input: string;
  expected: {
    mustInclude?: string[];
    mustNotInclude?: string[];
    expectedOutcome?: string | null;
  };
  isActive: boolean;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type SophiaEvalRunStatus =
  | 'unavailable' | 'running' | 'passed' | 'failed' | 'error';

export interface SophiaEvalRun {
  id: number | null;
  organizationId: number;
  configVersionId: number;
  configVersion: number;
  status: SophiaEvalRunStatus;
  providerName: string | null;
  totalCases: number;
  passedCases: number;
  /** NULL unless the configured provider actually ran (never fabricated). */
  scorePercent: number | null;
  /** Provider-reported only; NULL when not reported. */
  latencyMs: number | null;
  bargeInCount: number | null;
  error: string | null;
  createdByUserId: number | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SophiaEvalCaseResult {
  id: number | null;
  organizationId: number;
  evalRunId: number;
  evalCaseId: number | null;
  caseName: string | null;
  status: 'passed' | 'failed' | 'error' | 'unavailable';
  responseText: string | null;
  checks: Array<{ check: string; passed: boolean; detail?: string }>;
  latencyMs: number | null;
  bargeMetrics: Record<string, unknown> | null;
  error: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface CallDisclosureLog {
  id: number | null;
  organizationId: number;
  callRefType: string;
  callRefId: string;
  leadId: number | null;
  disclosed: boolean;
  disclosedAt: Date | null;
  scriptVersion: number | null;
  scriptText: string | null;
  required: boolean;
  source: string;
  notes: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AmdDecision {
  id: number | null;
  organizationId: number;
  dialerItemId: number | null;
  leadId: number | null;
  providerCallId: string | null;
  amdResult: string;
  policy: string;
  actionTaken: string;
  voicemailDropStatus: string;
  configVersion: number | null;
  detail: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type HandoffStatus =
  | 'queued' | 'accepted' | 'completed' | 'cancelled' | 'expired';

export interface HumanHandoffRequest {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  inboundCallId: string | null;
  dialerItemId: number | null;
  conversationKey: string | null;
  reason: string | null;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  status: HandoffStatus;
  requestedByLabel: string | null;
  assignedUserId: number | null;
  acceptedByUserId: number | null;
  acceptedAt: Date | null;
  outcome: string | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface QaRubric {
  disclosure: number;
  accuracy: number;
  tone: number;
  compliance: number;
  resolution: number;
}

export interface QaReview {
  id: number | null;
  organizationId: number;
  callRefType: string;
  callRefId: string;
  leadId: number | null;
  configVersion: number | null;
  sampleReason: string;
  status: 'pending' | 'in_review' | 'completed';
  reviewerUserId: number | null;
  rubric: QaRubric | null;
  overallScore: number | null;
  notes: string | null;
  reviewedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface ServerAgent {
  id: number | null;
  organizationId: number;
  name: string;
  agentKey: string;
  description: string | null;
  status: 'active' | 'paused' | 'archived';
  allowedTools: string[];
  maxSteps: number;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type AgentRunStatus =
  | 'queued' | 'running' | 'awaiting_approval' | 'completed'
  | 'failed' | 'cancelled' | 'unknown';

export interface AgentRun {
  id: number | null;
  organizationId: number;
  serverAgentId: number;
  status: AgentRunStatus;
  input: { steps?: Array<{ tool: string; args?: Record<string, unknown> }>; [k: string]: unknown };
  currentStep: number;
  jobId: number | null;
  idempotencyKey: string;
  result: Record<string, unknown> | null;
  error: string | null;
  createdByUserId: number | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type AgentRunStepStatus =
  | 'pending' | 'running' | 'awaiting_approval' | 'completed'
  | 'failed' | 'rejected' | 'unknown' | 'skipped';

export interface AgentRunStep {
  id: number | null;
  organizationId: number;
  agentRunId: number;
  stepIndex: number;
  tool: string;
  args: Record<string, unknown>;
  status: AgentRunStepStatus;
  approvalId: number | null;
  externalJobId: number | null;
  result: Record<string, unknown> | null;
  error: string | null;
  attempts: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type AgentApprovalStatus =
  | 'pending' | 'approved' | 'rejected' | 'expired'
  | 'executed' | 'execution_failed' | 'unknown';

export interface AgentApprovalRequest {
  id: number | null;
  organizationId: number;
  agentRunId: number;
  agentRunStepId: number | null;
  serverAgentId: number;
  tool: string;
  actionType: string;
  payload: Record<string, unknown>;
  status: AgentApprovalStatus;
  requestedAt: Date | null;
  expiresAt: Date | null;
  decidedByUserId: number | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  externalJobId: number | null;
  executionResult: Record<string, unknown> | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}


// ---------------------------------------------------------------------------
// Sprint 5 batch C row types (MCA-045 AI SMS governance, MCA-047
// sequences + unified inbox, MCA-048 workflow builder). Same org-scoped
// pattern; migration 0013 batch C section adds FORCE RLS.
// ---------------------------------------------------------------------------

export type AiSmsMode = 'off' | 'suggest' | 'approve' | 'auto';

export interface KnowledgeRef {
  id: string;
  title: string;
  url?: string | null;
}

export interface AiSmsSettings {
  id: number | null;
  organizationId: number;
  mode: AiSmsMode;
  autoConfidenceThresholdPercent: number;
  qaSampleRatePercent: number;
  systemPrompt: string | null;
  knowledgeRefs: KnowledgeRef[];
  aiDisclosureText: string;
  configVersion: number;
  updatedByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type AiSmsDraftStatus =
  | 'suggested' | 'pending_approval' | 'queued_auto' | 'queued_approved'
  | 'rejected' | 'blocked' | 'unavailable' | 'failed';

export interface AiSmsDraft {
  id: number | null;
  organizationId: number;
  leadId: number | null;
  mode: AiSmsMode;
  status: AiSmsDraftStatus;
  inboundText: string | null;
  draftText: string | null;
  intent: string | null;
  confidencePercent: number | null;
  knowledgeRefsUsed: string[];
  ungroundedRefs: string[];
  promptTrace: string | null;
  providerName: string | null;
  model: string | null;
  configVersion: number;
  autoThresholdPercent: number | null;
  gateCode: string | null;
  gateReason: string | null;
  parkReason: string | null;
  externalJobId: number | null;
  decidedByUserId: number | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface AiSmsQaSample {
  id: number | null;
  organizationId: number;
  draftId: number;
  leadId: number | null;
  sampleReason: string;
  status: 'pending' | 'reviewed';
  score: number | null;
  notes: string | null;
  reviewerUserId: number | null;
  reviewedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SequenceGoal {
  type: 'stage' | 'tag';
  value: string;
}

export interface Sequence {
  id: number | null;
  organizationId: number;
  name: string;
  description: string | null;
  status: 'active' | 'paused' | 'archived';
  exitOnReply: boolean;
  exitOnOptOut: boolean;
  exitDispositions: string[];
  goal: SequenceGoal | null;
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type SequenceStepType = 'sms' | 'email' | 'call_task';

export interface SequenceStep {
  id: number | null;
  organizationId: number;
  sequenceId: number;
  stepIndex: number;
  stepType: SequenceStepType;
  delayMinutes: number;
  config: Record<string, unknown>;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type SequenceEnrolmentStatus =
  | 'active' | 'completed' | 'exited' | 'blocked' | 'cancelled';

export interface SequenceEnrolment {
  id: number | null;
  organizationId: number;
  sequenceId: number;
  leadId: number;
  status: SequenceEnrolmentStatus;
  currentStepIndex: number;
  source: string;
  segmentId: number | null;
  exitReason: string | null;
  jobId: number | null;
  enrolledByUserId: number | null;
  enrolledAt: Date | null;
  nextStepAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface SequenceStepRun {
  id: number | null;
  organizationId: number;
  enrolmentId: number;
  sequenceId: number;
  leadId: number | null;
  stepIndex: number;
  stepType: string;
  status: 'queued' | 'sent_queued' | 'task_created' | 'blocked' | 'exited' | 'failed' | 'skipped';
  gateCode: string | null;
  gateReason: string | null;
  externalJobId: number | null;
  taskId: number | null;
  result: Record<string, unknown> | null;
  jobId: number | null;
  ranAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface InboxConversation {
  id: number | null;
  organizationId: number;
  leadId: number;
  assignedUserId: number | null;
  status: 'open' | 'closed';
  lastItemAt: Date | null;
  lastInboundAt: Date | null;
  lastOutboundAt: Date | null;
  lastChannel: string | null;
  lastPreview: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface InboxItem {
  id: number | null;
  organizationId: number;
  conversationId: number;
  leadId: number | null;
  channel: 'sms' | 'email' | 'call' | 'voicemail';
  direction: 'inbound' | 'outbound' | 'internal';
  sourceType: string;
  sourceId: string;
  subject: string | null;
  body: string | null;
  status: string | null;
  occurredAt: Date | null;
  readAt: Date | null;
  readByUserId: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface Workflow {
  id: number | null;
  organizationId: number;
  name: string;
  description: string | null;
  status: 'active' | 'paused' | 'archived';
  createdByUserId: number | null;
  archivedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type WorkflowVersionStatus = 'draft' | 'published' | 'superseded' | 'archived';

export interface WorkflowVersion {
  id: number | null;
  organizationId: number;
  workflowId: number;
  version: number;
  status: WorkflowVersionStatus;
  definition: Record<string, unknown>;
  notes: string | null;
  createdByUserId: number | null;
  publishedByUserId: number | null;
  publishedAt: Date | null;
  supersededAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type WorkflowRunStatus =
  | 'queued' | 'running' | 'awaiting_approval' | 'completed' | 'failed'
  | 'conditions_not_met' | 'dry_run_completed' | 'cancelled';

export interface WorkflowRun {
  id: number | null;
  organizationId: number;
  workflowId: number;
  workflowVersionId: number | null;
  version: number | null;
  leadId: number | null;
  triggerType: string;
  triggerContext: Record<string, unknown>;
  idempotencyKey: string;
  status: WorkflowRunStatus;
  dryRun: boolean;
  jobId: number | null;
  result: Record<string, unknown> | null;
  error: string | null;
  createdByUserId: number | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface WorkflowRunStep {
  id: number | null;
  organizationId: number;
  workflowRunId: number;
  stepIndex: number;
  actionType: string;
  status: 'planned' | 'running' | 'completed' | 'blocked' | 'failed'
    | 'awaiting_approval' | 'rejected' | 'skipped';
  approvalId: number | null;
  externalJobId: number | null;
  result: Record<string, unknown> | null;
  error: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface WorkflowApproval {
  id: number | null;
  organizationId: number;
  workflowRunId: number;
  workflowRunStepId: number | null;
  workflowId: number;
  actionType: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'execution_failed';
  requestedAt: Date | null;
  expiresAt: Date | null;
  decidedByUserId: number | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  externalJobId: number | null;
  executionResult: Record<string, unknown> | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Generic org-scoped CRUD core (hardcoded whitelist; bound values only)
// ---------------------------------------------------------------------------

/** Canonical UUID string (any version); inbound_calls.id is uuid. */
export function isUuidString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value.trim()
    )
  );
}

/** Tables whose primary key is a UUID string, not a serial integer. */
const UUID_ID_TABLES = new Set<string>(['inboundCalls']);

interface TableSpec {
  table: string;
  columns: Record<string, string>;
  jsonFields: Set<string>;
  dateFields: Set<string>;
  boolFields: Set<string>;
}

const snake = (field: string) =>
  field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function spec(
  table: string,
  fields: string[],
  opts: { json?: string[]; dates?: string[]; bools?: string[] } = {}
): TableSpec {
  const columns: Record<string, string> = {
    id: 'id',
    organizationId: 'organization_id',
  };
  for (const f of fields) columns[f] = snake(f);
  columns.createdAt = 'created_at';
  columns.updatedAt = 'updated_at';
  return {
    table,
    columns,
    jsonFields: new Set(opts.json ?? []),
    dateFields: new Set(['createdAt', 'updatedAt', ...(opts.dates ?? [])]),
    boolFields: new Set(opts.bools ?? []),
  };
}

const SPECS = {
  sophiaAgents: spec('sophia_agents',
    ['name', 'agentKey', 'tokenHash', 'status', 'capabilities', 'agentVersion',
     'lastHeartbeatAt', 'registeredAt', 'revokedAt', 'createdByUserId'],
    { json: ['capabilities'], dates: ['lastHeartbeatAt', 'registeredAt', 'revokedAt'] }),
  inboundRoutingConfigs: spec('inbound_routing_configs',
    ['calledNumberE164', 'name', 'greeting', 'menuOptions', 'businessHours',
     'timezone', 'routeToSophia', 'voicemailEnabled', 'voicemailPrompt',
     'afterHoursPrompt', 'isActive',
     'sipDestination', 'sipTrunkId', 'sipTrunkName', 'sipRingTimeoutSeconds',
     'sipFallbackMode', 'sipNoAnswerAction',
     'createdByUserId', 'archivedAt'],
    { json: ['menuOptions', 'businessHours'], dates: ['archivedAt'],
      bools: ['routeToSophia', 'voicemailEnabled', 'isActive'] }),
  inboundCalls: spec('inbound_calls',
    ['callControlId', 'callSessionId', 'callLegId', 'fromNumber', 'toNumber',
     'leadId', 'agentId', 'status', 'routingDecision', 'routingReason',
     'ivrChoice', 'disposition', 'summary', 'transcriptStatus',
     'durationSeconds', 'sophiaConfigVersion',
     'transport', 'sipDestination', 'sipTrunkId', 'agentOnlineAtRouting',
     'hangupCause', 'sipResponseCode',
     'startedAt', 'answeredAt', 'endedAt', 'sourceEventId'],
    { dates: ['startedAt', 'answeredAt', 'endedAt'] }),
  voicemailMessages: spec('voicemail_messages',
    ['inboundCallId', 'leadId', 'fromNumber', 'toNumber', 'telnyxRecordingId',
     'callControlId', 'durationSeconds', 'status', 'transcriptStatus',
     'transcriptText', 'transcriptProvider', 'taskId', 'notificationId',
     'receivedAt', 'listenedAt', 'listenedByUserId'],
    { dates: ['receivedAt', 'listenedAt'] }),
  callFollowupTasks: spec('call_followup_tasks',
    ['leadId', 'inboundCallId', 'voicemailId', 'title', 'description', 'status',
     'priority', 'dueAt', 'assignedUserId', 'completedAt', 'completedByUserId'],
    { dates: ['dueAt', 'completedAt'] }),
  callNotifications: spec('call_notifications',
    ['userId', 'type', 'title', 'message', 'status', 'relatedType', 'relatedId', 'readAt'],
    { dates: ['readAt'] }),
  agentCallSyncs: spec('agent_call_syncs',
    ['agentId', 'leadId', 'inboundCallId', 'idempotencyKey', 'externalCallId',
     'outcome', 'disposition', 'summary', 'transcript', 'durationSeconds',
     'recordingTelnyxId', 'recordingCallControlId', 'payloadHash',
     'sophiaConfigVersionId', 'sophiaConfigVersion', 'latencyMs', 'bargeInCount',
     'transport', 'sipDestination']),
  numberPools: spec('number_pools',
    ['name', 'purpose', 'rotationStrategy', 'localPresence', 'dailyCapPerNumber',
     'isActive', 'lastSelectedMemberId', 'createdByUserId', 'archivedAt'],
    { dates: ['archivedAt'], bools: ['localPresence', 'isActive'] }),
  numberPoolMembers: spec('number_pool_members',
    ['poolId', 'senderIdentityId', 'phoneE164', 'status', 'reputationStatus',
     'reputationSource', 'reputationNote', 'attestedBy', 'attestedAt', 'dailyCap',
     'selectionsToday', 'selectionsDate', 'totalSelections', 'lastSelectedAt',
     'quarantinedAt', 'quarantineReason', 'pausedAt'],
    { dates: ['attestedAt', 'lastSelectedAt', 'quarantinedAt', 'pausedAt'] }),
  numberReputationEvents: spec('number_reputation_events',
    ['poolMemberId', 'phoneE164', 'signal', 'source', 'detail',
     'recordedByUserId', 'recordedByLabel']),
  dialerSessions: spec('dialer_sessions',
    ['name', 'status', 'audienceType', 'segmentId', 'leadIds', 'poolId',
     'concurrencyCap', 'agentReady', 'createdByUserId', 'startedAt', 'pausedAt',
     'completedAt', 'cancelledAt'],
    { json: ['leadIds'], dates: ['startedAt', 'pausedAt', 'completedAt', 'cancelledAt'],
      bools: ['agentReady'] }),
  dialerQueueItems: spec('dialer_queue_items',
    ['sessionId', 'leadId', 'phoneE164', 'status', 'blockCode', 'blockReason',
     'jobId', 'poolMemberId', 'fromNumber', 'disposition', 'dispositionNote',
     'amdResult', 'sophiaConfigVersion', 'providerCallId', 'attempts', 'queuedAt', 'dialedAt',
     'answeredAt', 'completedAt', 'idempotencyKey'],
    { dates: ['queuedAt', 'dialedAt', 'answeredAt', 'completedAt'] }),
  callDispositionRecords: spec('call_disposition_records',
    ['leadId', 'inboundCallId', 'dialerItemId', 'disposition', 'note',
     'recordedByUserId', 'recordedByLabel']),
  trackedLinks: spec('tracked_links',
    ['code', 'destinationUrl', 'channel', 'campaignId', 'leadId', 'label',
     'status', 'expiresAt', 'createdByUserId'],
    { dates: ['expiresAt'] }),
  linkClickEvents: spec('link_click_events',
    ['trackedLinkId', 'leadId', 'campaignId', 'channel', 'userAgent', 'referer',
     'ipHash', 'isBot', 'botReason', 'isPrefetch', 'clickedAt'],
    { dates: ['clickedAt'], bools: ['isBot', 'isPrefetch'] }),
  conversationSlaPolicies: spec('conversation_sla_policies',
    ['name', 'channel', 'firstResponseMinutes', 'escalationAfterMinutes',
     'isActive', 'isDefault', 'createdByUserId', 'archivedAt'],
    { dates: ['archivedAt'], bools: ['isActive', 'isDefault'] }),
  conversationSlaTimers: spec('conversation_sla_timers',
    ['conversationKey', 'leadId', 'channel', 'policyId', 'assignedUserId',
     'status', 'startedAt', 'dueAt', 'lastInboundAt', 'firstResponseAt',
     'respondedByUserId', 'breachedAt', 'escalatedAt', 'escalationLevel',
     'closedAt'],
    { dates: ['startedAt', 'dueAt', 'lastInboundAt', 'firstResponseAt',
              'breachedAt', 'escalatedAt', 'closedAt'] }),
  sophiaConfigVersions: spec('sophia_config_versions',
    ['version', 'status', 'prompt', 'voice', 'knowledgeRefs', 'tools',
     'disclosureScript', 'disclosureRequired', 'amdPolicy',
     'voicemailDropScript', 'evalGateRequired', 'evalPassThresholdPercent',
     'notes', 'createdByUserId', 'publishedByUserId', 'publishedAt',
     'supersededAt'],
    { json: ['knowledgeRefs', 'tools'], dates: ['publishedAt', 'supersededAt'],
      bools: ['disclosureRequired', 'evalGateRequired'] }),
  sophiaEvalCases: spec('sophia_eval_cases',
    ['name', 'input', 'expected', 'isActive', 'createdByUserId', 'archivedAt'],
    { json: ['expected'], dates: ['archivedAt'], bools: ['isActive'] }),
  sophiaEvalRuns: spec('sophia_eval_runs',
    ['configVersionId', 'configVersion', 'status', 'providerName', 'totalCases',
     'passedCases', 'scorePercent', 'latencyMs', 'bargeInCount', 'error',
     'createdByUserId', 'startedAt', 'completedAt'],
    { dates: ['startedAt', 'completedAt'] }),
  sophiaEvalCaseResults: spec('sophia_eval_case_results',
    ['evalRunId', 'evalCaseId', 'caseName', 'status', 'responseText', 'checks',
     'latencyMs', 'bargeMetrics', 'error'],
    { json: ['checks', 'bargeMetrics'] }),
  callDisclosureLogs: spec('call_disclosure_logs',
    ['callRefType', 'callRefId', 'leadId', 'disclosed', 'disclosedAt',
     'scriptVersion', 'scriptText', 'required', 'source', 'notes'],
    { dates: ['disclosedAt'], bools: ['disclosed', 'required'] }),
  amdDecisions: spec('amd_decisions',
    ['dialerItemId', 'leadId', 'providerCallId', 'amdResult', 'policy',
     'actionTaken', 'voicemailDropStatus', 'configVersion', 'detail']),
  humanHandoffRequests: spec('human_handoff_requests',
    ['leadId', 'inboundCallId', 'dialerItemId', 'conversationKey', 'reason',
     'priority', 'status', 'requestedByLabel', 'assignedUserId',
     'acceptedByUserId', 'acceptedAt', 'outcome', 'completedAt'],
    { dates: ['acceptedAt', 'completedAt'] }),
  qaReviews: spec('qa_reviews',
    ['callRefType', 'callRefId', 'leadId', 'configVersion', 'sampleReason',
     'status', 'reviewerUserId', 'rubric', 'overallScore', 'notes', 'reviewedAt'],
    { json: ['rubric'], dates: ['reviewedAt'] }),
  serverAgents: spec('server_agents',
    ['name', 'agentKey', 'description', 'status', 'allowedTools', 'maxSteps',
     'createdByUserId', 'archivedAt'],
    { json: ['allowedTools'], dates: ['archivedAt'] }),
  agentRuns: spec('agent_runs',
    ['serverAgentId', 'status', 'input', 'currentStep', 'jobId',
     'idempotencyKey', 'result', 'error', 'createdByUserId', 'startedAt',
     'completedAt'],
    { json: ['input', 'result'], dates: ['startedAt', 'completedAt'] }),
  agentRunSteps: spec('agent_run_steps',
    ['agentRunId', 'stepIndex', 'tool', 'args', 'status', 'approvalId',
     'externalJobId', 'result', 'error', 'attempts', 'startedAt', 'completedAt'],
    { json: ['args', 'result'], dates: ['startedAt', 'completedAt'] }),
  agentApprovalRequests: spec('agent_approval_requests',
    ['agentRunId', 'agentRunStepId', 'serverAgentId', 'tool', 'actionType',
     'payload', 'status', 'requestedAt', 'expiresAt', 'decidedByUserId',
     'decidedAt', 'decisionNote', 'externalJobId', 'executionResult'],
    { json: ['payload', 'executionResult'], dates: ['requestedAt', 'expiresAt', 'decidedAt'] }),
  aiSmsSettings: spec('ai_sms_settings',
    ['mode', 'autoConfidenceThresholdPercent', 'qaSampleRatePercent',
     'systemPrompt', 'knowledgeRefs', 'aiDisclosureText', 'configVersion',
     'updatedByUserId'],
    { json: ['knowledgeRefs'] }),
  aiSmsDrafts: spec('ai_sms_drafts',
    ['leadId', 'mode', 'status', 'inboundText', 'draftText', 'intent',
     'confidencePercent', 'knowledgeRefsUsed', 'ungroundedRefs', 'promptTrace',
     'providerName', 'model', 'configVersion', 'autoThresholdPercent',
     'gateCode', 'gateReason', 'parkReason', 'externalJobId',
     'decidedByUserId', 'decidedAt', 'decisionNote', 'createdByUserId'],
    { json: ['knowledgeRefsUsed', 'ungroundedRefs'], dates: ['decidedAt'] }),
  aiSmsQaSamples: spec('ai_sms_qa_samples',
    ['draftId', 'leadId', 'sampleReason', 'status', 'score', 'notes',
     'reviewerUserId', 'reviewedAt'],
    { dates: ['reviewedAt'] }),
  sequences: spec('sequences',
    ['name', 'description', 'status', 'exitOnReply', 'exitOnOptOut',
     'exitDispositions', 'goal', 'createdByUserId', 'archivedAt'],
    { json: ['exitDispositions', 'goal'], dates: ['archivedAt'],
      bools: ['exitOnReply', 'exitOnOptOut'] }),
  sequenceSteps: spec('sequence_steps',
    ['sequenceId', 'stepIndex', 'stepType', 'delayMinutes', 'config'],
    { json: ['config'] }),
  sequenceEnrolments: spec('sequence_enrolments',
    ['sequenceId', 'leadId', 'status', 'currentStepIndex', 'source',
     'segmentId', 'exitReason', 'jobId', 'enrolledByUserId', 'enrolledAt',
     'nextStepAt', 'completedAt'],
    { dates: ['enrolledAt', 'nextStepAt', 'completedAt'] }),
  sequenceStepRuns: spec('sequence_step_runs',
    ['enrolmentId', 'sequenceId', 'leadId', 'stepIndex', 'stepType', 'status',
     'gateCode', 'gateReason', 'externalJobId', 'taskId', 'result', 'jobId',
     'ranAt'],
    { json: ['result'], dates: ['ranAt'] }),
  inboxConversations: spec('inbox_conversations',
    ['leadId', 'assignedUserId', 'status', 'lastItemAt', 'lastInboundAt',
     'lastOutboundAt', 'lastChannel', 'lastPreview'],
    { dates: ['lastItemAt', 'lastInboundAt', 'lastOutboundAt'] }),
  inboxItems: spec('inbox_items',
    ['conversationId', 'leadId', 'channel', 'direction', 'sourceType',
     'sourceId', 'subject', 'body', 'status', 'occurredAt', 'readAt',
     'readByUserId'],
    { dates: ['occurredAt', 'readAt'] }),
  workflows: spec('workflows',
    ['name', 'description', 'status', 'createdByUserId', 'archivedAt'],
    { dates: ['archivedAt'] }),
  workflowVersions: spec('workflow_versions',
    ['workflowId', 'version', 'status', 'definition', 'notes',
     'createdByUserId', 'publishedByUserId', 'publishedAt', 'supersededAt'],
    { json: ['definition'], dates: ['publishedAt', 'supersededAt'] }),
  workflowRuns: spec('workflow_runs',
    ['workflowId', 'workflowVersionId', 'version', 'leadId', 'triggerType',
     'triggerContext', 'idempotencyKey', 'status', 'dryRun', 'jobId',
     'result', 'error', 'createdByUserId', 'startedAt', 'completedAt'],
    { json: ['triggerContext', 'result'], dates: ['startedAt', 'completedAt'],
      bools: ['dryRun'] }),
  workflowRunSteps: spec('workflow_run_steps',
    ['workflowRunId', 'stepIndex', 'actionType', 'status', 'approvalId',
     'externalJobId', 'result', 'error', 'startedAt', 'completedAt'],
    { json: ['result'], dates: ['startedAt', 'completedAt'] }),
  workflowApprovals: spec('workflow_approvals',
    ['workflowRunId', 'workflowRunStepId', 'workflowId', 'actionType',
     'payload', 'status', 'requestedAt', 'expiresAt', 'decidedByUserId',
     'decidedAt', 'decisionNote', 'externalJobId', 'executionResult'],
    { json: ['payload', 'executionResult'],
      dates: ['requestedAt', 'expiresAt', 'decidedAt'] }),
} as const;

type TableName = keyof typeof SPECS;

const memory: Record<TableName, any[]> = {
  sophiaAgents: [], inboundRoutingConfigs: [], inboundCalls: [],
  voicemailMessages: [], callFollowupTasks: [], callNotifications: [],
  agentCallSyncs: [], numberPools: [], numberPoolMembers: [],
  numberReputationEvents: [], dialerSessions: [], dialerQueueItems: [],
  callDispositionRecords: [],
  trackedLinks: [],
  linkClickEvents: [],
  conversationSlaPolicies: [],
  conversationSlaTimers: [],
  sophiaConfigVersions: [],
  sophiaEvalCases: [],
  sophiaEvalRuns: [],
  sophiaEvalCaseResults: [],
  callDisclosureLogs: [],
  amdDecisions: [],
  humanHandoffRequests: [],
  qaReviews: [],
  serverAgents: [],
  agentRuns: [],
  agentRunSteps: [],
  agentApprovalRequests: [],
  aiSmsSettings: [],
  aiSmsDrafts: [],
  aiSmsQaSamples: [],
  sequences: [],
  sequenceSteps: [],
  sequenceEnrolments: [],
  sequenceStepRuns: [],
  inboxConversations: [],
  inboxItems: [],
  workflows: [],
  workflowVersions: [],
  workflowRuns: [],
  workflowRunSteps: [],
  workflowApprovals: [],
};
const memorySeq: Record<TableName, number> = {
  sophiaAgents: 1, inboundRoutingConfigs: 1, inboundCalls: 1,
  voicemailMessages: 1, callFollowupTasks: 1, callNotifications: 1,
  agentCallSyncs: 1, numberPools: 1, numberPoolMembers: 1,
  numberReputationEvents: 1, dialerSessions: 1, dialerQueueItems: 1,
  callDispositionRecords: 1,
  trackedLinks: 1,
  linkClickEvents: 1,
  conversationSlaPolicies: 1,
  conversationSlaTimers: 1,
  sophiaConfigVersions: 1,
  sophiaEvalCases: 1,
  sophiaEvalRuns: 1,
  sophiaEvalCaseResults: 1,
  callDisclosureLogs: 1,
  amdDecisions: 1,
  humanHandoffRequests: 1,
  qaReviews: 1,
  serverAgents: 1,
  agentRuns: 1,
  agentRunSteps: 1,
  agentApprovalRequests: 1,
  aiSmsSettings: 1,
  aiSmsDrafts: 1,
  aiSmsQaSamples: 1,
  sequences: 1,
  sequenceSteps: 1,
  sequenceEnrolments: 1,
  sequenceStepRuns: 1,
  inboxConversations: 1,
  inboxItems: 1,
  workflows: 1,
  workflowVersions: 1,
  workflowRuns: 1,
  workflowRunSteps: 1,
  workflowApprovals: 1,
};

export function __resetMemoryCallingForTest() {
  for (const table of Object.keys(memory) as TableName[]) {
    memory[table] = [];
    memorySeq[table] = 1;
  }
}

function rethrow(err: any): never {
  if (isMissingTableOrColumnError(err)) {
    throw new CallingStoreUnavailableError();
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
    else if (field === 'id' && UUID_ID_TABLES.has(table)) v = v == null ? null : String(v);
    else if (field === 'inboundCallId') v = v == null ? null : String(v);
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
  return v == null ? v : JSON.parse(JSON.stringify(v));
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
  organizationId: number | null,
  where: Record<string, unknown> = {}
): Promise<T[]> {
  const s = SPECS[table];
  if (isDbConfigured && db) {
    try {
      const clauses: any[] = [];
      if (organizationId != null) clauses.push(sql`"organization_id" = ${organizationId}`);
      for (const [field, value] of Object.entries(where)) {
        clauses.push(sql`${sql.raw(`"${s.columns[field]}"`)} = ${param(table, field, value)}`);
      }
      const whereSql = clauses.length
        ? sql` WHERE ${sql.join(clauses, sql` AND `)}`
        : sql``;
      const res: any = await db.execute(
        sql`SELECT * FROM ${sql.raw(`"${s.table}"`)}${whereSql} ORDER BY "id" ASC`
      );
      return (res.rows || res).map((r: any) => mapRow(table, r));
    } catch (err: any) {
      rethrow(err);
    }
  }
  return memory[table]
    .filter(
      (r) =>
        (organizationId == null || r.organizationId === organizationId) &&
        Object.entries(where).every(([f, v]) => r[f] === v)
    )
    .sort((a, b) =>
      typeof a.id === 'number' && typeof b.id === 'number'
        ? a.id - b.id
        : String(a.id).localeCompare(String(b.id))
    )
    .map(memoryClone);
}

async function getRow<T>(table: TableName, organizationId: number, id: number | string): Promise<T | null> {
  const rows = await listRows<T>(table, organizationId, { id });
  return rows[0] ?? null;
}

async function insertRow<T extends { id: number | string | null; organizationId: number }>(
  table: TableName,
  record: T,
  opts: { conflictFields?: string[]; conflictMode?: 'nothing' | 'update' } = {}
): Promise<T | null> {
  const s = SPECS[table];
  const now = new Date();
  const normalized: any = { ...record, createdAt: (record as any).createdAt ?? now, updatedAt: now };
  // UUID-keyed tables: generate the id app-side so inserts work even
  // on a legacy table whose uuid column has no database default.
  if (UUID_ID_TABLES.has(table) && normalized.id == null) {
    normalized.id = randomUUID();
  }
  const fields = Object.keys(s.columns).filter(
    (f) =>
      (f !== 'id' || UUID_ID_TABLES.has(table)) && normalized[f] !== undefined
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
  const saved = { ...normalized, id: normalized.id ?? memorySeq[table]++ };
  memory[table].push(saved);
  return memoryClone(saved);
}

async function updateRow<T>(
  table: TableName,
  organizationId: number,
  id: number | string,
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
      sets.push(sql`"updated_at" = now()`);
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
  const row = memory[table].find((r) => r.id === id && r.organizationId === organizationId);
  if (!row) return null;
  for (const f of fields) {
    row[f] = patch[f] instanceof Date ? new Date(patch[f] as Date) : clone(patch[f]);
  }
  row.updatedAt = new Date();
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
      !(r.organizationId === organizationId &&
        Object.entries(where).every(([f, v]) => r[f] === v))
  );
  // Memory mirror of ON DELETE CASCADE for pool members / dialer items.
  if (table === 'numberPools' && where.id != null) {
    memory.numberPoolMembers = memory.numberPoolMembers.filter(
      (m) => !(m.organizationId === organizationId && m.poolId === Number(where.id))
    );
  }
  if (table === 'dialerSessions' && where.id != null) {
    memory.dialerQueueItems = memory.dialerQueueItems.filter(
      (m) => !(m.organizationId === organizationId && m.sessionId === Number(where.id))
    );
  }
  return before - memory[table].length;
}

// ---------------------------------------------------------------------------
// Typed accessors (all org-scoped unless named *ServiceLookup)
// ---------------------------------------------------------------------------

export const listSophiaAgents = (org: number) => listRows<SophiaAgent>('sophiaAgents', org);
export const getSophiaAgent = (org: number, id: number) => getRow<SophiaAgent>('sophiaAgents', org, id);
export const insertSophiaAgent = (r: SophiaAgent) =>
  insertRow('sophiaAgents', r, { conflictFields: ['organizationId', 'agentKey'], conflictMode: 'nothing' });
export const updateSophiaAgent = (org: number, id: number, patch: Partial<SophiaAgent>) =>
  updateRow<SophiaAgent>('sophiaAgents', org, id, patch as any);
/** Service-context only: agent auth resolves the org from the token. */
export const findSophiaAgentsByKeyServiceLookup = (agentKey: string) =>
  listRows<SophiaAgent>('sophiaAgents', null, { agentKey });

export const listInboundRoutingConfigs = (org: number) =>
  listRows<InboundRoutingConfig>('inboundRoutingConfigs', org);
export const getInboundRoutingConfig = (org: number, id: number) =>
  getRow<InboundRoutingConfig>('inboundRoutingConfigs', org, id);
export const insertInboundRoutingConfig = (r: InboundRoutingConfig) =>
  insertRow('inboundRoutingConfigs', r);
export const updateInboundRoutingConfig = (org: number, id: number, patch: Partial<InboundRoutingConfig>) =>
  updateRow<InboundRoutingConfig>('inboundRoutingConfigs', org, id, patch as any);

export const listInboundCalls = (org: number) => listRows<InboundCall>('inboundCalls', org);
export const getInboundCall = (org: number, id: string) => getRow<InboundCall>('inboundCalls', org, id);
export const insertInboundCall = (r: InboundCall) =>
  insertRow('inboundCalls', r, { conflictFields: ['organizationId', 'callControlId'], conflictMode: 'nothing' });
export const updateInboundCall = (org: number, id: string, patch: Partial<InboundCall>) =>
  updateRow<InboundCall>('inboundCalls', org, id, patch as any);
/** Service-context only: verified Telnyx webhook follow-up events. */
export const findInboundCallsByCallControlIdServiceLookup = (callControlId: string) =>
  listRows<InboundCall>('inboundCalls', null, { callControlId });

export const listVoicemailMessages = (org: number) =>
  listRows<VoicemailMessage>('voicemailMessages', org);
export const getVoicemailMessage = (org: number, id: number) =>
  getRow<VoicemailMessage>('voicemailMessages', org, id);
export const insertVoicemailMessage = (r: VoicemailMessage) => insertRow('voicemailMessages', r);
export const updateVoicemailMessage = (org: number, id: number, patch: Partial<VoicemailMessage>) =>
  updateRow<VoicemailMessage>('voicemailMessages', org, id, patch as any);

export const listCallFollowupTasks = (org: number) =>
  listRows<CallFollowupTask>('callFollowupTasks', org);
export const getCallFollowupTask = (org: number, id: number) =>
  getRow<CallFollowupTask>('callFollowupTasks', org, id);
export const insertCallFollowupTask = (r: CallFollowupTask) => insertRow('callFollowupTasks', r);
export const updateCallFollowupTask = (org: number, id: number, patch: Partial<CallFollowupTask>) =>
  updateRow<CallFollowupTask>('callFollowupTasks', org, id, patch as any);

export const listCallNotifications = (org: number) =>
  listRows<CallNotification>('callNotifications', org);
export const insertCallNotification = (r: CallNotification) => insertRow('callNotifications', r);
export const updateCallNotification = (org: number, id: number, patch: Partial<CallNotification>) =>
  updateRow<CallNotification>('callNotifications', org, id, patch as any);

export const listAgentCallSyncs = (org: number) => listRows<AgentCallSync>('agentCallSyncs', org);
export const insertAgentCallSync = (r: AgentCallSync) =>
  insertRow('agentCallSyncs', r, { conflictFields: ['organizationId', 'idempotencyKey'], conflictMode: 'nothing' });

export const listNumberPools = (org: number) => listRows<NumberPool>('numberPools', org);
export const getNumberPool = (org: number, id: number) => getRow<NumberPool>('numberPools', org, id);
export const insertNumberPool = (r: NumberPool) => insertRow('numberPools', r);
export const updateNumberPool = (org: number, id: number, patch: Partial<NumberPool>) =>
  updateRow<NumberPool>('numberPools', org, id, patch as any);
export const deleteNumberPool = (org: number, id: number) => deleteRows('numberPools', org, { id });

export const listNumberPoolMembers = (org: number, poolId?: number) =>
  listRows<NumberPoolMember>('numberPoolMembers', org, poolId != null ? { poolId } : {});
export const getNumberPoolMember = (org: number, id: number) =>
  getRow<NumberPoolMember>('numberPoolMembers', org, id);
export const insertNumberPoolMember = (r: NumberPoolMember) =>
  insertRow('numberPoolMembers', r, {
    conflictFields: ['organizationId', 'poolId', 'phoneE164'], conflictMode: 'nothing',
  });
export const updateNumberPoolMember = (org: number, id: number, patch: Partial<NumberPoolMember>) =>
  updateRow<NumberPoolMember>('numberPoolMembers', org, id, patch as any);
export const deleteNumberPoolMember = (org: number, id: number) =>
  deleteRows('numberPoolMembers', org, { id });

export const listNumberReputationEvents = (org: number, poolMemberId?: number) =>
  listRows<NumberReputationEvent>('numberReputationEvents', org,
    poolMemberId != null ? { poolMemberId } : {});
export const insertNumberReputationEvent = (r: NumberReputationEvent) =>
  insertRow('numberReputationEvents', r);

export const listDialerSessions = (org: number) => listRows<DialerSession>('dialerSessions', org);
export const getDialerSession = (org: number, id: number) =>
  getRow<DialerSession>('dialerSessions', org, id);
export const insertDialerSession = (r: DialerSession) => insertRow('dialerSessions', r);
export const updateDialerSession = (org: number, id: number, patch: Partial<DialerSession>) =>
  updateRow<DialerSession>('dialerSessions', org, id, patch as any);

export const listDialerQueueItems = (org: number, sessionId?: number) =>
  listRows<DialerQueueItem>('dialerQueueItems', org, sessionId != null ? { sessionId } : {});
export const getDialerQueueItem = (org: number, id: number) =>
  getRow<DialerQueueItem>('dialerQueueItems', org, id);
export const insertDialerQueueItem = (r: DialerQueueItem) =>
  insertRow('dialerQueueItems', r, {
    conflictFields: ['organizationId', 'idempotencyKey'], conflictMode: 'nothing',
  });
export const updateDialerQueueItem = (org: number, id: number, patch: Partial<DialerQueueItem>) =>
  updateRow<DialerQueueItem>('dialerQueueItems', org, id, patch as any);

/** Service-context only: verified AMD webhook lookup by provider call id. */
export const findDialerItemsByProviderCallIdServiceLookup = (providerCallId: string) =>
  listRows<DialerQueueItem>('dialerQueueItems', null, { providerCallId });

export const listCallDispositionRecords = (org: number) =>
  listRows<CallDispositionRecord>('callDispositionRecords', org);
export const insertCallDispositionRecord = (r: CallDispositionRecord) =>
  insertRow('callDispositionRecords', r);

/**
 * Resolve the owning org for a called (inbound) number, service-context
 * only (verified Telnyx webhook). Sources, in order: an active inbound
 * routing config for the number; a voice/both org_sender_assignment
 * bound to a sender identity with that number (DB only — the memory
 * mirrors for those tables are org-scoped); a number-pool member; the
 * explicit env bootstrap number for org 1 (same opt-in as the sender
 * registry bootstrap). Returns null when nothing matches — the caller
 * must not guess a tenant.
 */
export async function resolveOrganizationByCalledNumber(
  calledNumber: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ organizationId: number; source: string } | null> {
  const e164 = normalizeE164(calledNumber || '');
  if (!e164) return null;

  const configs = await listRows<InboundRoutingConfig>(
    'inboundRoutingConfigs', null, { calledNumberE164: e164 }
  ).catch(() => [] as InboundRoutingConfig[]);
  const active = configs.find((c) => c.isActive && !c.archivedAt);
  if (active) return { organizationId: active.organizationId, source: 'routing_config' };

  if (isDbConfigured && db) {
    try {
      const res: any = await db.execute(sql`
        SELECT a.organization_id AS organization_id
        FROM org_sender_assignments a
        JOIN sender_identities s ON s.id = a.sender_identity_id
        WHERE s.phone_e164 = ${e164}
          AND a.channel IN ('voice', 'both')
          AND a.archived_at IS NULL
        ORDER BY a.is_default DESC, a.id ASC
        LIMIT 1`);
      const row = (res.rows || res)[0];
      if (row) {
        return { organizationId: Number(row.organization_id), source: 'org_sender_assignment' };
      }
    } catch (err: any) {
      if (!isMissingTableOrColumnError(err)) {
        console.warn('[calling] called-number sender lookup failed:', err?.message || err);
      }
    }
  }

  const members = await listRows<NumberPoolMember>(
    'numberPoolMembers', null, { phoneE164: e164 }
  ).catch(() => [] as NumberPoolMember[]);
  if (members[0]) return { organizationId: members[0].organizationId, source: 'number_pool' };

  if (normalizeE164(env.TELNYX_FROM_NUMBER) === e164 && env.TELNYX_MESSAGING_PROFILE_ID) {
    return { organizationId: 1, source: 'env_bootstrap' };
  }
  return null;
}

/**
 * Service-context only (verified Telnyx webhook): resolve the owning
 * org from the SIP destination a trunk leg was delivered to, matched
 * exactly against an active routing config's sip_destination. Used
 * when the called number alone does not resolve, and cross-checked
 * against the called-number org when both resolve (a mismatch is
 * never guessed through). Returns null when nothing matches.
 */
export async function resolveOrganizationBySipDestination(
  sipDestination: string | null | undefined
): Promise<{ organizationId: number; source: string } | null> {
  const destination = String(sipDestination || '').trim();
  if (!destination) return null;
  const configs = await listRows<InboundRoutingConfig>(
    'inboundRoutingConfigs', null, { sipDestination: destination }
  ).catch(() => [] as InboundRoutingConfig[]);
  const active = configs.find((c) => c.isActive && !c.archivedAt);
  return active
    ? { organizationId: active.organizationId, source: 'sip_destination' }
    : null;
}

// ---------------------------------------------------------------------------
// Batch B typed accessors (MCA-040/041/042/043; org-scoped unless named
// *ServiceLookup — link-code resolution and the SLA cron sweep only)
// ---------------------------------------------------------------------------

export const listTrackedLinks = (org: number) => listRows<TrackedLink>('trackedLinks', org);
export const getTrackedLink = (org: number, id: number) => getRow<TrackedLink>('trackedLinks', org, id);
export const insertTrackedLink = (r: TrackedLink) =>
  insertRow('trackedLinks', r, { conflictFields: ['code'], conflictMode: 'nothing' });
export const updateTrackedLink = (org: number, id: number, patch: Partial<TrackedLink>) =>
  updateRow<TrackedLink>('trackedLinks', org, id, patch as any);
/** Service-context only: public /l/{code} resolution; org comes from the row. */
export const findTrackedLinkByCodeServiceLookup = async (code: string) =>
  (await listRows<TrackedLink>('trackedLinks', null, { code }))[0] ?? null;

export const listLinkClickEvents = (org: number, trackedLinkId?: number) =>
  listRows<LinkClickEvent>('linkClickEvents', org,
    trackedLinkId != null ? { trackedLinkId } : {});
export const insertLinkClickEvent = (r: LinkClickEvent) => insertRow('linkClickEvents', r);

export const listConversationSlaPolicies = (org: number) =>
  listRows<ConversationSlaPolicy>('conversationSlaPolicies', org);
export const getConversationSlaPolicy = (org: number, id: number) =>
  getRow<ConversationSlaPolicy>('conversationSlaPolicies', org, id);
export const insertConversationSlaPolicy = (r: ConversationSlaPolicy) =>
  insertRow('conversationSlaPolicies', r);
export const updateConversationSlaPolicy = (org: number, id: number, patch: Partial<ConversationSlaPolicy>) =>
  updateRow<ConversationSlaPolicy>('conversationSlaPolicies', org, id, patch as any);

export const listConversationSlaTimers = (org: number) =>
  listRows<ConversationSlaTimer>('conversationSlaTimers', org);
export const getConversationSlaTimer = (org: number, id: number) =>
  getRow<ConversationSlaTimer>('conversationSlaTimers', org, id);
export const insertConversationSlaTimer = (r: ConversationSlaTimer) =>
  insertRow('conversationSlaTimers', r, {
    conflictFields: ['organizationId', 'conversationKey'], conflictMode: 'nothing',
  });
export const updateConversationSlaTimer = (org: number, id: number, patch: Partial<ConversationSlaTimer>) =>
  updateRow<ConversationSlaTimer>('conversationSlaTimers', org, id, patch as any);
/** Service-context only: cron breach/escalation sweep across orgs. */
export const listConversationSlaTimersByStatusServiceLookup = (status: string) =>
  listRows<ConversationSlaTimer>('conversationSlaTimers', null, { status });

export const listSophiaConfigVersions = (org: number) =>
  listRows<SophiaConfigVersion>('sophiaConfigVersions', org);
export const getSophiaConfigVersion = (org: number, id: number) =>
  getRow<SophiaConfigVersion>('sophiaConfigVersions', org, id);
export const insertSophiaConfigVersion = (r: SophiaConfigVersion) =>
  insertRow('sophiaConfigVersions', r, {
    conflictFields: ['organizationId', 'version'], conflictMode: 'nothing',
  });
export const updateSophiaConfigVersion = (org: number, id: number, patch: Partial<SophiaConfigVersion>) =>
  updateRow<SophiaConfigVersion>('sophiaConfigVersions', org, id, patch as any);

export const listSophiaEvalCases = (org: number) =>
  listRows<SophiaEvalCase>('sophiaEvalCases', org);
export const getSophiaEvalCase = (org: number, id: number) =>
  getRow<SophiaEvalCase>('sophiaEvalCases', org, id);
export const insertSophiaEvalCase = (r: SophiaEvalCase) => insertRow('sophiaEvalCases', r);
export const updateSophiaEvalCase = (org: number, id: number, patch: Partial<SophiaEvalCase>) =>
  updateRow<SophiaEvalCase>('sophiaEvalCases', org, id, patch as any);

export const listSophiaEvalRuns = (org: number, configVersionId?: number) =>
  listRows<SophiaEvalRun>('sophiaEvalRuns', org,
    configVersionId != null ? { configVersionId } : {});
export const getSophiaEvalRun = (org: number, id: number) =>
  getRow<SophiaEvalRun>('sophiaEvalRuns', org, id);
export const insertSophiaEvalRun = (r: SophiaEvalRun) => insertRow('sophiaEvalRuns', r);
export const updateSophiaEvalRun = (org: number, id: number, patch: Partial<SophiaEvalRun>) =>
  updateRow<SophiaEvalRun>('sophiaEvalRuns', org, id, patch as any);

export const listSophiaEvalCaseResults = (org: number, evalRunId: number) =>
  listRows<SophiaEvalCaseResult>('sophiaEvalCaseResults', org, { evalRunId });
export const insertSophiaEvalCaseResult = (r: SophiaEvalCaseResult) =>
  insertRow('sophiaEvalCaseResults', r);

export const listCallDisclosureLogs = (org: number) =>
  listRows<CallDisclosureLog>('callDisclosureLogs', org);
export const insertCallDisclosureLog = (r: CallDisclosureLog) =>
  insertRow('callDisclosureLogs', r, {
    conflictFields: ['organizationId', 'callRefType', 'callRefId'],
    conflictMode: 'update',
  });

export const listAmdDecisions = (org: number) => listRows<AmdDecision>('amdDecisions', org);
export const insertAmdDecision = (r: AmdDecision) => insertRow('amdDecisions', r);

export const listHumanHandoffRequests = (org: number) =>
  listRows<HumanHandoffRequest>('humanHandoffRequests', org);
export const getHumanHandoffRequest = (org: number, id: number) =>
  getRow<HumanHandoffRequest>('humanHandoffRequests', org, id);
export const insertHumanHandoffRequest = (r: HumanHandoffRequest) =>
  insertRow('humanHandoffRequests', r);
export const updateHumanHandoffRequest = (org: number, id: number, patch: Partial<HumanHandoffRequest>) =>
  updateRow<HumanHandoffRequest>('humanHandoffRequests', org, id, patch as any);

export const listQaReviews = (org: number) => listRows<QaReview>('qaReviews', org);
export const getQaReview = (org: number, id: number) => getRow<QaReview>('qaReviews', org, id);
export const insertQaReview = (r: QaReview) =>
  insertRow('qaReviews', r, {
    conflictFields: ['organizationId', 'callRefType', 'callRefId'],
    conflictMode: 'nothing',
  });
export const updateQaReview = (org: number, id: number, patch: Partial<QaReview>) =>
  updateRow<QaReview>('qaReviews', org, id, patch as any);

export const listServerAgents = (org: number) => listRows<ServerAgent>('serverAgents', org);
export const getServerAgent = (org: number, id: number) =>
  getRow<ServerAgent>('serverAgents', org, id);
export const insertServerAgent = (r: ServerAgent) =>
  insertRow('serverAgents', r, {
    conflictFields: ['organizationId', 'agentKey'], conflictMode: 'nothing',
  });
export const updateServerAgent = (org: number, id: number, patch: Partial<ServerAgent>) =>
  updateRow<ServerAgent>('serverAgents', org, id, patch as any);

export const listAgentRuns = (org: number) => listRows<AgentRun>('agentRuns', org);
export const getAgentRun = (org: number, id: number) => getRow<AgentRun>('agentRuns', org, id);
export const insertAgentRun = (r: AgentRun) =>
  insertRow('agentRuns', r, {
    conflictFields: ['organizationId', 'idempotencyKey'], conflictMode: 'nothing',
  });
export const updateAgentRun = (org: number, id: number, patch: Partial<AgentRun>) =>
  updateRow<AgentRun>('agentRuns', org, id, patch as any);

export const listAgentRunSteps = (org: number, agentRunId?: number) =>
  listRows<AgentRunStep>('agentRunSteps', org,
    agentRunId != null ? { agentRunId } : {});
export const getAgentRunStep = (org: number, id: number) =>
  getRow<AgentRunStep>('agentRunSteps', org, id);
export const insertAgentRunStep = (r: AgentRunStep) =>
  insertRow('agentRunSteps', r, {
    conflictFields: ['organizationId', 'agentRunId', 'stepIndex'],
    conflictMode: 'nothing',
  });
export const updateAgentRunStep = (org: number, id: number, patch: Partial<AgentRunStep>) =>
  updateRow<AgentRunStep>('agentRunSteps', org, id, patch as any);

export const listAgentApprovalRequests = (org: number) =>
  listRows<AgentApprovalRequest>('agentApprovalRequests', org);
export const getAgentApprovalRequest = (org: number, id: number) =>
  getRow<AgentApprovalRequest>('agentApprovalRequests', org, id);
export const insertAgentApprovalRequest = (r: AgentApprovalRequest) =>
  insertRow('agentApprovalRequests', r);
export const updateAgentApprovalRequest = (org: number, id: number, patch: Partial<AgentApprovalRequest>) =>
  updateRow<AgentApprovalRequest>('agentApprovalRequests', org, id, patch as any);

// ---------------------------------------------------------------------------
// Sprint 5 batch C accessors (MCA-045/047/048), all org-scoped.
// ---------------------------------------------------------------------------

export const listAiSmsSettings = (org: number) =>
  listRows<AiSmsSettings>('aiSmsSettings', org);
export const insertAiSmsSettings = (r: AiSmsSettings) =>
  insertRow('aiSmsSettings', r, { conflictFields: ['organizationId'], conflictMode: 'nothing' });
export const updateAiSmsSettings = (org: number, id: number, patch: Partial<AiSmsSettings>) =>
  updateRow<AiSmsSettings>('aiSmsSettings', org, id, patch as any);

export const listAiSmsDrafts = (org: number) => listRows<AiSmsDraft>('aiSmsDrafts', org);
export const getAiSmsDraft = (org: number, id: number) => getRow<AiSmsDraft>('aiSmsDrafts', org, id);
export const insertAiSmsDraft = (r: AiSmsDraft) => insertRow('aiSmsDrafts', r);
export const updateAiSmsDraft = (org: number, id: number, patch: Partial<AiSmsDraft>) =>
  updateRow<AiSmsDraft>('aiSmsDrafts', org, id, patch as any);

export const listAiSmsQaSamples = (org: number) =>
  listRows<AiSmsQaSample>('aiSmsQaSamples', org);
export const getAiSmsQaSample = (org: number, id: number) =>
  getRow<AiSmsQaSample>('aiSmsQaSamples', org, id);
export const insertAiSmsQaSample = (r: AiSmsQaSample) =>
  insertRow('aiSmsQaSamples', r, {
    conflictFields: ['organizationId', 'draftId'], conflictMode: 'nothing',
  });
export const updateAiSmsQaSample = (org: number, id: number, patch: Partial<AiSmsQaSample>) =>
  updateRow<AiSmsQaSample>('aiSmsQaSamples', org, id, patch as any);

export const listSequences = (org: number) => listRows<Sequence>('sequences', org);
export const getSequence = (org: number, id: number) => getRow<Sequence>('sequences', org, id);
export const insertSequence = (r: Sequence) => insertRow('sequences', r);
export const updateSequence = (org: number, id: number, patch: Partial<Sequence>) =>
  updateRow<Sequence>('sequences', org, id, patch as any);

export const listSequenceSteps = (org: number, sequenceId?: number) =>
  listRows<SequenceStep>('sequenceSteps', org,
    sequenceId != null ? { sequenceId } : {});
export const insertSequenceStep = (r: SequenceStep) =>
  insertRow('sequenceSteps', r, {
    conflictFields: ['organizationId', 'sequenceId', 'stepIndex'],
    conflictMode: 'nothing',
  });
export const deleteSequenceSteps = (org: number, sequenceId: number) =>
  deleteRows('sequenceSteps', org, { sequenceId });

export const listSequenceEnrolments = (org: number, sequenceId?: number) =>
  listRows<SequenceEnrolment>('sequenceEnrolments', org,
    sequenceId != null ? { sequenceId } : {});
export const getSequenceEnrolment = (org: number, id: number) =>
  getRow<SequenceEnrolment>('sequenceEnrolments', org, id);
export const insertSequenceEnrolment = (r: SequenceEnrolment) =>
  insertRow('sequenceEnrolments', r);
export const updateSequenceEnrolment = (
  org: number, id: number, patch: Partial<SequenceEnrolment>
) => updateRow<SequenceEnrolment>('sequenceEnrolments', org, id, patch as any);

export const listSequenceStepRuns = (org: number, enrolmentId?: number) =>
  listRows<SequenceStepRun>('sequenceStepRuns', org,
    enrolmentId != null ? { enrolmentId } : {});
export const insertSequenceStepRun = (r: SequenceStepRun) =>
  insertRow('sequenceStepRuns', r);
export const updateSequenceStepRun = (
  org: number, id: number, patch: Partial<SequenceStepRun>
) => updateRow<SequenceStepRun>('sequenceStepRuns', org, id, patch as any);

export const listInboxConversations = (org: number) =>
  listRows<InboxConversation>('inboxConversations', org);
export const getInboxConversation = (org: number, id: number) =>
  getRow<InboxConversation>('inboxConversations', org, id);
export const insertInboxConversation = (r: InboxConversation) =>
  insertRow('inboxConversations', r, {
    conflictFields: ['organizationId', 'leadId'], conflictMode: 'nothing',
  });
export const updateInboxConversation = (
  org: number, id: number, patch: Partial<InboxConversation>
) => updateRow<InboxConversation>('inboxConversations', org, id, patch as any);

export const listInboxItems = (org: number, conversationId?: number) =>
  listRows<InboxItem>('inboxItems', org,
    conversationId != null ? { conversationId } : {});
export const insertInboxItem = (r: InboxItem) =>
  insertRow('inboxItems', r, {
    conflictFields: ['organizationId', 'sourceType', 'sourceId'],
    conflictMode: 'nothing',
  });
export const updateInboxItem = (org: number, id: number, patch: Partial<InboxItem>) =>
  updateRow<InboxItem>('inboxItems', org, id, patch as any);

export const listWorkflows = (org: number) => listRows<Workflow>('workflows', org);
export const getWorkflow = (org: number, id: number) => getRow<Workflow>('workflows', org, id);
export const insertWorkflow = (r: Workflow) => insertRow('workflows', r);
export const updateWorkflow = (org: number, id: number, patch: Partial<Workflow>) =>
  updateRow<Workflow>('workflows', org, id, patch as any);

export const listWorkflowVersions = (org: number, workflowId?: number) =>
  listRows<WorkflowVersion>('workflowVersions', org,
    workflowId != null ? { workflowId } : {});
export const getWorkflowVersion = (org: number, id: number) =>
  getRow<WorkflowVersion>('workflowVersions', org, id);
export const insertWorkflowVersion = (r: WorkflowVersion) =>
  insertRow('workflowVersions', r, {
    conflictFields: ['organizationId', 'workflowId', 'version'],
    conflictMode: 'nothing',
  });
export const updateWorkflowVersion = (
  org: number, id: number, patch: Partial<WorkflowVersion>
) => updateRow<WorkflowVersion>('workflowVersions', org, id, patch as any);

export const listWorkflowRuns = (org: number, workflowId?: number) =>
  listRows<WorkflowRun>('workflowRuns', org,
    workflowId != null ? { workflowId } : {});
export const getWorkflowRun = (org: number, id: number) =>
  getRow<WorkflowRun>('workflowRuns', org, id);
export const insertWorkflowRun = (r: WorkflowRun) =>
  insertRow('workflowRuns', r, {
    conflictFields: ['organizationId', 'idempotencyKey'], conflictMode: 'nothing',
  });
export const updateWorkflowRun = (org: number, id: number, patch: Partial<WorkflowRun>) =>
  updateRow<WorkflowRun>('workflowRuns', org, id, patch as any);

export const listWorkflowRunSteps = (org: number, workflowRunId?: number) =>
  listRows<WorkflowRunStep>('workflowRunSteps', org,
    workflowRunId != null ? { workflowRunId } : {});
export const getWorkflowRunStep = (org: number, id: number) =>
  getRow<WorkflowRunStep>('workflowRunSteps', org, id);
export const insertWorkflowRunStep = (r: WorkflowRunStep) =>
  insertRow('workflowRunSteps', r);
export const updateWorkflowRunStep = (
  org: number, id: number, patch: Partial<WorkflowRunStep>
) => updateRow<WorkflowRunStep>('workflowRunSteps', org, id, patch as any);

export const listWorkflowApprovals = (org: number) =>
  listRows<WorkflowApproval>('workflowApprovals', org);
export const getWorkflowApproval = (org: number, id: number) =>
  getRow<WorkflowApproval>('workflowApprovals', org, id);
export const insertWorkflowApproval = (r: WorkflowApproval) =>
  insertRow('workflowApprovals', r);
export const updateWorkflowApproval = (
  org: number, id: number, patch: Partial<WorkflowApproval>
) => updateRow<WorkflowApproval>('workflowApprovals', org, id, patch as any);

/** Service-context only (cron sweep): discover orgs with workflows. */
export const listWorkflowsServiceLookup = () =>
  listRows<Workflow>('workflows', null);
