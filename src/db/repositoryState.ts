/**
 * Shared in-memory repository state (Sprint 7 batch C, MCA-059).
 *
 * Extracted verbatim from repository.ts so domain repository modules
 * (users, dashboard, duplicates, no-reply archive) can share the same
 * in-memory mirrors without circular imports. Reads use the exported
 * live bindings directly; assignments must go through `repoState`
 * (imported bindings are read-only), e.g. `repoState.inMemoryLeads = []`
 * or `repoState.nextInMemorySmsId++`. Behaviour is unchanged: this is
 * the same single in-memory store the monolith held.
 */

export interface SmsReconciliationResult {
  ran: boolean;
  correctedLeads: number;
  matchedSmsRecords: number;
  unmatchedSmsRecords: number;
  linkedOrphanSms: number;
  activitiesCreated: number;
}


export interface NoReplySmsArchiveSettings {
  enabled: boolean;
  afterDays: number;
  lastAutoRunAt: string | null;
  lastAutoArchivedCount: number;
}

export interface NoReplySmsArchiveCandidate {
  id: number;
  leadId: string;
  businessName: string;
  phone: string;
  leadStatus: string;
  firstOutboundAt: string;
  daysSinceFirstOutbound: number;
}

export interface NoReplySmsArchiveResult {
  success: boolean;
  dryRun: boolean;
  minAgeDays: number;
  archivedCount: number;
  eligibleCount: number;
  archivedIds: string[];
  candidates: NoReplySmsArchiveCandidate[];
  ranAt: string;
}

export interface NoReplySmsArchiveSummary {
  settings: NoReplySmsArchiveSettings;
  allNoReplyCount: number;
  autoEligibleCount: number;
  allCandidates: NoReplySmsArchiveCandidate[];
  autoEligibleCandidates: NoReplySmsArchiveCandidate[];
}


export let inMemoryLeads: any[] = [];
export let inMemoryClients: any[] = [];
export let inMemoryActivities: any[] = [];
export let inMemoryAuditLogs: any[] = [];
// Agency settings are per-organisation (MCA-030 Batch 3 residual): the
// legacy org 1 keeps its branding defaults; every other org gets its
// own row/defaults and must never see org 1's settings.
export const inMemorySettingsByOrg = new Map<number, any>();
export let inMemoryAiContent: any[] = [];
export let inMemoryWebhookEvents: any[] = [];
export let inMemoryAutomationRuns: any[] = [];
export let inMemoryIntegrations: any[] = [
  { id: 1, provider: 'Google Gemini AI', integrationType: 'AI Engine', status: 'Active', configurationReference: { model: 'gemini-3.8-flash' }, lastSyncAt: new Date() },
  { id: 2, provider: 'Telnyx Voice', integrationType: 'Telephony', status: 'Active', configurationReference: { webrtc: true, sip: true }, lastSyncAt: new Date() },
  { id: 3, provider: 'Telnyx SMS', integrationType: 'Messaging', status: 'Active', configurationReference: { messagingProfileId: 'active' }, lastSyncAt: new Date() },
  { id: 4, provider: 'Gmail Workspace', integrationType: 'Email Outreach', status: 'Active', configurationReference: { oauth2: true }, lastSyncAt: new Date() },
  { id: 5, provider: 'n8n Automation', integrationType: 'Workflows', status: 'Connected', configurationReference: { webhookBus: 'active' }, lastSyncAt: new Date() },
];
export let inMemoryUsers: Array<{ id: number; uid: string; email: string; firstName?: string | null; lastName?: string | null; displayName: string; role: string; status: string; organizationId?: number; inviteToken?: string | null; inviteExpiresAt?: Date | null; deactivatedAt?: Date | null; createdAt?: Date | null; lastLoginAt?: Date | null }> = [];
export let inMemorySmsReadStates: Array<{ id: number; smsMessageId: number; leadId: number; userId: number; isRead: boolean; readAt: Date | null; createdAt: Date }> = [];
export let inMemorySmsSendAttempts: Array<{
  id: number;
  idempotencyKey: string | null;
  batchId: string | null;
  leadId: number | null;
  organizationId: number | null;
  phone: string;
  phoneE164: string | null;
  fromNumber: string | null;
  status: 'RESERVED' | 'SENT' | 'FAILED' | 'UNKNOWN';
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  externalMessageId: string | null;
  createdAt: Date;
  updatedAt: Date;
}> = [];
export let inMemorySmsOptOuts: Array<{
  id: number;
  organizationId: number | null;
  phoneE164: string;
  source: string;
  createdAt: Date;
}> = [];
export let inMemoryContactConsents: Array<{
  id: number;
  organizationId: number | null;
  leadId: number | null;
  phoneE164: string;
  channel: string;
  status: string;
  source: string;
  method: string | null;
  scope: string | null;
  proof: string | null;
  capturedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}> = [];
