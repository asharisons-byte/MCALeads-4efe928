# Sprint 6 notes — API / portal (batch A)

Branch: `sprint-6/api-portal` (tree = Sprint 5 merged + 0012 runner
fix; production 0012+0013 applied clean). Batch A: MCA-044 AI cost
ledger + PII redaction, MCA-051 attribution + cost-per-meeting.
Later batches append to this file. **Nothing here is deployed.**
Migration 0014 is Batch D's job — this file records the exact
table/column contract the code expects so D can build the hardened
migration to match. No real keys, sends or calls were made.

## MCA-044 — AI cost ledger + budgets + model routing + PII redaction

### Cost ledger (real metering only)

- Entries derive **only** from `usage_records` (sms_segment,
  ai_call_minute, ai_tokens, email_sent). Sync is idempotent per
  source usage record (`ai_cost_entries.usage_record_id`); a raised
  quantity (e.g. AI call duration reported late) updates the entry
  in place. Sync runs on ledger/budget/attribution reads.
- Provider/model/agent come from usage `metadata`
  (`provider`/`providerName`, `model`, `agentKey`/`agent`/`agentId`)
  when the metering path reported them; otherwise NULL =
  "unreported", never guessed. Current metering paths mostly do not
  report them, so expect NULLs until they do.
- Cost = quantity × operator env rate, reusing the MCA-042 rates:
  `COST_PER_SMS_SEGMENT_USD`, `COST_PER_AI_CALL_MINUTE_USD`,
  `COST_PER_AI_TOKEN_USD`, `COST_PER_EMAIL_USD`. No rate =
  `unit_rate_usd`/`cost_usd` NULL, `rate_source='unconfigured'`,
  totals labelled partial/unknown. Nothing is estimated.
- Pre-0014: ledger reads compute live from metering with
  `storeAvailable=false`; nothing persisted, nothing fabricated.

### Budgets + enforcement hook

- Per-org monthly budgets (`ai_budgets`): limit USD, alert threshold
  % (default 80), enforcement `block_ai` | `alert_only`.
- Threshold crossings write `ai_budget_alerts` (unique per
  budget/period/threshold) + audit `ai_budget.threshold_alert`.
  No alert email is sent.
- `checkAiBudget()` in `src/server/aiCostService.ts` is the
  enforcement hook, wired into the two AI-spend service paths:
  AI SMS draft generation (`generateAiSmsDraft`, draft recorded
  `blocked`, provider never called) and Sophia eval runs
  (`runEvals`, run marked failed, provider never called).
  Denials: `AI_BUDGET_EXCEEDED` (spend ≥ limit),
  `AI_BUDGET_UNVERIFIABLE` (blocking budget exists but cost is
  incomplete/unrated — fail closed), both audited
  (`ai_budget.block`, outcome denied). **Core CRM is never
  blocked.** Alert-only budgets never block. No budget = no block.
- Pre-0014 store unavailable: grandfathered legacy org is allowed
  (no budget can exist — config mutations fail closed 503, so
  nothing to enforce; legacy is never locked out). Non-legacy orgs
  fail closed (`AI_BUDGET_STORE_UNAVAILABLE`), mirroring the
  usage-cap check.

### Model routing policy

- Per-org per-task policy (`ai_model_routing_policies`, unique
  org+task_type): preferred provider/model + fallback model.
  Task types: `sms_draft`, `sophia_eval`, `ai_call`, `summarise`,
  `classification` (other lowercase labels accepted).
- Resolution: org policy → env `AI_MODEL_<TASK>` → `AI_MODEL_DEFAULT`
  → honest `unavailable`. The resolved preference is passed to the
  AI SMS provider as `preferredModel`; the provider decides what
  runs and its reported model is what gets recorded.

### PII redaction

- Per-org policy (`pii_redaction_policies`, one row per org):
  fields subset of `phone|email|contact_name|business_name|address`,
  switches `apply_to_logs|apply_to_exports|apply_to_prompts`,
  mask style `full` (`[redacted:phone]`) or `partial`
  (`***0101`, `a***@domain`).
- **Default (no row): phone+email redacted in logs and prompts;
  export redaction opt-in** (exports are an explicit
  permission-gated audited action; default-on would break the
  legitimate SMS export). Stored lead data is **never** changed by
  the policy.
- Wired central paths:
  - Logs/audit: `auditCalling` masks `newData` per policy (actor
    identity fields stay intact for accountability);
    `logRedacted()` helper for console logs.
  - AI prompts: AI SMS prompt, lead payload and inbound text sent
    to the provider (and the stored prompt trace) are redacted
    copies, including exact known-value replacement for the lead's
    own name/business/phone/email.
  - Exports: SMS export rows redacted when the org enables
    `apply_to_exports`; redacted exports audited
    (`sms.export.redacted`, field list only, never values).
- Policy changes audited (`pii.policy.update` with previous/next).
- Explicit destructive action (the only stored-data redaction):
  `POST /api/ai-cost/leads/:id/redact-pii` — `aiops.manage` route +
  `leads.delete` permission + exact confirm `REDACT_LEAD_PII`;
  masks contact name/phone/phone_e164/email/address, leaves
  business name + pipeline data, audited (`pii.lead.redact`, field
  list only). Cross-org lead = 404.

## MCA-051 — Attribution + cost-per-meeting

- Funnel from real events, cohort = leads created in the period:
  contacted = past `New Lead` or first connection attempt recorded;
  replied = inbound unified-inbox item in period; meeting =
  `appointment_booked` call disposition in period; won =
  `Won`/`Retainer` stage. Definitions returned in the API payload.
- Breakdowns: by `lead_source`, by campaign (campaign_recipients
  join: sent/replied/meetings/won), by sequence (enrolments join).
- Cost-per-meeting = period ledger cost / meetings booked in the
  period (all leads). NULL with reason when cost unknown/incomplete
  or zero meetings.
- Campaign ROI only when metering metadata carries `campaignId`
  (cost attributable) **and** won leads exist; uses won leads'
  estimated value, labelled an estimate, never revenue. Otherwise
  NULL with the reason.
- Report definitions (`attribution_report_definitions`): name,
  monthly, optional 5-field cron text, recipients (stored only).
  Snapshots (`attribution_report_snapshots`) generated on demand,
  payload = full attribution view, `delivery_status='not_sent'`.
  **No scheduler and no email sending in batch A** — scheduled
  delivery may only use the existing gated email path (MCA-046) in
  a later batch.

## API (authenticated, org-scoped, audited mutations, rate-limited)

Mutations under `/api/ai-cost/*` + `/api/attribution/*` are
rate-limited (60/min, `ai-cost-attribution-mutations` bucket).
Reads degrade pre-0014 (`storeAvailable=false`); mutations fail
closed with coded 503 `COST_ATTRIBUTION_STORE_UNAVAILABLE`.
Cross-org ids answer 404.

