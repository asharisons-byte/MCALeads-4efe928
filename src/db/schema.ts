import { relations, sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  text,
  integer,
  timestamp,
  boolean,
  numeric,
  jsonb,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

// ==========================================
// 1. ORGANIZATIONS & TENANTS
// ==========================================
export const organizations = pgTable('organizations', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().default('Marketing Charm Agency'),
  slug: text('slug').notNull().default('marketing-charm-agency').unique(),
  organizationType: text('organization_type').notNull().default('AGENCY'), // 'AGENCY' | 'CLIENT' | 'SYSTEM'
  logoUrl: text('logo_url'),
  website: text('website').default('https://marketingcharmagency.com'),
  email: text('email').default('contact@marketingcharmagency.com'),
  phone: text('phone').default('+1-503-241-7998'),
  status: text('status').notNull().default('ACTIVE'),
  // Sprint 3 billing (MCA-027): denormalised plan state; the
  // subscriptions row is the source of truth. Pre-billing orgs stay
  // on the grandfathered 'legacy' plan until they trial/check out.
  planId: text('plan_id').notNull().default('legacy'),
  subscriptionStatus: text('subscription_status').notNull().default('legacy'),
  stripeCustomerId: text('stripe_customer_id'),
  trialEndsAt: timestamp('trial_ends_at'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// ==========================================
// 2. USERS & ACCESS MANAGEMENT
// ==========================================
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(), // Firebase Auth UID
  organizationId: integer('organization_id').references(() => organizations.id),
  firstName: text('first_name'),
  lastName: text('last_name'),
  displayName: text('display_name').notNull(),
  email: text('email').notNull().unique(),
  phone: text('phone'),
  role: text('role').notNull().default('User'), // Admin, Manager, Sales, Account Manager, User
  avatarUrl: text('avatar_url'),
  status: text('status').notNull().default('suspended'), // active, invited, suspended
  lastLoginAt: timestamp('last_login_at'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  inviteToken: text('invite_token').unique(),
  inviteExpiresAt: timestamp('invite_expires_at'),
  // MCA-053: soft-deactivate stamp when a member is removed from the
  // team (status flips to 'suspended' at the same time, which is what
  // requireActiveUser enforces). Null = never removed. Added by the
  // MCA-053 section appended to migration 0011; code tolerates the
  // column being absent pre-migration.
  deactivatedAt: timestamp('deactivated_at'),
});

export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description'),
  scope: text('scope').notNull().default('AGENCY'), // AGENCY, CLIENT, SYSTEM
  createdAt: timestamp('created_at').defaultNow(),
});

export const permissions = pgTable('permissions', {
  id: serial('id').primaryKey(),
  module: text('module').notNull(),
  action: text('action').notNull(),
  description: text('description'),
});