export const inFlightSmsByExternalId = new Map<string, Promise<any>>();
export const inFlightWebhookEventsByExternalId = new Map<string, Promise<any>>();
export const inFlightRecipientLocks = new Map<string, Promise<any>>();
export let nextInMemorySmsId = 100001;
export let nextInMemorySmsReadStateId = 1;
export let nextInMemorySmsAttemptId = 1;
export let nextInMemorySmsOptOutId = 1;
export let nextInMemoryConsentId = 1;
export let smsSendAttemptsInitPromise: Promise<void> | null = null;
export let smsOptOutsInitPromise: Promise<void> | null = null;
export let contactConsentsInitPromise: Promise<void> | null = null;
export let smsReadInitPromise: Promise<void> | null = null;
export let cachedTrackingStartedAt: Date | null = null;
export let leadsYelpColumnInitPromise: Promise<void> | null = null;
export let leadDedupBackupsInitPromise: Promise<void> | null = null;
export let leadDedupDismissalsInitPromise: Promise<void> | null = null;
export let leadDedupProtectionInitPromise: Promise<void> | null = null;
export let inMemoryDedupBackups: any[] = [];
export let inMemoryDedupDismissals = new Map<string, number>();
export let inMemoryAutoArchiveSettings: {
  enabled: boolean;
  afterDays: number;
  lastAutoRunAt: string | null;
  lastAutoArchivedCount: number;
} = {
  enabled: true,
  afterDays: 3,
  lastAutoRunAt: null,
  lastAutoArchivedCount: 0,
};
export let lastAutoArchiveSweepAt = 0;
export let autoArchiveSweepPromise: Promise<NoReplySmsArchiveResult | null> | null = null;
export let inMemoryOrphanSms: any[] = [];
export let smsContactedReconcilePromise: Promise<SmsReconciliationResult> | null = null;
export let lastSmsContactedReconcileAt = 0;
export let lastSmsReconcileReport: SmsReconciliationResult | null = null;