| Route | Permission | Notes |
|---|---|---|
| `GET /api/ai-cost/ledger?period=YYYY-MM` | aiops.manage | syncs + summarises |
| `GET /api/ai-cost/budgets` | aiops.manage | statuses + alerts |
| `POST /api/ai-cost/budgets` | aiops.manage + plan | |
| `PATCH /api/ai-cost/budgets/:id` | aiops.manage + plan | |
| `DELETE /api/ai-cost/budgets/:id` | aiops.manage + plan | archive |
| `GET /api/ai-cost/model-routing` | aiops.manage | policies + resolved |
| `PUT /api/ai-cost/model-routing` | aiops.manage + plan | upsert per task |
| `GET /api/ai-cost/pii-policy` | aiops.manage | |
| `PUT /api/ai-cost/pii-policy` | aiops.manage + plan | audited |
| `POST /api/ai-cost/leads/:id/redact-pii` | aiops.manage + plan + leads.delete + confirm | destructive, audited |
| `GET /api/attribution?period=YYYY-MM` | aiops.use | funnel + CPM |
| `GET /api/attribution/reports` | aiops.manage | definitions + snapshots |
| `POST /api/attribution/reports` | aiops.manage + plan | |
| `DELETE /api/attribution/reports/:id` | aiops.manage + plan | archive |
| `POST /api/attribution/reports/snapshot` | aiops.manage + plan | not_sent |

UI: `CostAttributionPanel` embedded at the foot of the AI Ops tab
(Lead Management), honest unknown/unreported/not_sent states.

## Schema contract for migration 0014 (Batch D)

All tables: `id serial PRIMARY KEY`,
`organization_id integer NOT NULL` (FK to organizations),
`created_at timestamp NOT NULL DEFAULT now()`,
`updated_at timestamp NOT NULL DEFAULT now()` (plain `timestamp`
like 0012/0013 — corrected in Batch D; this contract originally
said timestamp, code writes JS Dates either way), FORCE RLS +
`tenant_isolation` policy like 0013. Code:
`src/db/costAttributionRepository.ts` (spec-driven, org-scoped,
in-memory mirror). Column names below are exact.

### ai_cost_entries
`period_key text NOT NULL`, `metric text NOT NULL`,
`provider text`, `model text`, `agent_key text`,
`quantity numeric NOT NULL`, `unit text NOT NULL`,
`unit_rate_usd numeric`, `cost_usd numeric`,
`currency text NOT NULL DEFAULT 'USD'`,
`usage_record_id integer` (FK usage_records),
`source_type text`, `source_id text`, `idempotency_key text`,
`rate_source text NOT NULL`, `metadata jsonb`,
`occurred_at timestamp`.
**Unique (organization_id, usage_record_id)** — code upserts
`ON CONFLICT (organization_id, usage_record_id) DO UPDATE`.
Index (organization_id, period_key).

### ai_budgets
`name text NOT NULL`, `period_type text NOT NULL DEFAULT 'monthly'`,
`monthly_limit_usd numeric NOT NULL`,
`alert_threshold_percent integer NOT NULL DEFAULT 80`,
`enforcement text NOT NULL DEFAULT 'block_ai'`,
`is_active boolean NOT NULL DEFAULT true`,
`created_by_user_id integer`, `archived_at timestamp`.

### ai_budget_alerts
`budget_id integer NOT NULL` (FK ai_budgets),
`period_key text NOT NULL`, `threshold_percent integer NOT NULL`,
`spent_usd numeric NOT NULL`, `limit_usd numeric NOT NULL`.
**Unique (organization_id, budget_id, period_key, threshold_percent)**
— code inserts `ON CONFLICT (...) DO NOTHING`.

### ai_model_routing_policies
`task_type text NOT NULL`, `preferred_provider text`,
`preferred_model text`, `fallback_model text`,
`is_active boolean NOT NULL DEFAULT true`,
`updated_by_user_id integer`.
**Unique (organization_id, task_type)** — upsert DO UPDATE.

### pii_redaction_policies
`fields jsonb NOT NULL DEFAULT '[]'`,
`apply_to_logs boolean NOT NULL DEFAULT true`,
`apply_to_exports boolean NOT NULL DEFAULT false`,
`apply_to_prompts boolean NOT NULL DEFAULT true`,
`mask_style text NOT NULL DEFAULT 'full'`,
`is_active boolean NOT NULL DEFAULT true`,
`updated_by_user_id integer`.
**Unique (organization_id)** — upsert DO UPDATE.

### attribution_report_definitions
`name text NOT NULL`, `period_type text NOT NULL DEFAULT 'monthly'`,
`schedule_cron text`, `recipients jsonb NOT NULL DEFAULT '[]'`,
`is_active boolean NOT NULL DEFAULT true`,
`created_by_user_id integer`, `archived_at timestamp`.

### attribution_report_snapshots
`definition_id integer` (FK attribution_report_definitions),
`period_key text NOT NULL`, `payload jsonb NOT NULL`,
`delivery_status text NOT NULL DEFAULT 'not_sent'`,
`delivery_note text`, `generated_by_user_id integer`.

## Env names (documented in .env.example, names only)

Reused: `COST_PER_SMS_SEGMENT_USD`, `COST_PER_AI_CALL_MINUTE_USD`,
`COST_PER_AI_TOKEN_USD`, `COST_PER_EMAIL_USD`.
New (optional model-routing defaults, model names only):
`AI_MODEL_DEFAULT`, `AI_MODEL_SMS_DRAFT`, `AI_MODEL_SOPHIA_EVAL`,
`AI_MODEL_AI_CALL`, `AI_MODEL_SUMMARISE`, `AI_MODEL_CLASSIFICATION`.

## Residuals / honest limits

- Metering paths do not yet report provider/model/agent or
  campaignId in usage metadata, so those ledger/ROI fields are
  NULL/unknown until the metering call sites pass them. The ledger
  and ROI code already consumes them when present.
- Budget hook covers AI SMS drafts + Sophia evals. AI call start
  (server.ts / power dialer) still relies on plan caps; wiring
  `checkAiBudget` there is a follow-up if wanted.
- Report scheduling/email delivery not wired (definitions +
  on-demand not_sent snapshots only, per spec).
- Redaction covers audit payloads, AI SMS prompts and SMS export;
  other console logs / exports are not centrally redacted
  (`logRedacted` helper available).
- Migration 0014 not written (Batch D); pre-migration behaviour is
  degrade-reads / fail-closed-mutations as described.

---

# Sprint 6 batch B — MCA-049 public API/OAuth/webhooks, MCA-050 connectors

## MCA-049 — Public API + API keys/OAuth + webhook subscriptions