export const userRoles = pgTable('user_roles', {
  id: serial('id').primaryKey(),
  userId: integer('user_id').references(() => users.id).notNull(),
  roleId: integer('role_id').references(() => roles.id).notNull(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  assignedAt: timestamp('assigned_at').defaultNow(),
  assignedBy: text('assigned_by'),
});

export const rolePermissions = pgTable('role_permissions', {
  id: serial('id').primaryKey(),
  roleId: integer('role_id').references(() => roles.id).notNull(),
  permissionId: integer('permission_id').references(() => permissions.id).notNull(),
});

// ==========================================
// 3. LEADS (CENTRAL SOURCE OF TRUTH)
// ==========================================
export const leads = pgTable('leads', {
  id: serial('id').primaryKey(),
  leadId: text('lead_id').notNull().unique(), // e.g. CCB-189420 or uuid
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  businessName: text('business_name').notNull(),
  contactName: text('contact_name'),
  phone: text('phone'),
  phoneE164: text('phone_e164'),
  email: text('email'),
  website: text('website'),
  yelpUrl: text('yelp_url'),
  industry: text('industry').default('Contractor'),
  serviceCategory: text('service_category'),
  niche: text('niche'),
  address: text('address'),
  city: text('city'),
  county: text('county'),
  stateRegion: text('state_region').default('OR'),
  country: text('country').default('USA'),
  postalCode: text('postal_code'),
  latitude: numeric('latitude', { precision: 10, scale: 6 }),
  longitude: numeric('longitude', { precision: 10, scale: 6 }),
  googleMapsUrl: text('google_maps_url'),
  googlePlaceId: text('google_place_id'),
  leadSource: text('lead_source').default('Oregon CCB License Database'),
  leadStatus: text('lead_status').notNull().default('New Lead'), // New Lead, Contacted, Audit Sent, Proposal Sent, Negotiation, Won Retainer, Lost, Archived
  leadScore: integer('lead_score').notNull().default(50),
  estimatedRetainer: integer('estimated_retainer').default(0),
  estimatedValue: integer('estimated_value').default(30000),
  ownershipType: text('ownership_type').notNull().default('SOPHIA'), // SOPHIA or HUMAN
  assignedTo: text('assigned_to').default('Sophia (AI Sales Rep)'),
  assignedUserId: integer('assigned_user_id').references(() => users.id),
  ccbLicenseNumber: text('ccb_license_number'),
  isHotTarget: boolean('is_hot_target').default(false),
  doNotContact: boolean('do_not_contact').default(false),
  opportunityAngle: text('opportunity_angle'),
  recommendedService: text('recommended_service'),
  rawPayload: jsonb('raw_payload'), // Preserves original CCB / CSV dataset attributes
  normalizedPhone: text('normalized_phone'),
  normalizedDomain: text('normalized_domain'),
  normalizedNameCity: text('normalized_name_city'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
  archivedAt: timestamp('archived_at'),
  deletedAt: timestamp('deleted_at'),
  firstConnectionAttempt: timestamp('first_connection_attempt'),
});

// ==========================================
// 4. LEAD DETAILS, AUDITS & SCORING
// ==========================================
export const leadDetails = pgTable('lead_details', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull().unique(),
  description: text('description'),
  businessHours: text('business_hours'),
  yearEstablished: integer('year_established'),
  employeeSize: text('employee_size'),
  serviceArea: text('service_area'),
  websiteStatus: text('website_status').default('Active'),
  notes: text('notes'),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const leadAudits = pgTable('lead_audits', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  gmbStatus: text('gmb_status').default('Established'),
  googleRating: numeric('google_rating', { precision: 3, scale: 1 }).default('4.5'),
  reviewCount: integer('review_count').default(12),
  websiteStatus: text('website_status').default('Active'),
  mobileScore: integer('mobile_score').default(45),
  desktopScore: integer('desktop_score').default(68),
  performanceScore: integer('performance_score').default(52),
  seoScore: integer('seo_score').default(55),
  cms: text('cms').default('WordPress'),
  metaPixelDetected: boolean('meta_pixel_detected').default(false),
  googleAdsDetected: boolean('google_ads_detected').default(false),
  technicalIssues: jsonb('technical_issues'),
  auditSummary: text('audit_summary'),
  lastAuditedAt: timestamp('last_audited_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const leadScores = pgTable('lead_scores', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  totalScore: integer('total_score').notNull(),
  gmbScore: integer('gmb_score').default(10),
  websiteScore: integer('website_score').default(10),
  technicalScore: integer('technical_score').default(10),
  adsScore: integer('ads_score').default(10),
  opportunityScore: integer('opportunity_score').default(20),
  contactScore: integer('contact_score').default(10),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.95'),
  reasoning: text('reasoning'),
  scoringVersion: text('scoring_version').default('v2-sophia'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const leadScoreFactors = pgTable('lead_score_factors', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadScoreId: integer('lead_score_id').references(() => leadScores.id).notNull(),
  factorName: text('factor_name').notNull(),
  factorValue: text('factor_value').notNull(),
  weight: integer('weight').notNull(),
  points: integer('points').notNull(),
  evidence: text('evidence'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const googleBusinessProfiles = pgTable('google_business_profiles', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  placeId: text('place_id'),
  businessName: text('business_name').notNull(),
  rating: numeric('rating', { precision: 3, scale: 1 }),
  reviewCount: integer('review_count'),
  profileStatus: text('profile_status').default('VERIFIED'),
  category: text('category'),
  address: text('address'),
  phone: text('phone'),
  website: text('website'),
  mapsUrl: text('maps_url'),
  latitude: numeric('latitude', { precision: 10, scale: 6 }),
  longitude: numeric('longitude', { precision: 10, scale: 6 }),
  lastVerifiedAt: timestamp('last_verified_at').defaultNow(),
  dataSource: text('data_source').default('Google Maps Places API'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const websiteAudits = pgTable('website_audits', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  url: text('url').notNull(),
  status: text('status').default('COMPLETED'),
  cms: text('cms'),
  mobileScore: integer('mobile_score'),
  desktopScore: integer('desktop_score'),
  performanceScore: integer('performance_score'),
  seoScore: integer('seo_score'),
  accessibilityScore: integer('accessibility_score'),
  bestPracticesScore: integer('best_practices_score'),
  loadTime: numeric('load_time', { precision: 6, scale: 2 }),
  serverStatus: text('server_status').default('ONLINE'),
  sslStatus: text('ssl_status').default('VALID'),
  lastAuditedAt: timestamp('last_audited_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const technologyAudits = pgTable('technology_audits', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  technologyName: text('technology_name').notNull(),
  technologyCategory: text('technology_category'),
  detected: boolean('detected').default(true),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.90'),
  evidence: text('evidence'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const advertisingAudits = pgTable('advertising_audits', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  googleAdsDetected: boolean('google_ads_detected').default(false),
  metaPixelDetected: boolean('meta_pixel_detected').default(false),
  conversionTrackingDetected: boolean('conversion_tracking_detected').default(false),
  googleTagManagerDetected: boolean('google_tag_manager_detected').default(false),
  advertisingOpportunity: text('advertising_opportunity'),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.85'),
  evidence: text('evidence'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const leadOpportunities = pgTable('lead_opportunities', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  service: text('service').notNull(),
  opportunityType: text('opportunity_type').notNull(),
  priority: text('priority').default('HIGH'),
  estimatedMonthlyValue: integer('estimated_monthly_value').default(0),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.90'),
  evidence: text('evidence'),
  status: text('status').default('IDENTIFIED'),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 5. AI CONTENT & PITCHES
// ==========================================
export const aiContent = pgTable('ai_content', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  contentType: text('content_type').notNull(), // 'AI Pitch' | 'Email' | 'Calling Script' | 'Loom Video Script' | 'Objection Handling' | 'Proposal Content' | 'Follow-Up Email' | 'SMS Script' | 'AI Summary'
  title: text('title').notNull(),
  content: text('content').notNull(),
  model: text('model').default('gemini-2.5-pro'),
  status: text('status').default('Approved'), // Draft, Approved, Archived
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const aiPitches = pgTable('ai_pitches', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  agentId: text('agent_id').default('sophia'),
  opportunityAngle: text('opportunity_angle'),
  primaryService: text('primary_service'),
  secondaryServices: jsonb('secondary_services'),
  revenueLiftEstimate: text('revenue_lift_estimate'),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.92'),
  pitchContent: text('pitch_content').notNull(),
  model: text('model').default('gemini-2.5-pro'),
  createdAt: timestamp('created_at').defaultNow(),
  approvedAt: timestamp('approved_at'),
});

// ==========================================
// 6. COMMUNICATIONS (EMAILS, CALLS, SMS)
// ==========================================
export const emailMessages = pgTable('email_messages', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  campaignId: text('campaign_id'),
  direction: text('direction').notNull().default('Outbound'), // Outbound, Inbound
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  status: text('status').notNull().default('Draft'), // Draft, Approved, Sent, Delivered, Failed, Replied
  provider: text('provider').default('Gmail API'),
  externalMessageId: text('external_message_id'),
  sentAt: timestamp('sent_at'),
  openedAt: timestamp('opened_at'),
  repliedAt: timestamp('replied_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const emailThreads = pgTable('email_threads', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  providerThreadId: text('provider_thread_id'),
  subject: text('subject').notNull(),
  lastMessageAt: timestamp('last_message_at').defaultNow(),
  status: text('status').default('OPEN'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const calls = pgTable('calls', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  phone: text('phone').notNull(),
  contactPhone: text('contact_phone'),
  direction: text('direction').default('Outbound'),
  provider: text('provider').default('Telnyx'),
  externalCallId: text('external_call_id'),
  status: text('status').default('Completed'), // Queued, Ringing, In Progress, Completed, Failed, Cancelled
  durationSeconds: integer('duration_seconds').default(0),
  recordingUrl: text('recording_url'),
  transcript: text('transcript'),
  transcriptStatus: text('transcript_status').default('COMPLETED'),
  aiSummary: text('ai_summary'),
  callOutcome: text('call_outcome').default('Connected - Positive Interest'),
  startedAt: timestamp('started_at'),
  endedAt: timestamp('ended_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const callTranscripts = pgTable('call_transcripts', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  callId: integer('call_id').references(() => calls.id).notNull(),
  speaker: text('speaker').notNull(), // 'Sophia (AI)' | 'Contractor' | 'Agent'
  text: text('text').notNull(),
  timestampSeconds: numeric('timestamp_seconds', { precision: 8, scale: 2 }),
  confidence: numeric('confidence', { precision: 4, scale: 2 }),
  createdAt: timestamp('created_at').defaultNow(),
});

export const callSummaries = pgTable('call_summaries', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  callId: integer('call_id').references(() => calls.id).notNull(),
  agentId: text('agent_id').default('sophia'),
  summary: text('summary').notNull(),
  outcome: text('outcome').notNull(),
  sentiment: text('sentiment').default('POSITIVE'),
  objections: jsonb('objections'),
  nextSteps: text('next_steps'),
  followUpDate: text('follow_up_date'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const smsMessages = pgTable(
  'sms_messages',
  {
    id: serial('id').primaryKey(),
    // Null only for pre-routing/platform rows; tenant rows must stamp org (batch 6).
    organizationId: integer('organization_id').references(() => organizations.id),
    leadId: integer('lead_id').references(() => leads.id),
    phone: text('phone').notNull(),
    message: text('message').notNull(),
    mediaUrls: jsonb('media_urls').$type<
      Array<{
        url: string;
        content_type?: string;
        filename?: string;
        size?: number;
        sha256?: string;
      }> | null
    >(),
    direction: text('direction').notNull().default('Outbound'), // Outbound, Inbound
    status: text('status').notNull().default('SENT'), // QUEUED, SENT, DELIVERED, FAILED, TIMEOUT, RECEIVED, OPTED_OUT
    errorCode: text('error_code'),
    provider: text('provider').default('Telnyx'),
    externalMessageId: text('external_message_id'),
    sentAt: timestamp('sent_at').defaultNow(),
    deliveredAt: timestamp('delivered_at'),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => ({
    externalMsgIdUniqueIdx: uniqueIndex('sms_messages_external_msg_id_uniq')
      .on(table.externalMessageId)
      .where(sql`${table.externalMessageId} IS NOT NULL`),
    leadIdIdx: index('sms_messages_lead_id_idx').on(table.leadId),
    createdAtIdx: index('sms_messages_created_at_idx').on(table.createdAt),
    phoneIdx: index('sms_messages_phone_idx').on(table.phone),
    unreadInboundIdx: index('sms_messages_unread_inbound_idx')
      .on(table.createdAt, table.leadId, table.id)
      .where(sql`LOWER(${table.direction}) = 'inbound'`),
  })
);

export const smsReadStates = pgTable(
  'sms_read_states',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    smsMessageId: integer('sms_message_id')
      .references(() => smsMessages.id, { onDelete: 'cascade' })
      .notNull(),
    leadId: integer('lead_id')
      .references(() => leads.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    isRead: boolean('is_read').notNull().default(true),
    readAt: timestamp('read_at'),
    createdAt: timestamp('created_at').defaultNow(),
  },
  (table) => ({
    smsUserUniqueIdx: uniqueIndex('sms_read_states_sms_user_idx').on(
      table.smsMessageId,
      table.userId
    ),
    userLeadIdx: index('sms_read_states_user_lead_idx').on(
      table.userId,
      table.leadId
    ),
    unreadStateIdx: index('sms_read_states_unread_idx')
      .on(table.userId, table.smsMessageId)
      .where(sql`${table.isRead} = false`),
  })
);

export const smsSendAttempts = pgTable(
  'sms_send_attempts',
  {
    id: serial('id').primaryKey(),
    idempotencyKey: text('idempotency_key'),
    batchId: text('batch_id'),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    phone: text('phone').notNull(),
    phoneE164: text('phone_e164'),
    fromNumber: text('from_number'),
    status: text('status').notNull().default('FAILED'), // RESERVED, SENT, FAILED, UNKNOWN
    httpStatus: integer('http_status'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    externalMessageId: text('external_message_id'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    idempotencyKeyUniqueIdx: uniqueIndex('sms_send_attempts_idempotency_key_uniq')
      .on(table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    batchIdIdx: index('sms_send_attempts_batch_id_idx').on(table.batchId),
    phoneIdx: index('sms_send_attempts_phone_idx').on(table.phone),
    phoneE164Idx: index('sms_send_attempts_phone_e164_idx').on(table.phoneE164),
    createdAtIdx: index('sms_send_attempts_created_at_idx').on(table.createdAt),
  })
);

export const smsOptOuts = pgTable(
  'sms_opt_outs',
  {
    id: serial('id').primaryKey(),
    // Null = legacy/global suppression row (applies to every organisation).
    organizationId: integer('organization_id'),
    phoneE164: text('phone_e164').notNull(),
    source: text('source').notNull().default('manual'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    orgPhoneUniqueIdx: uniqueIndex('sms_opt_outs_org_phone_uniq').on(
      table.organizationId,
      table.phoneE164
    ),
  })
);

// Consent registry (Sprint 1 P0 batch 3): one row per consent grant/revocation
// event per contact/channel/organisation. Outbound marketing SMS/AI calls
// must reference a granted, unexpired, unrevoked record (or a documented
// exemption such as a prior inbound conversation) — unknown consent fails closed.
export const contactConsents = pgTable(
  'contact_consents',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id'),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    phoneE164: text('phone_e164').notNull(),
    channel: text('channel').notNull().default('sms'), // sms | voice | email
    status: text('status').notNull().default('granted'), // granted | revoked
    source: text('source').notNull().default('manual'),
    method: text('method'),
    scope: text('scope'),
    proof: text('proof'),
    capturedAt: timestamp('captured_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at'),
    revokedAt: timestamp('revoked_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    orgPhoneChannelIdx: uniqueIndex('contact_consents_org_phone_channel_uniq').on(
      table.organizationId,
      table.phoneE164,
      table.channel
    ),
  })
);

export const smsConversationAnalyses = pgTable(
  'sms_conversation_analyses',
  {
    id: serial('id').primaryKey(),
    conversationKey: text('conversation_key').notNull(),
    organizationId: integer('organization_id'),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    publicLeadId: text('public_lead_id'),
    phone: text('phone'),
    phoneLast10: text('phone_last10'),
    businessName: text('business_name'),
    contactName: text('contact_name'),
    category: text('category').notNull().default('Unclassified'),
    leadPotentialScore: integer('lead_potential_score').notNull().default(0),
    buyingIntent: text('buying_intent'),
    sentiment: text('sentiment').default('Neutral'),
    identifiedServiceOpportunity: text('identified_service_opportunity'),
    latestIncomingMessage: text('latest_incoming_message'),
    latestIncomingAt: timestamp('latest_incoming_at'),
    latestMessageAt: timestamp('latest_message_at'),
    reasonSummary: text('reason_summary'),
    evidenceMessages: jsonb('evidence_messages'),
    recommendedNextAction: text('recommended_next_action'),
    suggestedFollowUpMessage: text('suggested_follow_up_message'),
    lastAnalyzedMessageId: integer('last_analyzed_message_id'),
    lastMessageIdSeen: integer('last_message_id_seen'),
    messageCountAnalyzed: integer('message_count_analyzed').notNull().default(0),
    totalMessageCount: integer('total_message_count').notNull().default(0),
    conversationHash: text('conversation_hash'),
    needsReanalysis: boolean('needs_reanalysis').notNull().default(true),
    processingStatus: text('processing_status').notNull().default('PENDING'),
    analysisVersion: integer('analysis_version').notNull().default(0),
    retryCount: integer('retry_count').notNull().default(0),
    lastError: text('last_error'),
    lockedAt: timestamp('locked_at'),
    lastAnalyzedAt: timestamp('last_analyzed_at'),
    unlinkedMessages: jsonb('unlinked_messages'),
    createdAt: timestamp('created_at').defaultNow(),
    updatedAt: timestamp('updated_at').defaultNow(),
  },
  (table) => ({
    convKeyUniqueIdx: uniqueIndex('sms_conv_analyses_conv_key_idx').on(table.conversationKey),
    leadIdIdx: index('sms_conv_analyses_lead_id_idx').on(table.leadId),
    phoneLast10Idx: index('sms_conv_analyses_phone_last10_idx').on(table.phoneLast10),
    statusIdx: index('sms_conv_analyses_status_idx').on(table.processingStatus),
    scoreIdx: index('sms_conv_analyses_score_idx').on(table.leadPotentialScore),
  })
);

// ==========================================
// 7. CRM NOTES, ACTIVITIES & STATUS HISTORY
// ==========================================
export const crmNotes = pgTable('crm_notes', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  clientId: integer('client_id'),
  authorUserId: integer('author_user_id').references(() => users.id),
  authorName: text('author_name').default('Sophia (AI Sales Rep)'),
  content: text('content').notNull(),
  noteType: text('note_type').notNull().default('General'), // General, Call Note, AI Note, Follow-Up, Objection, Sales
  visibility: text('visibility').notNull().default('Internal'), // Internal, Client Shared, Restricted
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const activities = pgTable('activities', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  userId: integer('user_id').references(() => users.id),
  leadId: integer('lead_id').references(() => leads.id),
  clientId: integer('client_id'),
  activityType: text('activity_type').notNull(), // 'lead_created' | 'status_changed' | 'call_completed' | 'email_sent' | etc.
  title: text('title').notNull(),
  description: text('description').notNull(),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const leadStatusHistory = pgTable('lead_status_history', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id).notNull(),
  previousStatus: text('previous_status').notNull(),
  newStatus: text('new_status').notNull(),
  changedBy: text('changed_by').default('Sophia (AI)'),
  changeSource: text('change_source').default('AI'), // User, AI, Automation, System
  reason: text('reason'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const tasks = pgTable('tasks', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id),
  relatedClientId: integer('related_client_id'),
  title: text('title').notNull(),
  description: text('description'),
  taskType: text('task_type').default('Follow-Up'),
  priority: text('priority').notNull().default('Medium'), // Low, Medium, High, Urgent
  status: text('status').notNull().default('Open'), // Open, In Progress, Completed, Cancelled
  assignedTo: text('assigned_to').default('Sophia (AI Sales Rep)'),
  assignedUserId: integer('assigned_user_id').references(() => users.id),
  dueDate: text('due_date'),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 8. CLIENTS, SERVICES, CONTRACTS & REVENUE
// ==========================================
export const clients = pgTable('clients', {
  id: serial('id').primaryKey(),
  clientId: text('client_id').notNull().unique(), // e.g. CLI-101
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id),
  businessName: text('business_name').notNull(),
  website: text('website'),
  email: text('email'),
  phone: text('phone'),
  industry: text('industry'),
  address: text('address'),
  city: text('city'),
  stateRegion: text('state_region').default('OR'),
  country: text('country').default('USA'),
  postalCode: text('postal_code'),
  monthlyRetainer: integer('monthly_retainer').notNull().default(0),
  actualMrr: integer('actual_mrr').notNull().default(0),
  clientStatus: text('client_status').notNull().default('Active'), // Prospect, Onboarding, Active, Paused, At Risk, Former Client
  accountManager: text('account_manager').default('Sophia'),
  accountManagerId: integer('account_manager_id').references(() => users.id),
  startDate: text('start_date'),
  renewalDate: text('renewal_date'),
  healthScore: integer('health_score').default(85),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const clientServices = pgTable('client_services', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  serviceName: text('service_name').notNull(), // 'SEO' | 'Website Development' | 'Google Ads' | 'Meta Ads' | 'GMB Optimization'
  serviceCategory: text('service_category'),
  monthlyPrice: integer('monthly_price').notNull().default(1500),
  status: text('status').notNull().default('Active'), // Active, Paused, Completed
  startDate: text('start_date'),
  renewalDate: text('renewal_date'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const clientContracts = pgTable('client_contracts', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  title: text('title').notNull(),
  contractValue: integer('contract_value').notNull(),
  billingFrequency: text('billing_frequency').default('MONTHLY'),
  startDate: text('start_date'),
  endDate: text('end_date'),
  renewalDate: text('renewal_date'),
  status: text('status').default('ACTIVE'),
  documentUrl: text('document_url'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const clientHealthScores = pgTable('client_health_scores', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  healthScore: integer('health_score').notNull(),
  communicationScore: integer('communication_score').default(85),
  deliveryScore: integer('delivery_score').default(90),
  engagementScore: integer('engagement_score').default(80),
  paymentScore: integer('payment_score').default(95),
  riskLevel: text('risk_level').default('LOW'),
  evidence: text('evidence'),
  calculatedAt: timestamp('calculated_at').defaultNow(),
});

export const clientRenewals = pgTable('client_renewals', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  contractId: integer('contract_id').references(() => clientContracts.id),
  renewalDate: text('renewal_date').notNull(),
  estimatedValue: integer('estimated_value').notNull(),
  status: text('status').default('PENDING'),
  riskLevel: text('risk_level').default('LOW'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const revenueRecords = pgTable('revenue_records', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id),
  serviceId: integer('service_id').references(() => clientServices.id),
  amount: integer('amount').notNull(),
  currency: text('currency').default('USD'),
  revenueType: text('revenue_type').notNull().default('Confirmed'), // Confirmed, Pipeline, Estimated
  periodStart: text('period_start'),
  periodEnd: text('period_end'),
  status: text('status').default('PAID'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const proposals = pgTable('proposals', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id),
  clientId: integer('client_id').references(() => clients.id),
  title: text('title').notNull(),
  description: text('description'),
  amount: integer('amount').notNull(),
  currency: text('currency').default('USD'),
  status: text('status').default('SENT'), // DRAFT, SENT, ACCEPTED, REJECTED, EXPIRED
  sentAt: timestamp('sent_at'),
  acceptedAt: timestamp('accepted_at'),
  rejectedAt: timestamp('rejected_at'),
  expiresAt: timestamp('expires_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const agencyServices = pgTable('agency_services', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  description: text('description'),
  defaultPrice: integer('default_price').notNull(),
  minimumPrice: integer('minimum_price').notNull(),
  maximumPrice: integer('maximum_price').notNull(),
  active: boolean('active').default(true),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 9. AI WORKFORCE & TASKS
// ==========================================
export const aiAgents = pgTable('ai_agents', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  name: text('name').notNull(), // Sophia, Atlas, Nova, Orbit, Aria, Pulse, Nexus
  role: text('role').notNull(),
  description: text('description'),
  status: text('status').default('ACTIVE'),
  provider: text('provider').default('Google Gemini'),
  defaultModel: text('default_model').default('gemini-2.5-pro'),
  configurationReference: jsonb('configuration_reference'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const aiTasks = pgTable('ai_tasks', {
  id: serial('id').primaryKey(),
  agentId: integer('agent_id').references(() => aiAgents.id),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  taskType: text('task_type').notNull(),
  relatedEntityType: text('related_entity_type'),
  relatedEntityId: text('related_entity_id'),
  priority: text('priority').default('NORMAL'),
  status: text('status').default('PENDING'),
  inputReference: jsonb('input_reference'),
  outputReference: jsonb('output_reference'),
  errorSummary: text('error_summary'),
  retryCount: integer('retry_count').default(0),
  createdAt: timestamp('created_at').defaultNow(),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
});

export const aiOutputs = pgTable('ai_outputs', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  taskId: integer('task_id').references(() => aiTasks.id),
  agentId: integer('agent_id').references(() => aiAgents.id),
  model: text('model').default('gemini-2.5-pro'),
  outputType: text('output_type').notNull(),
  content: text('content').notNull(),
  structuredData: jsonb('structured_data'),
  confidence: numeric('confidence', { precision: 4, scale: 2 }).default('0.95'),
  version: integer('version').default(1),
  status: text('status').default('APPROVED'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const aiApprovals = pgTable('ai_approvals', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  taskId: integer('task_id').references(() => aiTasks.id),
  actionType: text('action_type').notNull(),
  status: text('status').default('PENDING'),
  requestedAt: timestamp('requested_at').defaultNow(),
  reviewedAt: timestamp('reviewed_at'),
  reviewedBy: text('reviewed_by'),
  finalOutputReference: text('final_output_reference'),
});

export const aiFeedback = pgTable('ai_feedback', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  aiOutputId: integer('ai_output_id').references(() => aiOutputs.id),
  userId: integer('user_id').references(() => users.id),
  feedbackType: text('feedback_type').notNull(), // Approved, Edited, Rejected, Incorrect, Useful
  originalOutput: text('original_output'),
  editedOutput: text('edited_output'),
  reason: text('reason'),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 10. CLIENT PORTAL
// ==========================================
export const clientPortalUsers = pgTable('client_portal_users', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  userId: integer('user_id').references(() => users.id),
  role: text('role').default('Client Member'),
  status: text('status').default('ACTIVE'),
  invitedAt: timestamp('invited_at').defaultNow(),
  acceptedAt: timestamp('accepted_at'),
  lastLoginAt: timestamp('last_login_at'),
});

export const clientRequests = pgTable('client_requests', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  submittedBy: text('submitted_by').notNull(),
  category: text('category').notNull(),
  subject: text('subject').notNull(),
  description: text('description').notNull(),
  priority: text('priority').default('NORMAL'),
  status: text('status').default('NEW'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const clientApprovals = pgTable('client_approvals', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id).notNull(),
  title: text('title').notNull(),
  description: text('description'),
  status: text('status').default('PENDING'),
  requestedAt: timestamp('requested_at').defaultNow(),
  respondedAt: timestamp('responded_at'),
  respondedBy: text('responded_by'),
});

// ==========================================
// 11. DOCUMENTS & STORAGE
// ==========================================
export const documents = pgTable('documents', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  clientId: integer('client_id').references(() => clients.id),
  leadId: integer('lead_id').references(() => leads.id),
  title: text('title').notNull(),
  category: text('category').notNull(), // 'Audit' | 'Proposal' | 'Contract' | 'Report' | 'Deliverable'
  fileName: text('file_name').notNull(),
  storageReference: text('storage_reference').notNull(),
  mimeType: text('mime_type').default('application/pdf'),
  fileSize: integer('file_size'),
  visibility: text('visibility').default('Internal'), // Internal, Client, Restricted
  uploadedBy: text('uploaded_by'),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 12. NOTIFICATIONS & AUTOMATION RUNS
// ==========================================
export const notifications = pgTable('notifications', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  userId: integer('user_id').references(() => users.id),
  type: text('type').notNull(),
  title: text('title').notNull(),
  message: text('message').notNull(),
  priority: text('priority').default('NORMAL'),
  readAt: timestamp('read_at'),
  relatedEntityType: text('related_entity_type'),
  relatedEntityId: text('related_entity_id'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const automationRuns = pgTable('automation_runs', {
  id: serial('id').primaryKey(),
  // Null only for pre-routing/platform rows; tenant rows must stamp org (batch 6).
  organizationId: integer('organization_id').references(() => organizations.id),
  workflowName: text('workflow_name').notNull(),
  workflowProvider: text('workflow_provider').default('n8n'),
  relatedEntityType: text('related_entity_type'),
  relatedEntityId: text('related_entity_id'),
  status: text('status').default('SUCCESS'),
  externalRunId: text('external_run_id'),
  startedAt: timestamp('started_at').defaultNow(),
  completedAt: timestamp('completed_at'),
  errorSummary: text('error_summary'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const webhookEvents = pgTable('webhook_events', {
  id: serial('id').primaryKey(),
  // Null only for pre-routing/platform rows; tenant rows must stamp org (batch 6).
  organizationId: integer('organization_id').references(() => organizations.id),
  provider: text('provider').notNull(), // 'Telnyx' | 'Gmail' | 'n8n'
  eventType: text('event_type').notNull(),
  externalEventId: text('external_event_id').unique(),
  payloadReference: jsonb('payload_reference'),
  processingStatus: text('processing_status').default('PROCESSED'), // RECEIVED|PROCESSING|PROCESSED|FAILED|DEAD_LETTER
  processedAt: timestamp('processed_at').defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  nextRetryAt: timestamp('next_retry_at'),
  lockedAt: timestamp('locked_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const integrations = pgTable('integrations', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  provider: text('provider').notNull(), // 'Google', 'Gmail', 'Telnyx', 'n8n', 'Google Maps', 'Google Gemini'
  integrationType: text('integration_type').notNull(),
  status: text('status').notNull().default('CONNECTED'), // CONNECTED, CONFIGURING, ERROR, OFFLINE
  configurationReference: jsonb('configuration_reference'),
  lastSyncAt: timestamp('last_sync_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow(),
});

// ==========================================
// 13. SETTINGS & ADMINISTRATION
// ==========================================
export const organizationSettings = pgTable('organization_settings', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  settingKey: text('setting_key').notNull(),
  settingValue: text('setting_value').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const agencySettings = pgTable('agency_settings', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  companyName: text('company_name').notNull().default('Marketing Charm Agency'),
  productName: text('product_name').notNull().default('MCA Lead Agency Suite'),
  companyLogo: text('company_logo'),
  defaultSenderName: text('default_sender_name').notNull().default('Sophia'),
  defaultAiAgent: text('default_ai_agent').notNull().default('Sophia'),
  currency: text('currency').notNull().default('USD'),
  timezone: text('timezone').notNull().default('America/Los_Angeles'),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  userId: integer('user_id').references(() => users.id),
  action: text('action').notNull(), // 'lead.created', 'lead.status_updated', 'client.converted', etc.
  resourceType: text('resource_type').notNull(), // 'lead', 'client', 'email', 'proposal'
  resourceId: text('resource_id').notNull(),
  previousDataReference: jsonb('previous_data_reference'),
  newDataReference: jsonb('new_data_reference'),
  ipReference: text('ip_reference'),
  actorEmail: text('actor_email'),
  actorRole: text('actor_role'),
  outcome: text('outcome').notNull().default('success'), // success | denied | error
  reason: text('reason'),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const systemErrors = pgTable('system_errors', {
  id: serial('id').primaryKey(),
  // Null only for pre-routing/platform rows; tenant rows must stamp org (batch 6).
  organizationId: integer('organization_id').references(() => organizations.id),
  service: text('service').notNull(),
  module: text('module').notNull(),
  severity: text('severity').notNull().default('ERROR'), // INFO, WARNING, ERROR, CRITICAL
  errorCode: text('error_code'),
  friendlyMessage: text('friendly_message').notNull(),
  technicalReference: text('technical_reference'),
  status: text('status').default('OPEN'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const backgroundJobs = pgTable('background_jobs', {
  id: serial('id').primaryKey(),
  // Null only for pre-routing/platform rows; tenant rows must stamp org (batch 6).
  organizationId: integer('organization_id').references(() => organizations.id),
  jobType: text('job_type').notNull(),
  payloadReference: jsonb('payload_reference'),
  status: text('status').default('PENDING'), // PENDING, PROCESSING, COMPLETED, FAILED
  priority: text('priority').default('NORMAL'),
  attempts: integer('attempts').default(0),
  maxAttempts: integer('max_attempts').default(3),
  scheduledAt: timestamp('scheduled_at').defaultNow(),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  failedAt: timestamp('failed_at'),
});

export const leadDedupBackups = pgTable('lead_dedup_backups', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  batchId: text('batch_id').notNull().unique(),
  executedBy: text('executed_by'),
  totalScanned: integer('total_scanned').default(0),
  groupsCount: integer('groups_count').default(0),
  removedCount: integer('removed_count').default(0),
  snapshot: jsonb('snapshot').notNull(),
  restoredAt: timestamp('restored_at'),
  createdAt: timestamp('created_at').defaultNow(),
});

export const leadDedupDismissals = pgTable('lead_dedup_dismissals', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  pairKey: text('pair_key').notNull().unique(),
  leadAId: integer('lead_a_id').notNull(),
  leadBId: integer('lead_b_id').notNull(),
  reason: text('reason'),
  dismissedBy: text('dismissed_by'),
  createdAt: timestamp('created_at').defaultNow(),
});


// ==========================================
// 13b. SPRINT 2: DURABLE QUEUES, SENDER REGISTRY, AI-CALL ATTEMPTS
// ==========================================

// MCA-018/019: durable server-side outbound job queue. One row per
// SMS/call/email job; workers claim with SELECT ... FOR UPDATE SKIP LOCKED,
// heartbeat via locked_at, retry with backoff, dead-letter after
// max_attempts. idempotency_key is unique per organisation so a retried
// enqueue/campaign can never create a duplicate job. UNKNOWN provider
// outcomes park in status UNKNOWN until provider status lookup resolves
// them (MCA-019) — never blindly resent.
export const outboundJobs = pgTable(
  'outbound_jobs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    jobType: text('job_type').notNull(), // sms | ai_call | email
    status: text('status').notNull().default('PENDING'), // PENDING|RUNNING|PAUSED|SUCCEEDED|FAILED|UNKNOWN|DEAD_LETTER|CANCELLED
    campaignId: text('campaign_id'),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    idempotencyKey: text('idempotency_key').notNull(),
    payload: jsonb('payload').notNull(),
    result: jsonb('result'),
    providerRef: text('provider_ref'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    priority: integer('priority').notNull().default(0),
    runAfter: timestamp('run_after').defaultNow().notNull(),
    lockedAt: timestamp('locked_at'),
    lockedBy: text('locked_by'),
    lastError: text('last_error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    completedAt: timestamp('completed_at'),
  },
  (table) => ({
    orgIdempotencyUniqueIdx: uniqueIndex('outbound_jobs_org_idempotency_uniq').on(
      table.organizationId,
      table.idempotencyKey
    ),
    claimIdx: index('outbound_jobs_claim_idx').on(table.status, table.runAfter, table.priority),
    campaignIdx: index('outbound_jobs_campaign_idx').on(table.organizationId, table.campaignId),
  })
);

// MCA-014: sender identity registry. A number may only send when a row
// exists for the organisation with verification_status = 'verified' and
// the channel matches its registration type (toll-free verification vs
// 10DLC brand/campaign). Unverified/unregistered senders fail closed.
export const senderIdentities = pgTable(
  'sender_identities',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    phoneE164: text('phone_e164').notNull(),
    senderType: text('sender_type').notNull(), // toll_free | 10dlc | short_code | local
    channel: text('channel').notNull().default('sms'), // sms | voice | both
    verificationStatus: text('verification_status').notNull().default('unverified'), // unverified|pending|verified|rejected|suspended
    provider: text('provider').notNull().default('Telnyx'),
    messagingProfileId: text('messaging_profile_id'),
    brandId: text('brand_id'),
    campaignId: text('campaign_id'),
    verifiedAt: timestamp('verified_at'),
    notes: text('notes'),
    // MCA-030: admin-attested verification (no provider call is made by
    // this app): proof reference + who attested, when, on what evidence.
    proofReference: text('proof_reference'),
    attestedBy: text('attested_by'),
    attestedAt: timestamp('attested_at'),
    evidenceNote: text('evidence_note'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgPhoneChannelUniqueIdx: uniqueIndex('sender_identities_org_phone_channel_uniq').on(
      table.organizationId,
      table.phoneE164,
      table.channel
    ),
  })
);

// MCA-017: DB-backed AI-call attempt reservation. The unique
// (organization_id, idempotency_key) row is inserted BEFORE dialling, so a
// retry/lost response/concurrent request can never create a second call;
// ambiguous outcomes stay UNKNOWN and block redial until resolved/expired.
export const aiCallAttempts = pgTable(
  'ai_call_attempts',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id, { onDelete: 'set null' }),
    phoneE164: text('phone_e164').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull().default('RESERVED'), // RESERVED|DIALING|IN_PROGRESS|COMPLETED|FAILED|UNKNOWN|HUNG_UP
    providerCallId: text('provider_call_id'),
    hangupRequestedAt: timestamp('hangup_requested_at'),
    lastError: text('last_error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at'),
  },
  (table) => ({
    orgIdempotencyUniqueIdx: uniqueIndex('ai_call_attempts_org_idempotency_uniq').on(
      table.organizationId,
      table.idempotencyKey
    ),
    phoneStatusIdx: index('ai_call_attempts_phone_status_idx').on(
      table.organizationId,
      table.phoneE164,
      table.status
    ),
  })
);


// ==========================================
// 13c. SPRINT 3: STRIPE BILLING (MCA-027)
// ==========================================

// One current subscription row per organisation. No row = grandfathered
// 'legacy' plan (full access); a row exists only after a local trial or
// Stripe checkout/webhook sync. Dunning state (past_due_since,
// dunning_attempts, last_payment_error) drives the plan-gate grace window.
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    planId: text('plan_id').notNull(),
    status: text('status').notNull().default('incomplete'), // trialing|active|past_due|canceled|unpaid|incomplete|incomplete_expired|paused
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripePriceId: text('stripe_price_id'),
    currentPeriodStart: timestamp('current_period_start'),
    currentPeriodEnd: timestamp('current_period_end'),
    trialStart: timestamp('trial_start'),
    trialEnd: timestamp('trial_end'),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    canceledAt: timestamp('canceled_at'),
    pastDueSince: timestamp('past_due_since'),
    dunningAttempts: integer('dunning_attempts').notNull().default(0),
    lastPaymentError: text('last_payment_error'),
    lastStripeEventCreated: integer('last_stripe_event_created'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgUniqueIdx: uniqueIndex('subscriptions_organization_uniq').on(table.organizationId),
    stripeSubscriptionUniqueIdx: uniqueIndex('subscriptions_stripe_subscription_uniq').on(
      table.stripeSubscriptionId
    ),
    stripeCustomerIdx: index('subscriptions_stripe_customer_idx').on(table.stripeCustomerId),
  })
);

// Durable Stripe webhook ledger: unique stripe_event_id makes webhook
// handling idempotent across redeliveries; failed rows are re-claimed
// when Stripe retries the same event id.
export const billingEvents = pgTable(
  'billing_events',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    stripeEventId: text('stripe_event_id').notNull(),
    eventType: text('event_type').notNull(),
    status: text('status').notNull().default('processing'), // processing|processed|ignored|failed
    attempts: integer('attempts').notNull().default(1),
    lastError: text('last_error'),
    payload: jsonb('payload'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    processedAt: timestamp('processed_at'),
  },
  (table) => ({
    stripeEventUniqueIdx: uniqueIndex('billing_events_stripe_event_uniq').on(table.stripeEventId),
    orgCreatedIdx: index('billing_events_org_created_idx').on(
      table.organizationId,
      table.createdAt
    ),
  })
);

// ==========================================
// 13d. SPRINT 3: USAGE METERING (MCA-028)
// ==========================================

// One row per metered event (sms_segment, ai_call_minute, ai_tokens,
// email_sent, contact_created) in a UTC calendar-month period
// (period_key 'YYYY-MM'). The partial unique index makes recording
// idempotent per source id; repeats may only raise quantity.
export const usageRecords = pgTable(
  'usage_records',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    metric: text('metric').notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull().default('0'),
    periodKey: text('period_key').notNull(),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    idempotencyKey: text('idempotency_key'),
    metadata: jsonb('metadata'),
    occurredAt: timestamp('occurred_at').defaultNow().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    orgMetricIdemUniqueIdx: uniqueIndex('usage_records_org_metric_idem_uniq')
      .on(table.organizationId, table.metric, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    orgPeriodMetricIdx: index('usage_records_org_period_metric_idx').on(
      table.organizationId,
      table.periodKey,
      table.metric
    ),
  })
);

// First 80%/100% cap-threshold crossing per org/metric/period.
export const usageAlerts = pgTable(
  'usage_alerts',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    metric: text('metric').notNull(),
    periodKey: text('period_key').notNull(),
    thresholdPercent: integer('threshold_percent').notNull(),
    used: numeric('used', { precision: 14, scale: 3 }).notNull(),
    cap: numeric('cap', { precision: 14, scale: 3 }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    orgMetricPeriodThresholdUniqueIdx: uniqueIndex(
      'usage_alerts_org_metric_period_threshold_uniq'
    ).on(table.organizationId, table.metric, table.periodKey, table.thresholdPercent),
  })
);

// ==========================================
// 13e. SPRINT 3: SELF-SERVE ONBOARDING (MCA-029)
// ==========================================

// One row per self-serve-provisioned organisation. `steps` holds manual
// checklist completions ({stepId: {completedAt, completedByUserId,
// source}}); auto-detected steps are derived from live org data at read
// time and never written here as if they were manual. Sample mode is a
// flag + labelling only — no sample rows are seeded, so nothing fake can
// mix into real metrics (sample_data_status stays 'none').
export const onboardingState = pgTable(
  'onboarding_state',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    steps: jsonb('steps').notNull().default({}),
    sampleMode: boolean('sample_mode').notNull().default(false),
    sampleDataStatus: text('sample_data_status').notNull().default('none'), // none | labelled_only
    dismissedAt: timestamp('dismissed_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgUniqueIdx: uniqueIndex('onboarding_state_organization_uniq').on(table.organizationId),
    createdByIdx: index('onboarding_state_created_by_idx').on(table.createdByUserId),
  })
);


// ==========================================
// 13f. SPRINT 3: SENDER/DOMAIN SETUP WIZARD (MCA-030)
// ==========================================

// Email domain setup state: SPF/DKIM/DMARC checklist per organisation.
// status='verified' only via a live DNS TXT check finding all three
// records (verification_method='dns', records observed) or an admin
// attestation with evidence (verification_method='attestation', record
// statuses 'attested' — never presented as DNS-observed). No email
// sending is wired to this table.
export const domainIdentities = pgTable(
  'domain_identities',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    domain: text('domain').notNull(),
    status: text('status').notNull().default('unverified'), // unverified|pending|verified|rejected
    dkimSelector: text('dkim_selector'),
    spfStatus: text('spf_status').notNull().default('unknown'), // unknown|present|missing|attested|error
    dkimStatus: text('dkim_status').notNull().default('unknown'),
    dmarcStatus: text('dmarc_status').notNull().default('unknown'),
    spfRecord: text('spf_record'),
    dkimRecord: text('dkim_record'),
    dmarcRecord: text('dmarc_record'),
    verificationMethod: text('verification_method'), // dns | attestation
    evidenceNote: text('evidence_note'),
    attestedBy: text('attested_by'),
    attestedAt: timestamp('attested_at'),
    lastCheckedAt: timestamp('last_checked_at'),
    verifiedAt: timestamp('verified_at'),
    notes: text('notes'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgDomainUniqueIdx: uniqueIndex('domain_identities_org_domain_uniq').on(
      table.organizationId,
      table.domain
    ),
  })
);

// ==========================================
// 13g. SPRINT 4 BATCH A: LEAD MANAGEMENT (MCA-031/032)
// ==========================================
// Migration 0012 (prepared, not applied by this batch). Every table is
// organisation-scoped with FORCE RLS tenant_isolation. leads.lead_status
// remains the stage of record for the default pipeline; non-default
// pipeline assignments never rewrite it.

export const customFieldDefinitions = pgTable(
  'custom_field_definitions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    fieldType: text('field_type').notNull().default('text'), // text|number|boolean|date|select|multi_select
    options: jsonb('options').notNull().default([]),
    isRequired: boolean('is_required').notNull().default(false),
    helpText: text('help_text'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgKeyUniqueIdx: uniqueIndex('custom_field_definitions_org_key_uniq').on(
      table.organizationId,
      table.key
    ),
  })
);

export const leadCustomFieldValues = pgTable(
  'lead_custom_field_values',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    fieldDefinitionId: integer('field_definition_id')
      .references(() => customFieldDefinitions.id)
      .notNull(),
    value: jsonb('value'),
    updatedByUserId: integer('updated_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgLeadFieldUniqueIdx: uniqueIndex('lead_custom_field_values_org_lead_field_uniq').on(
      table.organizationId,
      table.leadId,
      table.fieldDefinitionId
    ),
  })
);

export const leadTags = pgTable(
  'lead_tags',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    color: text('color'),
    description: text('description'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgSlugUniqueIdx: uniqueIndex('lead_tags_org_slug_uniq').on(
      table.organizationId,
      table.slug
    ),
  })
);

export const leadTagAssignments = pgTable(
  'lead_tag_assignments',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    tagId: integer('tag_id').references(() => leadTags.id).notNull(),
    assignedByUserId: integer('assigned_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    orgLeadTagUniqueIdx: uniqueIndex('lead_tag_assignments_org_lead_tag_uniq').on(
      table.organizationId,
      table.leadId,
      table.tagId
    ),
  })
);

export const leadSegments = pgTable('lead_segments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  name: text('name').notNull(),
  description: text('description'),
  matchType: text('match_type').notNull().default('all'), // all | any
  rules: jsonb('rules').notNull().default([]),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  archivedAt: timestamp('archived_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const leadSavedViews = pgTable('lead_saved_views', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  ownerUserId: integer('owner_user_id').references(() => users.id),
  name: text('name').notNull(),
  visibility: text('visibility').notNull().default('private'), // private | org
  segmentId: integer('segment_id').references(() => leadSegments.id),
  filters: jsonb('filters').notNull().default({}),
  columns: jsonb('columns').notNull().default([]),
  sort: jsonb('sort').notNull().default({}),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const pipelines = pgTable(
  'pipelines',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description'),
    isDefault: boolean('is_default').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgSlugUniqueIdx: uniqueIndex('pipelines_org_slug_uniq').on(
      table.organizationId,
      table.slug
    ),
  })
);

export const pipelineStages = pgTable(
  'pipeline_stages',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    pipelineId: integer('pipeline_id').references(() => pipelines.id).notNull(),
    name: text('name').notNull(),
    stageKey: text('stage_key').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    color: text('color'),
    probability: integer('probability'),
    isWon: boolean('is_won').notNull().default(false),
    isLost: boolean('is_lost').notNull().default(false),
    isTerminal: boolean('is_terminal').notNull().default(false),
    slaHours: integer('sla_hours'),
    legacyStageName: text('legacy_stage_name'),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    pipelineKeyUniqueIdx: uniqueIndex('pipeline_stages_pipeline_key_uniq').on(
      table.pipelineId,
      table.stageKey
    ),
  })
);

export const leadPipelineAssignments = pgTable(
  'lead_pipeline_assignments',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    pipelineId: integer('pipeline_id').references(() => pipelines.id).notNull(),
    stageId: integer('stage_id').references(() => pipelineStages.id).notNull(),
    enteredStageAt: timestamp('entered_stage_at').defaultNow().notNull(),
    slaDueAt: timestamp('sla_due_at'),
    slaBreachedAt: timestamp('sla_breached_at'),
    escalatedAt: timestamp('escalated_at'),
    escalationLevel: integer('escalation_level').notNull().default(0),
    assignedByUserId: integer('assigned_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgLeadUniqueIdx: uniqueIndex('lead_pipeline_assignments_org_lead_uniq').on(
      table.organizationId,
      table.leadId
    ),
  })
);

export const assignmentRules = pgTable('assignment_rules', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  name: text('name').notNull(),
  ruleType: text('rule_type').notNull().default('round_robin'), // round_robin | territory
  priority: integer('priority').notNull().default(100),
  isActive: boolean('is_active').notNull().default(true),
  matchCriteria: jsonb('match_criteria').notNull().default({}),
  assigneeUserIds: jsonb('assignee_user_ids').notNull().default([]),
  lastAssignedUserId: integer('last_assigned_user_id').references(() => users.id),
  lastAssignedAt: timestamp('last_assigned_at'),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  archivedAt: timestamp('archived_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});


// Sprint 4 batch B (MCA-033): async import runs staged for the durable
// outbound_jobs queue; per-row outcomes in row_results.
export const leadImportRuns = pgTable(
  'lead_import_runs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    status: text('status').notNull().default('queued'), // queued|running|completed|completed_with_errors|failed|cancelled|blocked
    fileName: text('file_name').notNull().default('upload.csv'),
    totalRows: integer('total_rows').notNull().default(0),
    processedRows: integer('processed_rows').notNull().default(0),
    insertedCount: integer('inserted_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    mergedCount: integer('merged_count').notNull().default(0),
    duplicateCount: integer('duplicate_count').notNull().default(0),
    possibleDuplicateCount: integer('possible_duplicate_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    nextRowIndex: integer('next_row_index').notNull().default(0),
    rows: jsonb('rows').notNull().default([]),
    rowResults: jsonb('row_results').notNull().default([]),
    options: jsonb('options').notNull().default({}),
    jobId: integer('job_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    error: text('error'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    actorEmail: text('actor_email'),
    actorRole: text('actor_role'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgIdempotencyUniqueIdx: uniqueIndex('lead_import_runs_org_idempotency_uniq').on(
      table.organizationId,
      table.idempotencyKey
    ),
  })
);

// Sprint 4 batch B (MCA-033): verification flags. Local format checks are
// 'format_valid_unverified', never 'verified'; provider_* only from an
// env-configured provider response.
export const leadContactVerifications = pgTable(
  'lead_contact_verifications',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    channel: text('channel').notNull(), // phone | email
    value: text('value'),
    normalizedValue: text('normalized_value'),
    status: text('status').notNull().default('missing'),
    method: text('method').notNull().default('local_format'), // local_format | provider
    provider: text('provider'),
    flags: jsonb('flags').notNull().default([]),
    details: jsonb('details').notNull().default({}),
    checkedAt: timestamp('checked_at'),
    checkedByUserId: integer('checked_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgLeadChannelUniqueIdx: uniqueIndex(
      'lead_contact_verifications_org_lead_channel_uniq'
    ).on(table.organizationId, table.leadId, table.channel),
  })
);

export const leadEnrichments = pgTable(
  'lead_enrichments',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    provider: text('provider').notNull().default('unconfigured'),
    status: text('status').notNull().default('unavailable'), // unavailable|enriched|no_data|failed
    fields: jsonb('fields').notNull().default({}),
    derived: jsonb('derived').notNull().default({}),
    error: text('error'),
    checkedAt: timestamp('checked_at'),
    checkedByUserId: integer('checked_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgLeadProviderUniqueIdx: uniqueIndex('lead_enrichments_org_lead_provider_uniq').on(
      table.organizationId,
      table.leadId,
      table.provider
    ),
  })
);

// Sprint 4 batch B (MCA-034): manual-confirm duplicate merges with
// survivorship choices, snapshot + undo.
export const leadMergeRecords = pgTable('lead_merge_records', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  survivorLeadId: integer('survivor_lead_id').references(() => leads.id).notNull(),
  mergedLeadId: integer('merged_lead_id').references(() => leads.id).notNull(),
  status: text('status').notNull().default('merging'), // merging|completed|failed|failed_partial|undone
  dedupBatchId: text('dedup_batch_id'),
  fieldChoices: jsonb('field_choices').notNull().default({}),
  snapshot: jsonb('snapshot').notNull().default({}),
  movedCounts: jsonb('moved_counts').notNull().default({}),
  note: text('note'),
  error: text('error'),
  createdByUserId: integer('created_by_user_id').references(() => users.id),
  undoneByUserId: integer('undone_by_user_id').references(() => users.id),
  undoneAt: timestamp('undone_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Sprint 4 batch C (MCA-035): call recording METADATA ONLY. Telnyx
// stores the audio (user override); there is deliberately no audio,
// blob or download-URL column. Playback fetches from Telnyx on demand.
export const callRecordings = pgTable('call_recordings', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  leadId: integer('lead_id').references(() => leads.id),
  callId: integer('call_id').references(() => calls.id),
  provider: text('provider').notNull().default('telnyx'),
  telnyxRecordingId: text('telnyx_recording_id'),
  callControlId: text('call_control_id'),
  callSessionId: text('call_session_id'),
  callLegId: text('call_leg_id'),
  direction: text('direction'),
  fromNumber: text('from_number'),
  toNumber: text('to_number'),
  status: text('status').notNull().default('saved'), // saved|completed|failed|unavailable|unknown
  durationSeconds: integer('duration_seconds'),
  channels: text('channels'),
  disclosureStatus: text('disclosure_status').notNull().default('unknown'), // included|not_included|unknown
  recordingStartedAt: timestamp('recording_started_at'),
  recordingEndedAt: timestamp('recording_ended_at'),
  transcriptStatus: text('transcript_status').notNull().default('none'), // none|stored|failed
  transcriptText: text('transcript_text'),
  transcriptProvider: text('transcript_provider'),
  transcriptRequestedByUserId: integer('transcript_requested_by_user_id').references(() => users.id),
  transcriptStoredAt: timestamp('transcript_stored_at'),
  lastPlaybackAt: timestamp('last_playback_at'),
  lastPlaybackByUserId: integer('last_playback_by_user_id').references(() => users.id),
  sourceEventId: text('source_event_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Sprint 4 batch C (MCA-039): per-tenant number assignment. Only a
// verified sender_identities row may be assigned (service-enforced).
export const orgSenderAssignments = pgTable('org_sender_assignments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizations.id).notNull(),
  senderIdentityId: integer('sender_identity_id')
    .references(() => senderIdentities.id)
    .notNull(),
  channel: text('channel').notNull().default('sms'), // sms|voice
  purpose: text('purpose').notNull().default('default'),
  isDefault: boolean('is_default').notNull().default(true),
  assignedByUserId: integer('assigned_by_user_id').references(() => users.id),
  notes: text('notes'),
  archivedAt: timestamp('archived_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Sprint 4 batch C (MCA-039): campaign builder + per-recipient outcomes.
export const campaigns = pgTable(
  'campaigns',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    name: text('name').notNull(),
    channel: text('channel').notNull(), // sms|email
    status: text('status').notNull().default('draft'), // draft|scheduled|running|paused|cancelled|completed|failed
    segmentId: integer('segment_id').references(() => leadSegments.id),
    audienceType: text('audience_type').notNull().default('segment'), // segment|lead_ids
    leadIds: jsonb('lead_ids').notNull().default([]),
    senderIdentityId: integer('sender_identity_id').references(() => senderIdentities.id),
    fromNumber: text('from_number'),
    fromEmail: text('from_email'),
    fromName: text('from_name'),
    domainIdentityId: integer('domain_identity_id').references(() => domainIdentities.id),
    subject: text('subject'),
    messageTemplate: text('message_template').notNull(),
    kind: text('kind').notNull().default('marketing'), // marketing|transactional
    scheduledAt: timestamp('scheduled_at'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    audienceCount: integer('audience_count').notNull().default(0),
    eligibleCount: integer('eligible_count').notNull().default(0),
    blockedCount: integer('blocked_count').notNull().default(0),
    blockedReasons: jsonb('blocked_reasons').notNull().default({}),
    idempotencyKey: text('idempotency_key'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgIdempotencyUniqueIdx: uniqueIndex('campaigns_org_idempotency_uniq').on(
      table.organizationId,
      table.idempotencyKey
    ),
  })
);

export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    campaignId: integer('campaign_id')
      .references(() => campaigns.id)
      .notNull(),
    leadId: integer('lead_id').references(() => leads.id).notNull(),
    channel: text('channel').notNull(),
    destination: text('destination').notNull(),
    status: text('status').notNull().default('pending'), // pending|queued|blocked|sent|failed|unknown|cancelled
    blockCode: text('block_code'),
    blockReason: text('block_reason'),
    jobId: integer('job_id'),
    providerRef: text('provider_ref'),
    outcomeAt: timestamp('outcome_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgCampaignLeadUniqueIdx: uniqueIndex('campaign_recipients_org_campaign_lead_uniq').on(
      table.organizationId,
      table.campaignId,
      table.leadId
    ),
  })
);

// Sprint 4 batch C (MCA-046): email consent / suppression / attempts.
export const emailConsents = pgTable(
  'email_consents',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id),
    email: text('email').notNull(),
    normalizedEmail: text('normalized_email').notNull(),
    status: text('status').notNull().default('granted'), // granted|revoked
    source: text('source').notNull(),
    method: text('method'),
    scope: text('scope'),
    proof: text('proof'),
    capturedAt: timestamp('captured_at'),
    expiresAt: timestamp('expires_at'),
    revokedAt: timestamp('revoked_at'),
    recordedByUserId: integer('recorded_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgEmailUniqueIdx: uniqueIndex('email_consents_org_email_uniq').on(
      table.organizationId,
      table.normalizedEmail
    ),
  })
);

export const emailSuppressions = pgTable(
  'email_suppressions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    email: text('email').notNull(),
    normalizedEmail: text('normalized_email').notNull(),
    reason: text('reason').notNull().default('manual'), // unsubscribe|bounce|complaint|manual|invalid
    source: text('source').notNull().default('manual'),
    detail: text('detail'),
    suppressedAt: timestamp('suppressed_at'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    liftedAt: timestamp('lifted_at'),
    liftedByUserId: integer('lifted_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgEmailUniqueIdx: uniqueIndex('email_suppressions_org_email_uniq').on(
      table.organizationId,
      table.normalizedEmail
    ),
  })
);

export const emailSendAttempts = pgTable(
  'email_send_attempts',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id').references(() => organizations.id).notNull(),
    leadId: integer('lead_id').references(() => leads.id),
    campaignId: integer('campaign_id').references(() => campaigns.id),
    campaignRecipientId: integer('campaign_recipient_id').references(
      () => campaignRecipients.id
    ),
    jobId: integer('job_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    toEmail: text('to_email').notNull(),
    fromEmail: text('from_email').notNull(),
    fromName: text('from_name'),
    subject: text('subject').notNull(),
    bodyText: text('body_text').notNull(),
    bodyHtml: text('body_html'),
    kind: text('kind').notNull().default('marketing'),
    status: text('status').notNull().default('queued'), // queued|sending|sent|failed|blocked|unknown|cancelled
    provider: text('provider'),
    providerMessageId: text('provider_message_id'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    sentAt: timestamp('sent_at'),
    createdByUserId: integer('created_by_user_id').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgIdempotencyUniqueIdx: uniqueIndex('email_send_attempts_org_idempotency_uniq').on(
      table.organizationId,
      table.idempotencyKey
    ),
  })
);

// ==========================================
// 14. RELATIONS DEFINITIONS
// ==========================================
export const organizationsRelations = relations(organizations, ({ many }) => ({
  users: many(users),
  leads: many(leads),
  clients: many(clients),
}));

export const usersRelations = relations(users, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [users.organizationId],
    references: [organizations.id],
  }),
  assignedLeads: many(leads),
  notes: many(crmNotes),
}));

export const leadsRelations = relations(leads, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [leads.organizationId],
    references: [organizations.id],
  }),
  details: one(leadDetails, {
    fields: [leads.id],
    references: [leadDetails.leadId],
  }),
  audits: many(leadAudits),
  scores: many(leadScores),
  aiContent: many(aiContent),
  emails: many(emailMessages),
  calls: many(calls),
  sms: many(smsMessages),
  notes: many(crmNotes),
  activities: many(activities),
  tasks: many(tasks),
  client: one(clients, {
    fields: [leads.id],
    references: [clients.leadId],
  }),
}));

export const clientsRelations = relations(clients, ({ one, many }) => ({
  lead: one(leads, {
    fields: [clients.leadId],
    references: [leads.id],
  }),
  services: many(clientServices),
  contracts: many(clientContracts),
  renewals: many(clientRenewals),
  healthScores: many(clientHealthScores),
  revenueRecords: many(revenueRecords),
}));

export const smsMessagesRelations = relations(smsMessages, ({ one, many }) => ({
  lead: one(leads, {
    fields: [smsMessages.leadId],
    references: [leads.id],
  }),
  readStates: many(smsReadStates),
}));

export const smsReadStatesRelations = relations(smsReadStates, ({ one }) => ({
  smsMessage: one(smsMessages, {
    fields: [smsReadStates.smsMessageId],
    references: [smsMessages.id],
  }),
  lead: one(leads, {
    fields: [smsReadStates.leadId],
    references: [leads.id],
  }),
  user: one(users, {
    fields: [smsReadStates.userId],
    references: [users.id],
  }),
}));

export const smsConversationAnalysesRelations = relations(smsConversationAnalyses, ({ one }) => ({
  lead: one(leads, {
    fields: [smsConversationAnalyses.leadId],
    references: [leads.id],
  }),
}));