/** Assignment seam for the mutable bindings above (see header). */
export const repoState = {
  get inMemoryLeads() { return inMemoryLeads; },
  set inMemoryLeads(value: typeof inMemoryLeads) { inMemoryLeads = value; },
  get inMemoryClients() { return inMemoryClients; },
  set inMemoryClients(value: typeof inMemoryClients) { inMemoryClients = value; },
  get inMemoryActivities() { return inMemoryActivities; },
  set inMemoryActivities(value: typeof inMemoryActivities) { inMemoryActivities = value; },
  get inMemoryAuditLogs() { return inMemoryAuditLogs; },
  set inMemoryAuditLogs(value: typeof inMemoryAuditLogs) { inMemoryAuditLogs = value; },
  get inMemoryAiContent() { return inMemoryAiContent; },
  set inMemoryAiContent(value: typeof inMemoryAiContent) { inMemoryAiContent = value; },
  get inMemoryWebhookEvents() { return inMemoryWebhookEvents; },
  set inMemoryWebhookEvents(value: typeof inMemoryWebhookEvents) { inMemoryWebhookEvents = value; },
  get inMemoryAutomationRuns() { return inMemoryAutomationRuns; },
  set inMemoryAutomationRuns(value: typeof inMemoryAutomationRuns) { inMemoryAutomationRuns = value; },
  get inMemoryIntegrations() { return inMemoryIntegrations; },
  set inMemoryIntegrations(value: typeof inMemoryIntegrations) { inMemoryIntegrations = value; },
  get inMemoryUsers() { return inMemoryUsers; },
  set inMemoryUsers(value: typeof inMemoryUsers) { inMemoryUsers = value; },
  get inMemorySmsReadStates() { return inMemorySmsReadStates; },
  set inMemorySmsReadStates(value: typeof inMemorySmsReadStates) { inMemorySmsReadStates = value; },
  get inMemorySmsSendAttempts() { return inMemorySmsSendAttempts; },
  set inMemorySmsSendAttempts(value: typeof inMemorySmsSendAttempts) { inMemorySmsSendAttempts = value; },
  get inMemorySmsOptOuts() { return inMemorySmsOptOuts; },
  set inMemorySmsOptOuts(value: typeof inMemorySmsOptOuts) { inMemorySmsOptOuts = value; },
  get inMemoryContactConsents() { return inMemoryContactConsents; },
  set inMemoryContactConsents(value: typeof inMemoryContactConsents) { inMemoryContactConsents = value; },
  get nextInMemorySmsId() { return nextInMemorySmsId; },
  set nextInMemorySmsId(value: typeof nextInMemorySmsId) { nextInMemorySmsId = value; },
  get nextInMemorySmsReadStateId() { return nextInMemorySmsReadStateId; },
  set nextInMemorySmsReadStateId(value: typeof nextInMemorySmsReadStateId) { nextInMemorySmsReadStateId = value; },
  get nextInMemorySmsAttemptId() { return nextInMemorySmsAttemptId; },
  set nextInMemorySmsAttemptId(value: typeof nextInMemorySmsAttemptId) { nextInMemorySmsAttemptId = value; },
  get nextInMemorySmsOptOutId() { return nextInMemorySmsOptOutId; },
  set nextInMemorySmsOptOutId(value: typeof nextInMemorySmsOptOutId) { nextInMemorySmsOptOutId = value; },
  get nextInMemoryConsentId() { return nextInMemoryConsentId; },
  set nextInMemoryConsentId(value: typeof nextInMemoryConsentId) { nextInMemoryConsentId = value; },
  get smsSendAttemptsInitPromise() { return smsSendAttemptsInitPromise; },
  set smsSendAttemptsInitPromise(value: typeof smsSendAttemptsInitPromise) { smsSendAttemptsInitPromise = value; },
  get smsOptOutsInitPromise() { return smsOptOutsInitPromise; },
  set smsOptOutsInitPromise(value: typeof smsOptOutsInitPromise) { smsOptOutsInitPromise = value; },
  get contactConsentsInitPromise() { return contactConsentsInitPromise; },
  set contactConsentsInitPromise(value: typeof contactConsentsInitPromise) { contactConsentsInitPromise = value; },
  get smsReadInitPromise() { return smsReadInitPromise; },
  set smsReadInitPromise(value: typeof smsReadInitPromise) { smsReadInitPromise = value; },
  get cachedTrackingStartedAt() { return cachedTrackingStartedAt; },
  set cachedTrackingStartedAt(value: typeof cachedTrackingStartedAt) { cachedTrackingStartedAt = value; },
  get leadsYelpColumnInitPromise() { return leadsYelpColumnInitPromise; },
  set leadsYelpColumnInitPromise(value: typeof leadsYelpColumnInitPromise) { leadsYelpColumnInitPromise = value; },
  get leadDedupBackupsInitPromise() { return leadDedupBackupsInitPromise; },
  set leadDedupBackupsInitPromise(value: typeof leadDedupBackupsInitPromise) { leadDedupBackupsInitPromise = value; },
  get leadDedupDismissalsInitPromise() { return leadDedupDismissalsInitPromise; },
  set leadDedupDismissalsInitPromise(value: typeof leadDedupDismissalsInitPromise) { leadDedupDismissalsInitPromise = value; },
  get leadDedupProtectionInitPromise() { return leadDedupProtectionInitPromise; },
  set leadDedupProtectionInitPromise(value: typeof leadDedupProtectionInitPromise) { leadDedupProtectionInitPromise = value; },
  get inMemoryDedupBackups() { return inMemoryDedupBackups; },
  set inMemoryDedupBackups(value: typeof inMemoryDedupBackups) { inMemoryDedupBackups = value; },
  get inMemoryDedupDismissals() { return inMemoryDedupDismissals; },
  set inMemoryDedupDismissals(value: typeof inMemoryDedupDismissals) { inMemoryDedupDismissals = value; },
  get inMemoryAutoArchiveSettings() { return inMemoryAutoArchiveSettings; },
  set inMemoryAutoArchiveSettings(value: typeof inMemoryAutoArchiveSettings) { inMemoryAutoArchiveSettings = value; },
  get lastAutoArchiveSweepAt() { return lastAutoArchiveSweepAt; },
  set lastAutoArchiveSweepAt(value: typeof lastAutoArchiveSweepAt) { lastAutoArchiveSweepAt = value; },
  get autoArchiveSweepPromise() { return autoArchiveSweepPromise; },
  set autoArchiveSweepPromise(value: typeof autoArchiveSweepPromise) { autoArchiveSweepPromise = value; },
  get inMemoryOrphanSms() { return inMemoryOrphanSms; },
  set inMemoryOrphanSms(value: typeof inMemoryOrphanSms) { inMemoryOrphanSms = value; },
  get smsContactedReconcilePromise() { return smsContactedReconcilePromise; },
  set smsContactedReconcilePromise(value: typeof smsContactedReconcilePromise) { smsContactedReconcilePromise = value; },
  get lastSmsContactedReconcileAt() { return lastSmsContactedReconcileAt; },
  set lastSmsContactedReconcileAt(value: typeof lastSmsContactedReconcileAt) { lastSmsContactedReconcileAt = value; },
  get lastSmsReconcileReport() { return lastSmsReconcileReport; },
  set lastSmsReconcileReport(value: typeof lastSmsReconcileReport) { lastSmsReconcileReport = value; },
};