- Versioned REST API `/api/v1/*`: leads (list/get/create/patch),
  segments (list/create/patch/archive/evaluate), campaigns
  (list/create-draft/get/launch/pause/resume/cancel), conversations
  (list/thread/patch/read/reply). Reuses existing org-scoped services
  (leadManagementService, campaignService, sequenceInboxService);
  credential resolves exactly one org, cross-org ids = 404, RLS org
  context set per request. API actor role `API_CLIENT` (org-wide lead
  visibility like a manager, bounded by scopes); audit actor is
  `api_key:<prefix>` / `oauth:<clientId>` with creator user id.
- Scopes: `leads:read|write`, `segments:read|write`,
  `campaigns:read|write`, `conversations:read|write`. Plan gate:
  `api_access` feature on management mutations, token issuance and
  every public-API request (grandfathered legacy passes).
- API keys: `mca_live_…`, shown once, stored SHA-256 hash + 17-char
  prefix only; expiry, revocation, last-used (time+IP), per-key rate
  limit (default 120/min, per-instance fixed window like the existing
  route limiter; coarse 600/min route damper in security.ts).
  `X-Api-Key` or `Authorization: Bearer mca_live_…`.
- OAuth client-credentials: `mca_client_…` / `mca_secret_…` (secret
  hashed, shown once); `POST /api/v1/oauth/token` (form or JSON, or
  HTTP Basic) issues HS256 JWTs via jose (iss `mca-leads-suite`, aud
  `mca-public-api`, TTL env-clamped 60–3600s, default 900). Without
  `MCA_OAUTH_SIGNING_SECRET` (≥32 chars) token issuance is 503
  `OAUTH_NOT_CONFIGURED` and API keys still work. Token use re-loads
  the client row: revocation/expiry/scope-narrowing apply immediately;
  effective scopes = token ∩ current client scopes.
- Gates cannot be bypassed: campaign creation via API is a draft that
  sends nothing; launch goes through `launchCampaign` (per-recipient
  consent/compliance/sender/plan evaluation, blocked recorded);
  conversation reply goes through `replyInInbox` gated senders.
- Webhooks: org registers public-https URL (private/loopback refused,
  same SSRF posture as workflow webhook-out) + events
  (`lead.created|updated`, `segment.created`,
  `campaign.created|launched`, `conversation.reply|outbound`,
  `meeting.booked`). Signing secret `whsec_…` shown once, stored only
  as AES-256-GCM ciphertext under `MCA_ENCRYPTION_MASTER_KEY`;
  creation refuses (503 `ENCRYPTION_NOT_CONFIGURED`) without it —
  plaintext is never stored. Signature:
  `X-MCA-Signature: sha256=<HMAC_SHA256(secret, "<X-MCA-Timestamp>.<raw body>")>`
  plus `X-MCA-Event/-Event-Id/-Delivery-Id` (dedupe on event id).
- Delivery: durable queue (`webhook_delivery` jobs, drain handler
  registered in sprint2Routes), delivery log rows, 5 attempts.
  2xx = delivered; 5xx/408/429/network = failed + queue backoff;
  other 4xx / inactive subscription / undecryptable secret =
  dead_letter (terminal, recorded); timeout = `unknown` +
  `UnknownOutcomeError` parked (never blind-retried; manual
  redeliver endpoint is the operator decision, audited).
- Event points wired: API lead create/update, segment create,
  campaign create/launch, conversation reply (outbound),
  `handleInboundReply` (conversation.reply, idempotent per external
  ref), meeting booked. UI-created leads etc. do not emit yet
  (residual).
- OpenAPI 3.1 at `GET /api/v1/openapi.json` (unauthenticated, shapes
  only) + docs section in the UI panel.
- Audit: `api_key.create|revoke`, `oauth_client.create|revoke`,
  `oauth.token_issue`, `webhook_subscription.create|update`,
  `webhook_delivery.redeliver`, `api.lead|segment|campaign|conversation.*`
  mutations. Secrets never in audit payloads/logs/responses after
  creation.
- Pre-0014: management reads degrade `storeAvailable=false`,
  mutations coded 503, credential auth fails closed (store lookup
  throws). In-memory mirror = tests/dev only, identical semantics.

## MCA-050 — Calendar + CRM connectors

- Framework: per-org `connector_configs` (one active per type),
  honest status `not_configured|configured|error|disabled` with
  reason, `connector_sync_logs` for every attempt (queued / success /
  failed / unknown / conflict / skipped_unconfigured — failures
  visible, never silent), last-write-wins conflicts recorded with
  overwritten fields. Syncs run as `connector_sync` durable jobs.
- Google Calendar: env OAuth client
  (`GOOGLE_CALENDAR_CLIENT_ID|SECRET|REDIRECT_URI`) + per-org refresh
  token stored only encrypted (fail closed without master key).
  Adapter uses documented Calendar API v3 shape: token refresh at
  `oauth2.googleapis.com/token`, create
  `POST /calendar/v3/calendars/{calendarId}/events`
  `{summary,description,start/end{dateTime,timeZone},attendees}`,
  list `GET …/events?timeMin&singleEvents=true`. Mocked-fetch tested;
  no live Google call made. Timeout = UNKNOWN-parked job.
- Meeting booked: `appointment_booked` disposition in power dialer
  (`recordDialerDisposition`, returns `meetingSync`) and Sophia sync
  (`syncAgentCallResult`) call `onMeetingBooked` (lazy import, never
  throws into the disposition path): idempotent `calendar_events`
  row (unique org+source_type+source_id), queued connector sync,
  `meeting.booked` webhook. Unconfigured Google = event
  `not_configured` + `skipped_unconfigured` log; manual re-sync
  endpoint/UI button. Default start = +24h, 30 min, unless
  `meetingStartsAt` supplied — disposition carries no meeting time
  today (residual).
- Generic CRM: outbound signed webhook (`lead.sync`, same HMAC
  scheme, unsigned refused), CSV export/import with field-mapping
  config (external → MCA lead field, validated targets; import
  match by email/phone in-org, last-write-wins + conflict log;
  1000-row/2MB caps), inbound webhook
  `POST /api/integrations/connectors/generic-crm/inbound/:organizationId`
  HMAC-verified over `<timestamp>.<raw body>` with 5-minute window,
  fail-closed 503 unconfigured / 401 bad signature, upsert +
  conflict log. Inbound secret generated/shown once, stored encrypted.
- HubSpot / Salesforce / GoHighLevel / Zapier: **no invented provider
  integration** — documented extension points labelled
  not-configured in overview/UI; config save returns 501
  `CONNECTOR_NOT_AVAILABLE` with the generic-webhook/CSV guidance
  (Zapier can use webhook subscriptions + API keys today).

## API (batch B)

Management: Firebase auth + `integrations.manage`; mutations also
plan `api_access`; rate-limited 60/min mutations. Public API:
credential + scope + per-credential rate limit + plan; coarse
600/min route damper.

| Route | Auth | Notes |
|---|---|---|
| `GET /api/integrations/api/overview` | integrations.manage | keys/clients/subs/deliveries, no secrets |
| `POST /api/integrations/api/keys` | + plan | key shown once |
| `POST /api/integrations/api/keys/:id/revoke` | + plan | cross-org 404 |
| `POST /api/integrations/api/oauth-clients` | + plan | secret shown once |
| `POST /api/integrations/api/oauth-clients/:id/revoke` | + plan | kills live tokens |
| `POST /api/integrations/api/webhooks` | + plan | signing secret shown once |
| `PATCH /api/integrations/api/webhooks/:id` | + plan | pause/resume/archive |
| `POST /api/integrations/api/webhook-deliveries/:id/redeliver` | + plan | not for delivered |
| `GET /api/integrations/connectors/overview` | integrations.manage | statuses+reasons, sync logs, calendar events |
| `PUT /api/integrations/connectors/:connectorType` | + plan | google_calendar / generic_crm; others 501 |
| `GET /api/integrations/connectors/google-calendar/events` | integrations.manage | honest unconfigured |
| `POST /api/integrations/connectors/calendar-events` | + plan | manual event + queued sync |
| `POST /api/integrations/connectors/calendar-events/:id/resync` | + plan | |
| `POST /api/integrations/connectors/generic-crm/sync-lead` | + plan | queued outbound sync |
| `GET /api/integrations/connectors/generic-crm/export.csv` | integrations.manage | mapped headers |
| `POST /api/integrations/connectors/generic-crm/import` | + plan | conflict log |
| `POST /api/integrations/connectors/generic-crm/inbound/:organizationId` | HMAC signature | fail closed |
| `GET /api/v1/openapi.json` | none | shapes only |
| `POST /api/v1/oauth/token` | client credentials | 503 unconfigured |
| `GET/POST /api/v1/leads`, `GET/PATCH /api/v1/leads/:id` | leads:read/write | cross-org 404, dupe 409 |
| `GET/POST /api/v1/segments`, `PATCH/DELETE /api/v1/segments/:id`, `GET /api/v1/segments/:id/evaluate` | segments:read/write | |
| `GET/POST /api/v1/campaigns`, `GET /api/v1/campaigns/:id`, `POST …/launch|pause|resume|cancel` | campaigns:read/write | create=draft |
| `GET /api/v1/conversations`, `GET/PATCH /api/v1/conversations/:id`, `POST …/read|reply` | conversations:read/write | reply gated |

UI: `ApiIntegrationsPanel` as the "API & Connectors" tab in
IntegrationsView (keys/OAuth/webhooks create-revoke show-once,
delivery log + redeliver, connector statuses/reasons, Google +
generic-CRM config, CSV import/export, calendar events + re-sync,
sync log, OpenAPI link, honest not-configured labels).

## Schema contract additions for migration 0014 (Batch D)

Same conventions as batch A: `id serial PRIMARY KEY`,
`organization_id integer NOT NULL` FK organizations,
`created_at/updated_at timestamp NOT NULL DEFAULT now()`,
FORCE RLS + `tenant_isolation` like 0013. Code:
`src/db/publicApiRepository.ts`. Column names exact. Auth lookups
(`findApiKeysByPrefixServiceLookup`,
`findOAuthClientsByClientIdServiceLookup`) run in service context
before an org is known — the RLS policy must permit service-context
reads like the Sophia-agent lookup tables do.

### api_keys
`name text NOT NULL`, `key_prefix text NOT NULL`,
`key_hash text NOT NULL`, `scopes jsonb NOT NULL DEFAULT '[]'`,
`rate_limit_per_minute integer NOT NULL DEFAULT 120`,
`expires_at timestamp`, `revoked_at timestamp`,
`last_used_at timestamp`, `last_used_ip text`,
`created_by_user_id integer`.
Index (key_prefix) for auth lookup; index (organization_id).

### oauth_clients
`name text NOT NULL`, `client_id text NOT NULL`,
`client_secret_hash text NOT NULL`, `scopes jsonb NOT NULL DEFAULT '[]'`,
`rate_limit_per_minute integer NOT NULL DEFAULT 120`,
`expires_at timestamp`, `revoked_at timestamp`,
`last_used_at timestamp`, `created_by_user_id integer`.
**Unique (client_id)** — code inserts
`ON CONFLICT (client_id) DO NOTHING`.

### webhook_subscriptions
`name text NOT NULL`, `url text NOT NULL`,
`events jsonb NOT NULL DEFAULT '[]'`,
`secret_encrypted text NOT NULL`, `secret_prefix text NOT NULL`,
`is_active boolean NOT NULL DEFAULT true`,
`last_delivery_at timestamp`, `last_delivery_status text`,
`created_by_user_id integer`, `archived_at timestamp`.

### webhook_deliveries
`subscription_id integer NOT NULL` (FK webhook_subscriptions),
`event_type text NOT NULL`, `event_id text NOT NULL`,
`payload jsonb NOT NULL`, `status text NOT NULL DEFAULT 'pending'`,
`attempts integer NOT NULL DEFAULT 0`,
`max_attempts integer NOT NULL DEFAULT 5`,
`next_attempt_at timestamp`, `last_attempt_at timestamp`,
`response_status integer`, `last_error text`, `job_id integer`,
`delivered_at timestamp`, `idempotency_key text NOT NULL`.
**Unique (organization_id, idempotency_key)** — code inserts
`ON CONFLICT (organization_id, idempotency_key) DO NOTHING`.
Index (organization_id, subscription_id), (organization_id, status).

### connector_configs
`connector_type text NOT NULL`, `name text NOT NULL`,
`status text NOT NULL DEFAULT 'not_configured'`,
`config jsonb NOT NULL DEFAULT '{}'`, `secret_encrypted text`,
`secret_prefix text`, `last_sync_at timestamp`,
`last_sync_status text`, `last_error text`,
`created_by_user_id integer`, `archived_at timestamp`.
Index (organization_id, connector_type). One active config per
(org, type) is enforced in code, not a DB unique (archived rows kept).

### connector_sync_logs
`connector_config_id integer` (FK connector_configs),
`connector_type text NOT NULL`, `direction text NOT NULL`,
`entity_type text NOT NULL`, `entity_id text`,
`action text NOT NULL`, `status text NOT NULL`,
`conflict jsonb`, `detail jsonb`, `error text`, `job_id integer`.
Index (organization_id, connector_type), (organization_id, status).