// --- Agency settings (per-organisation in-memory mirror) + lead write lock ---
export function defaultAgencySettingsForOrg(organizationId: number): any {
  const orgId = Number(organizationId) || 1;
  if (orgId === 1) {
    return {
      id: 1,
      organizationId: 1,
      companyName: 'Marketing Charm Agency',
      productName: 'MCA Lead Agency Suite',
      companyLogo: null,
      defaultSenderName: 'Sophia',
      defaultAiAgent: 'Sophia',
      currency: 'USD',
      timezone: 'America/Los_Angeles',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }
  return {
    id: null,
    organizationId: orgId,
    companyName: '',
    productName: 'MCA Lead Agency Suite',
    companyLogo: null,
    defaultSenderName: '',
    defaultAiAgent: 'Sophia',
    currency: 'USD',
    timezone: 'UTC',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export function inMemorySettingsForOrg(organizationId: number): any {
  const orgId = Number(organizationId) || 1;
  let settings = inMemorySettingsByOrg.get(orgId);
  if (!settings) {
    settings = defaultAgencySettingsForOrg(orgId);
    inMemorySettingsByOrg.set(orgId, settings);
  }
  return settings;
}

export function seedInMemoryAgencySettings(organizationId: number, workspaceName: string) {
  const settings = defaultAgencySettingsForOrg(organizationId);
  settings.companyName = workspaceName;
  settings.defaultSenderName = workspaceName;
  inMemorySettingsByOrg.set(Number(organizationId), settings);
}

export function removeInMemoryAgencySettings(organizationId: number) {
  inMemorySettingsByOrg.delete(Number(organizationId));
}

let inMemoryLeadWriteQueue: Promise<any> = Promise.resolve();
export function withInMemoryLeadWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = inMemoryLeadWriteQueue.then(fn, fn);
  inMemoryLeadWriteQueue = run.catch(() => {});
  return run;
}