### calendar_events
`connector_config_id integer` (FK connector_configs),
`lead_id integer`, `source_type text NOT NULL`,
`source_id text NOT NULL`, `title text NOT NULL`, `description text`,
`starts_at timestamp NOT NULL`, `ends_at timestamp NOT NULL`,
`timezone text`, `attendees jsonb NOT NULL DEFAULT '[]'`,
`external_event_id text`, `external_calendar_id text`,
`status text NOT NULL DEFAULT 'pending_sync'`,
`last_synced_at timestamp`, `sync_error text`.
**Unique (organization_id, source_type, source_id)** — code inserts
`ON CONFLICT (organization_id, source_type, source_id) DO NOTHING`.

Job types: `webhook_delivery` + `connector_sync` added to the
`JobType` union; `outbound_jobs.job_type` is plain text (no check
constraint to widen). Payloads carry ids only
(`{deliveryId}` / `{kind, calendarEventId|leadId}`).

## Env names (batch B, documented in .env.example, names only)

`MCA_OAUTH_SIGNING_SECRET`, `MCA_OAUTH_TOKEN_TTL_SECONDS`,
`MCA_ENCRYPTION_MASTER_KEY`, `MCA_WEBHOOK_TIMEOUT_MS`,
`GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`,
`GOOGLE_CALENDAR_REDIRECT_URI`.

## Residuals / honest limits (batch B)

- No live Google Calendar / webhook receiver / CRM endpoint was
  called; adapters are mocked-fetch tested against documented shapes.
  Google OAuth consent flow (redirect → code → refresh token) is not
  built: operator pastes the refresh token into the UI (stored
  encrypted). `GOOGLE_CALENDAR_REDIRECT_URI` is required env for
  future consent flow + config honesty.
- Webhook events emit from API mutations, inbound reply and meeting
  booked only; UI-originated lead/segment/campaign changes do not
  emit yet.
- Meeting start time defaults to +24h/30min (dispositions carry no
  meeting time; `meetingStartsAt` accepted on disposition/sync input).
- Per-credential rate limits are per-instance (serverless), like the
  existing route limiter — abuse damper, not a global quota.
- CSV import matches existing leads by email/phone over the first
  25k org leads; larger orgs need a targeted lookup follow-up.
- HubSpot/Salesforce/GHL/Zapier remain extension points (501 +
  labelled), generic webhook/CSV is the working path.
- Migration 0014 not written (Batch D); pre-migration behaviour is
  degrade-reads / fail-closed-mutations / fail-closed-auth.

---

# Sprint 6 batch C — client portal + help/status/support

Branch: `sprint-6/api-portal`, on top of batch B (`0cd05b6`).
Batch C: MCA-052 client portal server-side, MCA-054 help centre /
status / support. **Nothing here is deployed.** Migration 0014 is
still Batch D's job — exact contract below. No real keys, sends,
calls or emails were made.

## MCA-052 — Client portal rebuilt server-side (legacy hidden)

### What existed and was hidden

The pre-existing portal was **entirely browser-side**:
`src/services/clientPortalService.ts` kept users/orgs/requests/
approvals/documents/messages/sessions in `localStorage`, "PINs" were
base64 (`encodeClientPin`), and `verifyClientPin` returned **true
when no PIN hash was stored**. Anyone with browser access could read
or forge portal state; there was no server-side org/grant scoping at
all. It could not be secured, so it is hidden:

- `App.tsx` no longer imports/renders `ClientPortalAgencyHub`,
  `ClientPortalLayout` or `ClientLoginView`; the Client Portal tab
  renders the new server-backed `PortalAdminPanel`.
- The `ClientDetailModal` "Client Portal (Phase 4B)" tab and its
  localStorage management code are removed; `AuditsProposalsView`
  no longer carries a launch-portal callback. Verified: the legacy
  localStorage keys no longer appear in the production bundle.
- The legacy component/service files remain in the tree (dead code,
  unrouted and unbundled) for Batch D / cleanup to delete; none of
  their data is read by the new portal. Browser localStorage portal
  data is **not migrated** — it was never trustworthy server state.

### New model

- Portal clients are external viewers scoped to exactly one org +
  explicit grants (`dashboard`, `leads`, `campaign:<id>`,
  `lead:<id>`, `report:<snapshotId>`, `document:<id>`). Grant
  resources must exist in the org at grant time (cross-org/unknown
  ids refused 400). Lead views exclude phone/email/address PII;
  document grants expose metadata only (no file download).
- Invite: director/manager (`portal.manage`, new permission) creates
  client + magic-link invite (`mca_portal_…`, shown once, SHA-256
  hash + prefix stored, expiry 1–30 days default 7, revocable,
  single-use). **No invite email is sent** — the admin shares
  `/portal?token=…` themselves; UI and API say so.
- Session: acceptance mints an HS256 JWT (jose; iss
  `mca-leads-suite`, aud `mca-client-portal`) signed with
  `PORTAL_SIGNING_SECRET` (fallback `MCA_OAUTH_SIGNING_SECRET`;
  unset/short = portal unavailable 503 `PORTAL_NOT_CONFIGURED`,
  honest in admin overview + status). The JWT carries a random jti
  secret whose hash is stored in `portal_sessions` (TTL env-clamped
  300s–7d, default 12h). **Every request re-loads session + client
  + grants**, so grant/client/session revocation and expiry apply
  immediately, including to already-issued JWTs. Org/client come
  from the session row only — no request parameter can widen scope.
- Authorisation: every portal read checks an active grant;
  ungranted, cross-client, cross-org and nonexistent resources all
  answer the identical 404 (no existence oracle). Tests prove
  Client A cannot reach Client B's campaign/lead/approval/feedback
  target, nor org-2 resources, by any route.
- Approvals: the legacy `client_approvals` table existed in schema
  but was never wired server-side, so it is not used. Agency shares
  `portal_approval_items` with a specific portal client (optionally
  referencing a granted resource); only that client can
  approve/reject, once, with note; decisions audited.
- Feedback/comments: portal client submits, optionally referencing a
  granted resource only (ungranted reference = 404); agency
  acknowledges/closes from the admin panel.
- White-label: per-org `portal_settings` display name + https logo
  URL, falling back to `organizations.name/logo_url`.
- Audit: every portal access logged (`portal.invite.create|revoke|
  accept`, `portal.dashboard.view`, `portal.resource.view`
  success+denied `NO_GRANT`, `portal.approval.create|decide`,
  `portal.feedback.submit|update`, `portal.grant.add|revoke`,
  `portal.client.revoke`, `portal.settings.update`,
  `portal.session.logout`) with actor `portal:<clientId>` + email.
  Tokens/hashes never in audit payloads, logs or responses after
  creation.
- UI: `PortalAdminPanel` (Client Portal tab: invite+grants
  show-once link, clients/grants/invites revoke, white-label,
  approval sharing, feedback) and `PortalClientView` at `/portal`
  (separate minimal layout, no agency nav/auth; magic link exchanged
  once and stripped from URL; session in sessionStorage).
- Rate limits: accept-invite 30/15min, portal/support mutations
  60/min (per-instance dampers like existing limiters).
- Pre-0014: admin overview degrades `storeAvailable=false`,
  mutations coded 503, portal auth fails closed.

## MCA-054 — Help centre / status / support

- Help: 13 static articles in `src/server/helpContent.ts` (getting
  started, leads/import, SMS consent/compliance, campaigns, Sophia
  home-PC inbound incl. SIP trunk + agent registration/heartbeat +
  offline-failover honesty, recordings Telnyx metadata-only,
  billing/usage, team/RBAC, API keys/OAuth/webhooks, connectors,
  migrations runner incl. APPLY confirm + warnings, client portal,
  troubleshooting). Search (all terms) + category filter. Content
  describes built features only and labels unconfigured providers.
  Changelog: static accurate Sprint 1–6 entries from sprint notes.
- Status (`GET /api/status`): real checks only — same provider
  booleans as `/api/health` plus oauthSigning, secretEncryption,
  clientPortal, googleCalendar with plain-language notes; database
  mode/provider; durable-queue depth for the caller's org (real job
  rows, capped-count note); degraded labelled with reasons. **No
  uptime %, no incident history, nothing invented.**
- Support tickets: any active org member creates (subject/category/
  priority/message) and sees own tickets; `support.manage`
  (director+manager, new permission) sees all org tickets, internal
  notes (hidden from creators; non-admin internal flag ignored),
  assignment, and status workflow open→in_progress→resolved→closed
  (invalid transitions 400; creator reply reopens resolved; closed
  rejects creator replies). Cross-org/other-user ids = 404.
  **In-app only: no email sent or claimed** (API + UI labelled).
- UI: `HelpSupportView` at Help & Support nav (`/help`): Help /
  System status / Support tickets / Changelog tabs.

## API (batch C)

Admin: Firebase + `portal.manage`; mutations plan-gated.
Portal client: magic link / signed session only.
Help/status/support: any active org member; ticket status PATCH
additionally `support.manage`.

| Route | Auth | Notes |
|---|---|---|
| `GET /api/portal-admin/overview` | portal.manage | no secrets; storeAvailable/configured flags |
| `POST /api/portal-admin/invites` | + plan | magic-link token shown once; no email sent |
| `POST /api/portal-admin/invites/:id/revoke` | + plan | cross-org 404 |
| `POST /api/portal-admin/clients/:id/grants` | + plan | resources must exist in org |
| `POST /api/portal-admin/grants/:id/revoke` | + plan | immediate effect |
| `POST /api/portal-admin/clients/:id/revoke` | + plan | kills sessions + pending invites |
| `PUT /api/portal-admin/settings` | + plan | white-label name + https logo |
| `POST /api/portal-admin/approval-items` | + plan | share with one portal client |
| `PATCH /api/portal-admin/feedback/:id` | + plan | open/acknowledged/closed |
| `POST /api/portal/accept-invite` | magic-link token | single-use; 503 unconfigured |
| `GET /api/portal/dashboard` | portal session | grant-scoped summary + approvals/feedback |
| `GET /api/portal/leads` | portal session + leads grant | no phone/email PII |
| `GET /api/portal/resources/:type/:id` | portal session + grant | ungranted/cross = 404 |
| `POST /api/portal/approval-items/:id/decide` | portal session | own items only, once |
| `POST /api/portal/feedback` | portal session | granted-resource references only |
| `POST /api/portal/logout` | portal session | revokes session row |
| `GET /api/help?q=&category=` | active member | articles + categories + changelog |
| `GET /api/status` | active member | real config booleans + queue depth |
| `GET/POST /api/support/tickets` | active member | own tickets (admin: all org) |
| `GET /api/support/tickets/:id` | active member | cross-org/other-user 404 |
| `POST /api/support/tickets/:id/messages` | active member | internal notes admin-only |
| `PATCH /api/support/tickets/:id` | support.manage | status workflow + assignment |

## Schema contract additions for migration 0014 (Batch D)

Same conventions as batches A/B: `id serial PRIMARY KEY`,
`organization_id integer NOT NULL` FK organizations,
`created_at/updated_at timestamp NOT NULL DEFAULT now()`,
FORCE RLS + `tenant_isolation` like 0013. Code:
`src/db/portalSupportRepository.ts` (spec-driven, org-scoped,
in-memory mirror). Column names exact. Auth lookups
(`findPortalInvitesByTokenHashServiceLookup`,
`findPortalSessionsByTokenHashServiceLookup`) run in service context
before an org is known — the RLS policy must permit service-context
reads like the API-key/Sophia-agent lookup tables do.

### portal_clients
`name text NOT NULL`, `email text NOT NULL`,
`status text NOT NULL DEFAULT 'invited'` (invited|active|revoked),
`last_seen_at timestamp`, `revoked_at timestamp`,
`created_by_user_id integer`. Index (organization_id, email).

### portal_invites
`portal_client_id integer NOT NULL` (FK portal_clients),
`email text NOT NULL`, `token_hash text NOT NULL`,
`token_prefix text NOT NULL`, `grants jsonb NOT NULL DEFAULT '[]'`,
`status text NOT NULL DEFAULT 'pending'`
(pending|accepted|revoked|expired), `expires_at timestamp NOT NULL`,
`accepted_at timestamp`, `revoked_at timestamp`,
`created_by_user_id integer`. Index (token_hash) for auth lookup;
index (organization_id, portal_client_id).

### portal_grants
`portal_client_id integer NOT NULL` (FK portal_clients),
`resource_type text NOT NULL`, `resource_id text`,
`label text`, `can_approve boolean NOT NULL DEFAULT false`,
`granted_by_user_id integer`, `revoked_at timestamp`.
Index (organization_id, portal_client_id).

### portal_sessions
`portal_client_id integer NOT NULL` (FK portal_clients),
`token_hash text NOT NULL`, `expires_at timestamp NOT NULL`,
`revoked_at timestamp`, `last_seen_at timestamp`,
`ip_address text`, `user_agent text`.
Index (token_hash) for auth lookup; index (organization_id,
portal_client_id).

### portal_approval_items
`portal_client_id integer NOT NULL` (FK portal_clients),
`title text NOT NULL`, `description text`, `resource_type text`,
`resource_id text`, `status text NOT NULL DEFAULT 'pending'`
(pending|approved|rejected), `decided_at timestamp`,
`decision_note text`, `created_by_user_id integer`.
Index (organization_id, portal_client_id).

### portal_feedback
`portal_client_id integer NOT NULL` (FK portal_clients),
`resource_type text`, `resource_id text`,
`kind text NOT NULL DEFAULT 'comment'`, `body text NOT NULL`,
`status text NOT NULL DEFAULT 'open'` (open|acknowledged|closed).
Index (organization_id, portal_client_id).

### portal_settings
`display_name text`, `logo_url text`, `updated_by_user_id integer`.
One row per org enforced in code (first row wins), not a DB unique.

### support_tickets
`subject text NOT NULL`, `category text NOT NULL`,
`priority text NOT NULL DEFAULT 'normal'`,
`status text NOT NULL DEFAULT 'open'`
(open|in_progress|resolved|closed), `created_by_user_id integer`,
`created_by_email text`, `assigned_to_user_id integer`,
`resolved_at timestamp`, `closed_at timestamp`.
Index (organization_id, status), (organization_id, created_by_user_id).

### support_ticket_messages
`ticket_id integer NOT NULL` (FK support_tickets),
`author_user_id integer`, `author_email text`, `author_role text`,
`body text NOT NULL`, `is_internal boolean NOT NULL DEFAULT false`.
Index (organization_id, ticket_id).

Help articles/changelog are static code content — no table.

## Env names (batch C, documented in .env.example, names only)

`PORTAL_SIGNING_SECRET` (fallback `MCA_OAUTH_SIGNING_SECRET`),
`PORTAL_SESSION_TTL_SECONDS`. Help/status/support: no new env.

## Residuals / honest limits (batch C)

- Legacy portal files (`src/components/client-portal/*`,
  `src/services/clientPortalService.ts`, `src/types/clientPortal.ts`)
  are hidden/unrouted/unbundled but not yet deleted; localStorage
  portal data is not migrated. Deletion is a cleanup follow-up
  (Batch D or later) — nothing reads them.
- No invite/feedback/ticket email is sent; magic links are shared by
  the admin manually. Email may only use the existing gated email
  path in a later batch.
- Document grants expose metadata only; portal file download is not
  built. Report grants reference attribution snapshots (batch A).
- Lead grant validation scans up to 25k org leads (same ceiling as
  attribution/connector paths); larger orgs need a targeted lookup.
- Portal sessions are bearer JWTs in sessionStorage; revocation is
  server-side per request, but a stolen live token works until
  expiry/revocation (standard bearer posture; TTL default 12h).
- Status queue depth counts the most recent 500 org jobs (labelled
  when truncated); no uptime/incident data exists or is claimed.
- Migration 0014 not written (Batch D); pre-migration behaviour is
  degrade-reads / fail-closed-mutations / fail-closed-portal-auth.

---

# Sprint 6 batch D — migration 0014 + runner + cleanup (final)

Branch: `sprint-6/api-portal`, on top of batch C (`3a39339`).
Batch D: hardened migration 0014 for all 23 Sprint 6 tables,
migration-runner registration, legacy portal deletion, and the
service-context fix below. **Nothing here is deployed; no push,
merge, DB or env change was made.** This section supersedes the
"Migration 0014 not written (Batch D)" residuals in batches A/B/C
and the batch-C "legacy files not yet deleted" residual.

## Contract verification (notes vs code)

- Grepped all three repositories (`costAttributionRepository`,
  `publicApiRepository`, `portalSupportRepository`): the migration
  columns match the repository SPECS **exactly, table by table and
  column by column** (asserted mechanically in tests). No raw SQL
  elsewhere references the new tables.
- All 7 repository `ON CONFLICT` targets are unique indexes in
  0014: `ai_cost_entries (organization_id, usage_record_id)`,
  `ai_budget_alerts (organization_id, budget_id, period_key,
  threshold_percent)`, `ai_model_routing_policies
  (organization_id, task_type)`, `pii_redaction_policies
  (organization_id)`, `oauth_clients (client_id)`,
  `webhook_deliveries (organization_id, idempotency_key)`,
  `calendar_events (organization_id, source_type, source_id)`.
- Drift found and fixed in these notes: batch A contract said
  `timestamptz`; 0014 uses plain `timestamp` like every
  0012/0013 table (code writes JS Dates and compares in JS).
  Contract text above corrected.
- UUID hazard check: referenced legacy tables (`organizations`,
  `users`, `leads`, `usage_records`) all have serial integer PKs
  and every referencing column is integer — no UUID hazard in
  0014 (unlike `inbound_calls` in 0013). A hand-altered legacy
  type mismatch warn-skips that FK, never aborts.
- `job_id` (`webhook_deliveries`, `connector_sync_logs`) is a
  plain integer with **no FK**, matching 0012/0013 precedent:
  `outbound_jobs` rows are operational queue state.

## Migration 0014 (`drizzle/0014_sprint6_api_portal.sql`)

Hardened phased shape from the start, identical pattern to
0012/0013. **23 tables, 148 statements**: 23 creates + 23
add-all-columns alters (type+default, never NOT NULL, no inline
FKs) + 23 backfill/SET-NOT-NULL/PK guarded DO blocks + 23 FK
guarded DO blocks (**53 named FKs**: 23× organization, 17× users,
13× intra-Sprint-6/legacy refs) + 7 guarded unique-index DO
blocks + 26 plain indexes + 23 RLS DO blocks (ENABLE + FORCE +
`tenant_isolation` with `'service'` allowance in USING and
WITH CHECK, exactly the 0013/sophia_agents policy shape).
Additive only: no DROP TABLE / DELETE / TRUNCATE. Idempotent
against legacy partial tables; orphan/missing-ref/type-mismatch
FKs and duplicate-blocked unique indexes raise
`MCA_MIGRATION_WARNING` by name and skip, never abort.
Auth-lookup indexes: `api_keys (key_prefix)`,
`oauth_clients (client_id)` unique, `portal_invites
(token_hash)`, `portal_sessions (token_hash)`.

Tables: batch A `ai_cost_entries`, `ai_budgets`,
`ai_budget_alerts`, `ai_model_routing_policies`,
`pii_redaction_policies`, `attribution_report_definitions`,
`attribution_report_snapshots`; batch B `api_keys`,
`oauth_clients`, `webhook_subscriptions`, `webhook_deliveries`,
`connector_configs`, `connector_sync_logs`, `calendar_events`;
batch C `portal_clients`, `portal_invites`, `portal_grants`,
`portal_sessions`, `portal_approval_items`, `portal_feedback`,
`portal_settings`, `support_tickets`,
`support_ticket_messages`. Help/changelog stay static code.

## Runner registration

- `src/server/migrations/sql0014.generated.ts` generated by
  `tools/generate-migration-sql.mjs 0014` (no tool change
  needed); byte-identical + sha256 asserted in tests; bundled
  SQL verified present in built `dist-server/server.mjs`.
- Registry entry `0014` after `0013` in `migrationRunner.ts`;
  status = tables present/missing + leads total/in-org; confirm
  text exactly `APPLY 0014`; director-only (`migrations.manage`),
  audit, rate limits and advisory lock inherited unchanged.
- `MigrationAdminView`: 0014 entry after 0013; recommended order
  text now 0012 → 0013 → 0014 with the pre-0014 degrade note.

## Service-context fix (would have broken auth post-0014)

Batch B/C pre-org auth lookups (`findApiKeysByPrefixServiceLookup`,
`findOAuthClientsByClientIdServiceLookup`,
`findPortalInvitesByTokenHashServiceLookup`,
`findPortalSessionsByTokenHashServiceLookup`) ran with **no RLS
context** — the pool runs context-free queries raw and RLS fails
closed, so once 0014 FORCEs RLS they would have seen zero rows
(API-key/OAuth/portal sign-in broken on a real DB; in-memory
tests could not see it). Fixed in Batch D:
`authenticateApiCredential`, `oauthTokenExchange`,
`acceptPortalInvite` and `authenticatePortalSession` now run in
`runWithServiceContext` (the policy's `'service'` allowance,
same as the sophia_agents lookup); the portal route then sets
the resolved org context for handler queries (it previously set
none), and the public-API plan check runs in the resolved org
context. Job-drain (webhook/connector) already ran in service
context; generic-CRM inbound already set org context.

## Cleanup

Deleted dead legacy portal (verified unreferenced first — only
`src/types.ts` re-exported its types, and no type was used
outside the dead files): `src/components/client-portal/*`
(15 files), `src/services/clientPortalService.ts`,
`src/types/clientPortal.ts`, plus the re-export line. Legacy
`mca_client_portal_*` localStorage keys are absent from `src/`
and from the production bundle (checked after build).
localStorage portal data is not migrated (never trustworthy).

## Env names (consolidated, names only, all in .env.example)

Reused: `COST_PER_SMS_SEGMENT_USD`, `COST_PER_AI_CALL_MINUTE_USD`,
`COST_PER_AI_TOKEN_USD`, `COST_PER_EMAIL_USD`.
Batch A: `AI_MODEL_DEFAULT`, `AI_MODEL_SMS_DRAFT`,
`AI_MODEL_SOPHIA_EVAL`, `AI_MODEL_AI_CALL`, `AI_MODEL_SUMMARISE`,
`AI_MODEL_CLASSIFICATION` (optional model-name defaults).
Batch B: `MCA_OAUTH_SIGNING_SECRET` (≥32 chars, else OAuth 503),
`MCA_OAUTH_TOKEN_TTL_SECONDS`, `MCA_ENCRYPTION_MASTER_KEY`
(webhook/connector secret encryption, fail closed without it),
`MCA_WEBHOOK_TIMEOUT_MS`, `GOOGLE_CALENDAR_CLIENT_ID`,
`GOOGLE_CALENDAR_CLIENT_SECRET`, `GOOGLE_CALENDAR_REDIRECT_URI`.
Batch C: `PORTAL_SIGNING_SECRET` (fallback
`MCA_OAUTH_SIGNING_SECRET`), `PORTAL_SESSION_TTL_SECONDS`.
No values were set anywhere by any batch.

## Staging → production steps (operator; nothing done yet)

1. **Push approval** for `sprint-6/api-portal` (user gate), then
   staging preview deploy from the branch.
2. On staging (director): Settings → Database Migrations.
   Confirm environment label = preview/staging and leads = **2**.
   0012/0013 should already read complete (21/21, 43/43); if
   not, apply in order first. For 0014 expect **0 of 23 present**
   before, type `APPLY 0014`, expect **148/148 statements,
   23/23 tables, leads 2, 0 warnings**. Any warning names the
   skipped FK/index — fix that data and re-run (idempotent).
3. Verify tabs on staging: AI Ops cost/attribution panel
   (`storeAvailable=true`), Integrations → API & Connectors,
   Client Portal admin + `/portal` magic-link round-trip with a
   test invite, Help & Support (help/status/tickets). Create a
   test API key and call `GET /api/v1/leads` with it; revoke it.
   (Env secrets above must be set on staging for OAuth/webhook/
   portal/Google paths; without them those paths must show their
   honest not-configured states, not errors.)
4. **Production**: take a database backup first, merge gate
   (user approval) → production deploy → Database Migrations:
   confirm production label and leads = **5,198**, type
   `APPLY 0014`, expect **148/148, 23/23, leads 5,198,
   0 warnings**. Re-running is safe.
5. Set production env secrets (names above) only when each
   feature is wanted; unset = honest unavailable, core CRM
   unaffected either way.

## Residuals / honest limits (consolidated, Sprint 6)

- **Nothing in Sprint 6 is live-tested against a real database,
  Google, a webhook receiver or a CRM endpoint.** Repositories
  are in-memory-mirror tested; migration 0014 is
  simulation-tested (legacy-partial executor + warnings +
  idempotent re-run), not yet applied anywhere. First real proof
  is the staging APPLY 0014 + tab verification above.
- Metering paths do not yet report provider/model/agent or
  `campaignId` in usage metadata: those ledger/ROI fields stay
  NULL/unknown until call sites pass them (code already consumes
  them). Budget hook covers AI SMS drafts + Sophia evals; AI
  call start still relies on plan caps.
- Attribution report scheduling/email not wired (on-demand
  `not_sent` snapshots only). No invite/feedback/ticket email is
  sent anywhere in Sprint 6; portal magic links are shared by
  the admin manually. Email may only use the gated MCA-046 path
  in a later batch.
- Webhook events emit from API mutations, inbound reply and
  meeting-booked only; UI-originated lead/segment/campaign
  changes do not emit yet. Meeting start defaults to +24h/30min
  (dispositions carry no meeting time).
- Google Calendar: no OAuth consent flow (operator pastes the
  refresh token, stored encrypted); adapter is mocked-fetch
  tested against documented API shapes only. HubSpot/Salesforce/
  GoHighLevel/Zapier remain labelled extension points (501);
  generic webhook/CSV is the working path.
- Per-credential and route rate limits are per-instance
  (serverless) dampers, not global quotas. CSV import and portal
  lead-grant validation scan up to 25k org leads. Status queue
  depth counts the most recent 500 org jobs (labelled).
- Portal document grants expose metadata only (no download);
  portal sessions are bearer JWTs in sessionStorage (server-side
  revocation per request; stolen live token works until
  expiry/revocation, TTL default 12h).
- PII redaction covers audit payloads, AI SMS prompts and SMS
  export; other console logs/exports are not centrally redacted.
- Pre-0014 behaviour until the operator applies it: Sprint 6
  reads degrade `storeAvailable=false`, mutations and
  API-key/OAuth/portal auth fail closed with coded 503s; core
  CRM unaffected.
