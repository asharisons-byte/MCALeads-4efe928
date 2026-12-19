# Sprint 5 notes — calling + AI (batch A)

Branch: `sprint-5/calling-ai` (tree = Sprint 4 merged). Batch A:
MCA-036 inbound voice routing/IVR/voicemail, MCA-037 number pools +
reputation, MCA-038 power dialer + dispositions. Later batches append
to migration 0013 and this file. **Nothing here is deployed.**
Production merge, migration application and env changes are separate,
explicitly approved steps.

## CRITICAL architecture: Sophia runs on the local home PC

Sophia AI is NOT hosted in this app or in the cloud. It runs on the
operator's home PC, and the design never dials into that PC:

- The PC agent connects **outbound only** to this app:
  `POST /api/calling/agent/register`, `.../heartbeat`,
  `GET|POST /api/calling/agent/poll`, `POST /api/calling/agent/call-sync`.
  No inbound port, port-forwarding or static IP on the PC.
- Auth: per-org agent token created in the Calling tab (shown once,
  SHA-256 hash stored, constant-time compare), or the env bootstrap
  `SOPHIA_AGENT_TOKEN` **pinned** by `SOPHIA_AGENT_ORG_ID` (refused
  unpinned). Heartbeat freshness window
  `SOPHIA_AGENT_HEARTBEAT_FRESH_SECONDS` (default 90) decides
  online/offline honestly in the UI.
- Telnyx sends inbound webhooks to this app (existing
  `/webhooks/telnyx/voice`, signature-verified). Org is identified by
  the **called number** (routing config → org_sender_assignments →
  number pool → env bootstrap; never guessed), lead by caller number.
  Call + routing decision + timeline entry are logged.
- Sophia online + business hours + routeToSophia → call is answered
  with the greeting and offered to Sophia; the PC agent picks it up
  on its next poll (`pendingInboundCalls`). Offline/unconfigured/
  after-hours → configurable IVR (greeting, press-1 sales etc.,
  business-hours rules per org/number) → voicemail/message-taking,
  driven by documented Telnyx Call Control actions
  (`answer`/`speak`/`gather_using_speak`/`record_start`/`hangup` on
  `{TELNYX_API_BASE_URL}/calls/{id}/actions/*`). The caller never
  dead-airs while Telnyx is configured; without `TELNYX_API_KEY` no
  command is sent and that is logged/audited honestly.
- Voicemail is **metadata only** (audio at Telnyx, same rule as
  MCA-035), transcription on demand via the MCA-035 provider
  contract, and every voicemail/missed call creates a callback task
  (due +4h) + notification record.
- Post-call sync from the PC (outcome/disposition/transcript/
  summary/recording metadata) is authenticated, org-scoped and
  idempotent (`idempotencyKey`), and lands on the lead timeline.

### PC-side setup steps (operator)

1. In the CRM: Lead Management → Calling / Inbound → Register agent;
   copy the one-time token.
2. On the home PC set the Sophia agent config: `MCA_BASE_URL` (this
   app), `SOPHIA_AGENT_KEY`, `SOPHIA_AGENT_TOKEN` (the token above).
   No router changes.
3. Start the agent; it registers + heartbeats (~every 30s). The
   Calling tab should show **Online** within one heartbeat.
4. Point the Telnyx Voice API application webhook at
   `<app>/webhooks/telnyx/voice`; assign the inbound number to the
   org (routing config with that called number, or a voice sender
   assignment) and set greeting/menu/business hours.
5. Test both paths: agent running (Sophia answers) and agent stopped
   (IVR → voicemail → callback task). Also test after-hours.
6. The Sophia backend must honour `fromNumber` on
   `POST /api/outbound/call` for pool caller-ID rotation to take
   effect; the selected number is recorded per dialer item either way.

## Migration 0013 — apply order

One file: `drizzle/0013_sprint5_calling_ai.sql` (idempotent, additive
only, `DROP POLICY IF EXISTS` on the new tables only). Apply it
**once, whole, on staging first**, after 0007–0012, before enabling
calling mutations in an environment. Thirteen tenant tables, all
`organization_id NOT NULL` + FORCE RLS `tenant_isolation`:
`sophia_agents`, `inbound_routing_configs`, `inbound_calls`,
`voicemail_messages`, `call_followup_tasks`, `call_notifications`,
`agent_call_syncs`, `number_pools`, `number_pool_members`,
`number_reputation_events`, `dialer_sessions`, `dialer_queue_items`,
`call_disposition_records`.

Pre-migration behaviour: calling reads degrade to empty lists with
`storeAvailable: false`; mutations fail closed 503
`CALLING_STORE_UNAVAILABLE`; inbound webhooks keep existing behaviour
and still compute/attempt routing commands without persistence.

## Behaviour summary

- **RBAC:** new `calling.manage` (Agency Director + Sales Manager)
  configures agents/routing/pools; `calling.use` (sales roles too)
  reads inbound/voicemail/tasks and operates the dialer. Client
  Success / Operations Analyst have neither. Mutations plan-gated
  (`ai_calling` feature for agent registration + dialer create/start/
  advance; grandfathered legacy orgs pass, denials audited). Reads of
  own data are never plan-gated. Cross-org ids answer 404.
- **MCA-037 pools:** only VERIFIED sender-registry numbers may join
  (`evaluateSender`). Rotation: local-presence (same area code)
  first when enabled, then round-robin / least-used; per-number
  daily caps (member or pool). Selection reserves immediately
  (counters increment) and is fail-closed
  (`POOL_ALL_UNAVAILABLE`) when every member is
  paused/quarantined/flagged/capped. Reputation defaults `unknown`;
  a signal requires source `provider` (actual provider signal) or
  `manual` (named attestation) plus detail — never fabricated.
  `flagged_spam`/`blocked` auto-quarantines; releasing a flagged
  number needs `acknowledgeFlag=true` and is audited.
- **MCA-038 dialer:** queue from segment/smart list or lead ids
  (ceiling 2,000), durable `power_dialer` jobs per item. Start
  requires `agentReady=true` — no auto-dial without a ready agent.
  Every dial re-checks consent (voice, sms-evidence fallback as in
  AI calls), compliance (quiet hours/caps/disclosure when enforced),
  plan usage cap, Sophia backend configured + registered agent
  online, pool selection, and concurrency cap (in-flight
  dialing/answered/wrap-up; abandonment guardrail). Transient holds
  (concurrency/agent/session) keep items queued; gate blocks are
  terminal with machine-readable reasons. Dialling uses the existing
  Sophia backend shape (`POST {AI_BACKEND_URL}/api/outbound/call`,
  `WEBAPP_SECRET` header); unconfigured = blocked, never simulated;
  ambiguous outcomes park in wrap-up, never auto-redial. AMD
  (`call.machine.detection.ended`) classifies human/machine/fax/
  unknown (unknown never treated as human); machine/fax → wrap-up.
  Dispositions use the shared taxonomy, are reportable
  (`/api/calling/dialer/outcomes`), and `do_not_call`/`wrong_number`
  revoke voice consent. Session progress/pause/cancel derive from
  queue rows, never browser state.
- **UI:** Lead Management → **Calling / Inbound** tab: agent
  online/offline + registration, inbound log with routing reasons,
  voicemail list + on-demand transcription + callback tasks, pools
  with honest reputation/quarantine controls, dialer sessions with
  progress, gate-block reasons and wrap-up dispositions.
- **Env (names in `.env.example`):** `SOPHIA_AGENT_TOKEN`,
  `SOPHIA_AGENT_ORG_ID`, `SOPHIA_AGENT_HEARTBEAT_FRESH_SECONDS`,
  `INBOUND_IVR_VOICE`, `DIALER_MAX_CONCURRENCY` (plus existing
  `AI_BACKEND_URL`, `TELNYX_API_KEY`, `TELNYX_API_BASE_URL`).

## Tests

`tests/sprint5-batch-a.test.ts` (8 tests): migration shape/RLS/
metadata-only, permissions, heartbeat freshness + routing decisions
(online/offline/after-hours), agent auth + IVR fallback + voicemail
task/notification + sync idempotency + cross-org, env-token pinning,
pool verified-only/reputation/quarantine/rotation/fail-closed,
dialer agent-ready/consent/quiet-hours/concurrency/AMD/dispositions,
unconfigured-backend fail-closed. No real keys, sends or calls —
Telnyx/Sophia fetches are mocked seams.

---

# Sprint 5 notes — batch B (MCA-040/041/042/043)

Batch B appended to migration 0013 (now **29 tenant tables**: 13 batch
A + 16 batch B) and this file. Same rules: local commit only, nothing
deployed, migration applied once whole on staging first after
0007–0012. Pre-migration reads degrade (`storeAvailable: false`),
mutations fail closed 503.

## SIP-trunk follow-up (user-confirmed, after batch B/C)

Inbound connection is a **Telnyx SIP trunk direct to the home-PC
Sophia** (not a softphone, not call forwarding). Batch A's MCA-036
will get a dedicated SIP-trunk fit batch after B/C: SIP
destination/route config per org/number, webhook
identification/logging, heartbeat availability, voicemail fallback on
SIP unreachable / no-answer / timeout, post-call sync, and documented
Telnyx SIP trunk + PC settings. Batch B does not change the batch A
inbound path; the config/disclosure/AMD machinery below is
transport-agnostic and carries over.

## Behaviour summary

- **RBAC:** new `aiops.manage` (Agency Director + Sales Manager:
  Sophia config/evals, server agents, approval decisions, cost) and
  `aiops.use` (sales roles too: links, SLA, handoff, QA review).
  Client Success / Operations Analyst have neither. Mutations
  plan-gated (`ai_calling` for config/evals, `automation_queue` for
  agent registry/runs; grandfathered legacy orgs pass, denials
  audited). Reads of own data never plan-gated. Cross-org ids 404.
- **MCA-040 links:** tracked short links for SMS/email, created
  authenticated + org-scoped (http(s) destinations only, optional
  `TRACKED_LINK_ALLOWED_HOSTS` allowlist), resolved publicly at
  `GET /l/{code}` (service-context code lookup, immediately re-scoped
  to the owning org; disabled/expired = 410, unknown = 404). Every
  click is an org-scoped event with campaign/lead attribution; IPs
  stored only as SHA-256 hashes. Bot/link-preview/prefetch detection
  is heuristic (user-agent + `Purpose`/`Sec-Purpose` headers) and
  **flagged, never dropped**: stats and attribution always split
  human / bot / prefetch. `TRACKED_LINK_BASE_URL` makes short URLs
  absolute.
- **MCA-040 conversation SLA:** policies (channel, first-response
  minutes, escalation window, one default per org) + timers keyed by
  conversation (idempotent start; repeat inbound keeps the original
  clock, responded/closed reopen). Sweep (authenticated per-org
  endpoint or `POST /api/cron/conversation-sla-sweep` with
  `CRON_SECRET`, all orgs) marks pending→breached→escalated with a
  notification record + audit per transition; no message is sent by
  the sweep. The SLA view carries **server unread counts** from the
  same grouped COUNT as the inbox (`getDbUnreadSmsSummary`);
  failure reads `unreadAvailable: false`, never zeros-as-real.
- **MCA-041 Sophia config/evals:** versioned config per org (prompt,
  voice, knowledge refs, tools, disclosure script/required, AMD
  policy + voicemail-drop script, eval-gate settings).
  Draft→publish (previous published superseded)→rollback re-publishes
  a superseded version; published versions are immutable. Disclosure
  script is mandatory while disclosure is required; drop script
  mandatory for voicemail-drop policy. The active published config is
  delivered to the home-PC agent on register/heartbeat/poll and its
  **version is stamped** on every agent call sync, inbound call and
  dialer item (additive columns on the batch A tables; latency/barge
  columns stay NULL unless the provider/agent reports them). Evals:
  cases with must-include / must-not-include / expected-outcome
  checks, run **only** against the env-configured provider
  (`SOPHIA_EVAL_PROVIDER_URL` + `_API_KEY`, contract in
  `.env.example`); unconfigured = run recorded `unavailable`, score
  NULL, no fabricated scores. Publish gate optional/configurable
  (per-config `evalGateRequired` + threshold, default 80%, or
  deployment `SOPHIA_EVAL_GATE_REQUIRED=true`): no completed run or
  below-threshold score blocks publish with a coded 403.
- **MCA-042 disclosure/AMD/handoff/QA/cost:** every agent call sync
  writes a disclosure log row (disclosed true/false exactly as
  reported, timestamp, script version); required-but-not-disclosed
  is a recorded **violation**, audited denied, and returned in the
  sync response. AMD (`handleDialerAmd`) now applies the active
  config policy: machine → hangup, or voicemail-drop (speak script +
  hangup via Telnyx Call Control; without `TELNYX_API_KEY` the
  decision records `voicemail_drop_status: unavailable` — no message
  claimed left); fax → hangup; **unknown is never treated as human**
  (no status change, no commands). Every AMD outcome writes an
  `amd_decisions` row. Human handoff queue (request — including from
  Sophia sync `handoff.requested` — accept, complete with outcome,
  cancel). QA queue: stride sampling over recent agent call syncs or
  manual add, fixed 1–5 rubric (disclosure/accuracy/tone/compliance/
  resolution), overall computed server-side, reviewer + notes.
  Cost-per-conversation = real `usage_records` quantities ×
  operator-configured `COST_PER_*_USD` rates only; no rate (or an
  unrated used metric) withholds the cost with the reason stated —
  nothing estimated. Denominator: agent call syncs + inbound calls
  in the period (syncs referencing an inbound call counted once).
- **MCA-043 server agent runtime:** registry of org-scoped agents
  with a scoped tool allowlist (subset of the code catalogue:
  internal reads `lead_lookup`, `link_stats`, `sla_status`,
  `handoff_queue_status`, `qa_queue_status`, `disclosure_summary`;
  external `send_sms`, `send_email`, `place_ai_call`). Runs are
  durable `agent_run` jobQueue jobs (drained by the existing
  `CRON_SECRET` worker; manual execute endpoint shares the code
  path), idempotent per key, step rows persisted. **External tools
  never execute directly**: the step creates an approval request
  (72h expiry) and parks the run `awaiting_approval`. Only an
  `aiops.manage` approve enqueues the action — SMS onto the gated
  SMS queue (consent/compliance/sender re-checked at dispatch),
  email through `enqueueEmail` (domain/consent/suppression gates),
  AI call onto the `ai_call` queue with the active Sophia config
  version stamped — then the run resumes via a new durable job.
  Reject fails the run; expiry is recorded and refused. Per-approval
  idempotency keys make double-send impossible; an external job that
  later parks UNKNOWN marks step/run/approval `unknown` and is never
  blind-retried (MCA-019 resolution stays with the queue). Internal
  step failures retry via queue backoff (max 3 attempts), terminal
  errors fail the run. Every transition audited
  (`server_agent.*`, `agent_run.*`, `agent_approval.*`).
  Caveat: `ai_call` jobs still have no dispatch handler wired in
  `server.ts` (`dispatchAiCallJob` not supplied), so an approved
  place-AI-call queues visibly and will retry/dead-letter in the
  drain until that handler is wired — it is never simulated as
  placed.
- **UI:** Lead Management → **AI Ops** tab (`AiOpsPanel`): links +
  human/bot/prefetch split, SLA timers + sweep + server unread,
  Sophia config versions/publish/rollback + eval cases/runs with
  honest unconfigured labelling, disclosure violations, AMD summary,
  handoff queue, QA sampling/rubric, cost (manager-only, withheld
  honestly without rates), server agents/runs/steps and the approval
  queue.
- **Env (names in `.env.example`):** `TRACKED_LINK_BASE_URL`,
  `TRACKED_LINK_ALLOWED_HOSTS`, `LINK_CLICK_IP_HASH_SALT`,
  `SOPHIA_EVAL_PROVIDER_URL`, `SOPHIA_EVAL_PROVIDER_API_KEY`,
  `SOPHIA_EVAL_PROVIDER_NAME`, `SOPHIA_EVAL_PROVIDER_TIMEOUT_MS`,
  `SOPHIA_EVAL_GATE_REQUIRED`, `COST_PER_SMS_SEGMENT_USD`,
  `COST_PER_AI_CALL_MINUTE_USD`, `COST_PER_AI_TOKEN_USD`,
  `COST_PER_EMAIL_USD` (plus existing `CRON_SECRET`,
  `TELNYX_API_KEY`).

## Batch B tables (16, appended to 0013)

`tracked_links`, `link_click_events`, `conversation_sla_policies`,
`conversation_sla_timers`, `sophia_config_versions`,
`sophia_eval_cases`, `sophia_eval_runs`, `sophia_eval_case_results`,
`call_disclosure_logs`, `amd_decisions`, `human_handoff_requests`,
`qa_reviews`, `server_agents`, `agent_runs`, `agent_run_steps`,
`agent_approval_requests` — all `organization_id NOT NULL` + FORCE
RLS `tenant_isolation`. Additive stamp columns:
`agent_call_syncs.sophia_config_version_id/_version/latency_ms/
barge_in_count`, `inbound_calls.sophia_config_version`,
`dialer_queue_items.sophia_config_version`.

## Batch B tests

`tests/sprint5-batch-b.test.ts` (9 tests): migration shape/RLS/
stamps/hash-only IP, permissions, link create/resolve + bot/prefetch
flagging + attribution + org isolation + disabled 410, SLA
policy/timer/breach+escalation sweep/respond/unread server counts +
cron secret, config draft/publish/supersede/rollback + poll delivery,
eval fail-closed unconfigured + provider scoring + publish gate
(no-run and below-threshold), disclosure violation log + version
stamp + handoff flow + QA sampling/rubric + cost withheld without
rates and computed with rates, AMD voicemail-drop
unavailable/sent + unknown never human, agent allowlist + approval
gate blocks external action (no job before approve, SDR cannot
decide) + approve queues gated SMS + reject fails + audit trail +
UNKNOWN-safe. Batch A migration-shape test updated 13→29 tables.
No real keys, sends or calls — Telnyx/eval fetches are mocked seams.

---

# Sprint 5 notes — batch C (MCA-045/047/048)

Batch C appended to migration 0013 (now **43 tenant tables**: 13 batch
A + 16 batch B + 14 batch C) and this file. Same rules: local commit
only, nothing deployed, migration applied once whole on staging first
after 0007–0012. Pre-migration reads degrade (`storeAvailable:
false`), mutations fail closed 503. **Next: the SIP-trunk MCA-036 fit
batch** (Telnyx SIP trunk direct to the home-PC Sophia: SIP
destination/route config per org/number, webhook
identification/logging, heartbeat availability, voicemail fallback on
SIP unreachable / no-answer / timeout, post-call sync, documented
Telnyx SIP trunk + PC settings). Batch C does not change the batch A
inbound voice path.

## Behaviour summary

- **RBAC:** new `automation.manage` (Agency Director + Sales Manager:
  AI SMS settings/mode, sequence/workflow definitions, draft +
  workflow approval decisions) and `automation.use` (sales roles too:
  inbox, enrolment, draft generation, QA review). Client Success /
  Operations Analyst have neither. Mutations plan-gated (`ai_calling`
  for AI SMS, `automation_queue` for sequences/workflows;
  grandfathered legacy orgs pass, denials audited). Reads of own data
  never plan-gated. Cross-org ids 404. Tenant API under
  `/api/automation/*`; no-reply sweep also at
  `POST /api/cron/workflow-no-reply-sweep` (`CRON_SECRET`, all orgs).
- **Shared gate path (`automationCore`):** every external action
  batch C queues first passes consent registry + compliance gate
  (quiet hours in lead timezone, frequency/attempt caps, AI
  disclosure) **unconditionally** — including AI SMS auto mode and
  regardless of `COMPLIANCE_GATE_ENFORCE` — then enqueues on the
  durable SMS/ai_call queues or through `enqueueEmail`, whose
  dispatchers re-check their own gates at send time. Queued is never
  reported as sent.
- **MCA-045 AI SMS governance:** per-org mode `off` (default) /
  `suggest` / `approve` / `auto`, auto confidence threshold %,
  QA sample rate %, system prompt, knowledge refs, mandatory AI
  disclosure text; config version increments per settings change.
  Drafts come only from the env provider (`AI_SMS_PROVIDER_URL` +
  `_API_KEY`, contract in `.env.example`); unconfigured/provider
  failure records `unavailable`/`failed` with no draft text — never
  fabricated. Off records a `blocked` trace row and refuses without
  calling the provider. Suggest has **no send path** (decide answers
  409; copy into an inbox reply). Approve parks
  `pending_approval`; manager approve re-checks gates (a compliance
  block refuses the approval too). Auto queues only when confidence
  ≥ threshold AND disclosure present AND no ungrounded knowledge
  refs AND consent/compliance pass; any miss parks with
  `parkReason` + gate code. Every draft is a full trace (mode,
  prompt, provider/model, config version, threshold, intent
  classification from the fixed catalogue, grounded vs ungrounded
  knowledge refs). Queued drafts are QA-sampled deterministically at
  the configured rate (plus manual sampling) into a 1–5 review queue.
- **MCA-047 sequences:** SMS/email/call-task steps with delays
  (max 25 steps; step edits locked while enrolments are active),
  exit conditions reply / opt-out / disposition list / goal
  stage-or-tag. Enrolment from segment/smart list or explicit leads
  (ceiling 2,000, already-active skipped), durable `sequence_step`
  jobs (manual advance shares the code path). Every step re-checks
  exit conditions + channel gates immediately before queueing;
  gate blocks end the enrolment `blocked` with the machine-readable
  code (never silently skipped); email provider/domain/consent
  failures block the same way; call-task creates a follow-up task
  (no call placed). Paused sequences hold steps until re-activated
  + advanced. Templates support `{{contactName}}` etc.; unknown
  placeholders are left visible.
- **MCA-047 unified inbox:** one threaded conversation per lead;
  items are a deduplicated projection (`source_type`+`source_id`
  unique) over SMS (inbound webhook + replies sent here + lead-record
  SMS), email send attempts, inbound calls, voicemail (metadata/
  transcript only, audio at Telnyx) and Sophia call syncs. Unread
  counts are server counts over `inbox_items`. Assignment validates
  org membership; mark-read is per conversation; SMS/email replies
  route through the gated senders (reply = transactional for
  quiet-hours/caps, never for consent/suppression; email fail-closed
  unconfigured). Honest limit: historical `sms_messages` rows are
  **not backfilled** (no org-scoped list API) — the thread builds
  from the webhook projection going forward, stated in the UI.
  Inbound SMS webhook (`server.ts`) now also projects the reply,
  stops sequences and emits workflow reply triggers (idempotent per
  provider message id, best-effort after ack, pre-migration no-op);
  other channels use `POST /api/automation/inbound-reply`.
- **MCA-048 workflows:** versioned definitions (trigger/conditions/
  actions; draft→publish supersedes→rollback re-publishes; published
  immutable, re-validated at publish). Triggers `lead_created`,
  `stage_changed`, `reply_received`, `no_reply_timer`, `tag_added`,
  `segment_entry` (segment emit can expand the audience); trigger
  config filters (toStage/tagId/segmentId/channel/hours). Conditions
  over stage/city/state/niche/score/assignee/do-not-contact/
  has-email/has-phone/tag/reply-text. Internal actions
  `add_tag`/`assign_lead`/`create_task`/`set_stage` execute
  org-scoped; external `send_sms`/`send_email`/`place_ai_call`/
  `webhook_out` park for manager approval by default (72h expiry,
  reject/expire fails the run) or run in `approvalMode:'gates'`
  through the shared gates immediately. Webhook-out requires public
  https (private/loopback refused) and HMAC-SHA256 signature
  (`X-MCA-Signature`) from `WORKFLOW_WEBHOOK_SIGNING_SECRET`;
  unset secret = refused, never unsigned. Dry-run evaluates
  conditions and reports planned actions + rendered templates with
  **no effects**. Trigger handling idempotent per
  (org, idempotency_key); runs/steps/approvals fully logged; resume
  after approval is a durable `workflow_run` job. Caveats:
  `reply_received` is webhook-wired and `no_reply_timer` sweeps
  inbox conversations (cron or per-org endpoint, idempotent per
  workflow+lead+day); `lead_created`/`stage_changed`/`tag_added`/
  `segment_entry` emit through the authenticated API /
  `emitWorkflowTrigger` service seam — they are not yet auto-hooked
  into every lead-creation/stage/tag code path. Approved AI calls
  share the batch B caveat: `ai_call` jobs queue visibly until a
  dispatch handler is wired; never simulated as placed.
- **UI:** Lead Management → **Sequences / Inbox**, **Workflows** and
  **AI SMS Settings** tabs (`AutomationPanel`) with honest labels
  (off-by-default, suggest-has-no-send-path, queued-is-not-sent,
  dry-run-no-effects, webhook signed-or-refused, inbox backfill
  limit).
- **Env (names in `.env.example`):** `AI_SMS_PROVIDER_URL`,
  `AI_SMS_PROVIDER_API_KEY`, `AI_SMS_PROVIDER_NAME`,
  `AI_SMS_PROVIDER_TIMEOUT_MS`, `WORKFLOW_WEBHOOK_SIGNING_SECRET`,
  `WORKFLOW_WEBHOOK_TIMEOUT_MS` (plus existing `CRON_SECRET`,
  `COMPLIANCE_*`, email provider vars).

## Batch C tables (14, appended to 0013)

`ai_sms_settings`, `ai_sms_drafts`, `ai_sms_qa_samples`, `sequences`,
`sequence_steps`, `sequence_enrolments`, `sequence_step_runs`,
`inbox_conversations`, `inbox_items`, `workflows`,
`workflow_versions`, `workflow_runs`, `workflow_run_steps`,
`workflow_approvals` — all `organization_id NOT NULL` + FORCE RLS
`tenant_isolation`. Uniques: settings per org, QA sample per draft,
sequence step index, inbox conversation per lead, inbox item source,
workflow version number, workflow run idempotency key. New durable
job types `sequence_step` + `workflow_run` drain through the
existing `CRON_SECRET` worker.

## Batch C tests

`tests/sprint5-batch-c.test.ts` (10 tests): migration shape/RLS/
uniques, permissions, AI SMS off-blocks (provider untouched) +
unconfigured-unavailable + suggest-no-send + full trace/grounding,
approve parks + manager-only decide + queue + QA sample/review +
reject + cross-org, auto threshold/disclosure/consent/quiet-hours/
frequency-cap parks (approval cannot bypass compliance either) +
auto queue, sequence enrol (leads + segment, duplicate skip) +
per-step consent block + reply exit + call-task, inbox threading
across SMS/call/voicemail + unread server counts + assignment +
mark-read + gated reply (consent block, email fail-closed) +
cross-org, workflow versioning publish/supersede/rollback +
immutable published + dry-run no effects + idempotent trigger +
internal actions, external approval park/approve/reject + gates-mode
consent block + webhook fail-closed/signed-HMAC/SSRF refusal,
reply seam (opt-out exit + workflow trigger + audit trail) +
stage/assign actions. Batch A/B migration-shape tests updated
29→43 tables. No real keys, sends or calls — AI SMS provider and
webhook fetches are mocked seams.

---

# Sprint 5 notes — batch D (MCA-036 SIP-trunk fit)

Batch D appended **additive columns only** to migration 0013 (still
**43 tenant tables**; no new tables) and this file. Same rules: local
commit only, nothing deployed, migration applied once whole on
staging first after 0007–0012. Pre-migration reads degrade
(`storeAvailable: false`), mutations fail closed 503.

## User-confirmed topology (supersedes batch A media assumption)

Inbound is a **Telnyx SIP trunk direct to the home-PC Sophia** — no
softphone, no call forwarding. Batch A's agent heartbeat/poll/sync
bridge to this app is unchanged (outbound HTTPS from the PC), but
inbound **media** belongs to the PC over SIP. Consequences, stated
honestly in code/UI:

- MCA sends **no** `answer`/`speak`/`gather_using_speak`/
  `record_start` on a SIP leg (the PC owns that media) and this
  codebase has **no call-control transfer action** (only
  answer/speak/gather_using_speak/record_start/hangup exist), so MCA
  **cannot reroute a SIP leg Telnyx has already delivered to the PC**.
- IVR/voicemail **media** fallback can only run on a leg Telnyx
  delivers to the Voice API application (trunk no-answer/failover
  routing configured in the Telnyx portal — user to verify, below).
  Such a leg is recognised by an explicit failover/Voice-API
  indication in the webhook payload, or by arriving on a routing
  config with no SIP destination (batch A behaviour).
- A no-answer/timeout/unreachable hangup on the SIP leg itself is
  terminal: MCA records cause + SIP response code, marks the call
  missed, and creates the callback task + notification (idempotent).
  If a recording webhook later arrives for that leg, it becomes the
  voicemail and reuses the same task. No voicemail is fabricated
  without a recording.

## Behaviour summary

- **Config (per org/number, on `inbound_routing_configs`):**
  `sip_destination` (SIP URI / registered endpoint identifier as the
  trunk presents it, shape-validated: `sip:user@host[:port][;params]`,
  bare `user@host`, or a single endpoint token), `sip_trunk_id`,
  `sip_trunk_name` (references only), `sip_ring_timeout_seconds`
  (5–300, the expectation MCA records — actual timing is Telnyx/PC),
  `sip_fallback_mode` (`ivr`|`voicemail`, agent-offline decision),
  `sip_no_answer_action` (`voicemail`|`ivr`|`task_only`).
  **SIP credentials/passwords are never accepted or stored** — a
  password field or an embedded `user:password@host` destination is
  refused with `SIP_CREDENTIALS_NOT_STORED` and never echoed; there
  is no credential column in the schema. Credentials live only in
  Telnyx and on the home PC.
- **Webhook identification/logging:** org by called number, cross-
  checked against the SIP destination's routing config (mismatch =
  no routing, never guessed; destination alone can resolve the org);
  lead by caller number (SIP-URI user part handled). SIP indications
  are read **defensively** from several plausible payload fields/
  headers (`sip_destination`, `sip_trunk_id`, `connection_type`,
  `To` header, SIP URI in `to`, failover flags) — which fields
  Telnyx actually sends for a SIP connection is **user-to-verify**
  in portal/webhook logs. The routing decision records SIP
  destination + trunk id + `agent_online_at_routing` (heartbeat
  state) + evidence field names in the reason/audit.
- **Heartbeat gating:** fresh heartbeat + routeToSophia → decision
  `sophia`, expecting the PC to answer the SIP leg within the ring
  timeout; stale/absent → decision = configured fallback mode with
  the cannot-reroute caveat recorded. Heartbeat is **not** proof of
  SIP registration — only test calls prove that.
- **No-answer handling:** `call.hangup` cause + SIP response code
  read defensively (480 no-answer, 486 busy, 408 timeout, 503
  unreachable, plus cause strings) → status
  `missed_no_answer`/`missed_busy`/`sip_unreachable`, disposition
  `no_answer`/`busy`/`failed`, callback task (+4h) + notification,
  timeline + audit, all idempotent per call (duplicate hangup or a
  later recording never creates a second task).
- **Post-call sync:** unchanged contract, now stamps
  `transport='sip_trunk'` + `sip_destination` on `agent_call_syncs`
  (PC-reported wins, then the inbound leg, then routing config;
  unknown stays NULL) and back-fills the inbound call if missing.
  Sync carrying a SIP credential field is refused.
- **Webhook wiring fix:** `call.gather.ended`,
  `call.machine.detection.ended` and the voicemail recording handler
  were imported/allowed but never actually called from
  `telnyxVoiceWebhook` before batch D; they are now wired (gather →
  IVR choice, AMD → dialer policy, recording.saved → voicemail
  metadata + task, alongside the existing MCA-035 ingest).
- **UI:** Calling tab gains a SIP trunk section — agent online
  (heartbeat) / destination configured / last inbound via SIP
  status, per-config SIP fields with edit form (destination, trunk
  id/name, ring timeout, fallback mode, no-answer action), honest
  labels (no credential field, cannot-reroute, heartbeat ≠ SIP
  registration). Inbound log shows transport/destination/SIP code.
- **Env:** no new app env vars. PC-side names unchanged
  (`MCA_BASE_URL`, `SOPHIA_AGENT_KEY`, `SOPHIA_AGENT_TOKEN`).

## Batch D columns (appended to 0013, additive only)

`inbound_routing_configs`: `sip_destination`, `sip_trunk_id`,
`sip_trunk_name`, `sip_ring_timeout_seconds`, `sip_fallback_mode`,
`sip_no_answer_action` (+ org/destination index).
`inbound_calls`: `transport`, `sip_destination`, `sip_trunk_id`,
`agent_online_at_routing`, `hangup_cause`, `sip_response_code`
(+ org/transport/started index).
`agent_call_syncs`: `transport`, `sip_destination`.
No credential/password column anywhere.

## Verified in code vs user-to-verify in Telnyx portal / on the PC

Verified in code (tests, mocked seams — no real calls):
destination validation + credential refusal, online/offline routing
decisions with heartbeat + destination recorded, no media commands
on SIP legs, failover-leg voicemail media, 480/486/503 no-answer →
missed status + one task + notification (idempotent), recording
after no-answer → voicemail reusing the task, sync transport stamp,
cross-org isolation, webhook payload wiring.

**User must verify/configure (not asserted by this code):**

Telnyx portal:
1. SIP connection/trunk exists and is the connection the inbound
   number is assigned to (number → SIP connection, not only a Voice
   API application); note the exact SIP destination/endpoint
   identifier the trunk presents and record it verbatim on the
   routing config, plus the trunk/connection id+name as references.
2. Webhook URL on the SIP connection (where supported) points at
   `<app>/webhooks/telnyx/voice`, with the same signing/public-key
   setup as the existing voice webhooks; confirm which events the
   SIP connection actually sends (initiated/answered/hangup/
   recording) and inspect one real payload to confirm which
   SIP/destination/cause/code fields it carries — MCA reads them
   defensively, it does not assert their names.
3. No-answer/failover behaviour: whether the trunk can fail over to
   a Voice API application (or another connection/number) on
   no-answer/unreachable, and after what ring timeout. Without
   that, offline fallback is log + callback task only — no IVR/
   voicemail media. If failover exists, give the failover leg a
   routing config with no SIP destination (or confirm the payload
   marks it as failover/Voice-API) so MCA may drive its media.
4. Recording settings on the connection (enabled or not, format,
   where recordings surface) — MCA stores metadata only; audio
   stays at Telnyx.
5. Transport/codecs as **options to verify, not asserted**: UDP vs
   TCP vs TLS signalling, SRTP or not, codec list/order, and the
   ports involved — whatever is chosen must match the PC endpoint
   exactly. Authentication mode for the trunk (registration with
   credentials vs IP authentication) likewise.
6. Caller-ID / number format presented on inbound (E.164 or not),
   so lead matching by caller number works.

Home PC (Sophia):
7. Sophia's SIP endpoint registers to / is reachable from the
   Telnyx trunk with the credentials configured **on the PC only**
   (never in MCA); registration stays up (sleep/power settings,
   auto-restart) — heartbeat to MCA does not prove this.
8. NAT/firewall: whatever the chosen transport needs (outbound
   registration usually avoids inbound port-forwarding; IP-auth
   trunks may need a static/reserved public IP or DDNS hostname
   kept current, plus firewall allowances) — verify against the
   actual Telnyx connection settings, do not assume.
9. PC agent env: `MCA_BASE_URL` (this app), `SOPHIA_AGENT_KEY`,
   `SOPHIA_AGENT_TOKEN` (one-time token from the Calling tab);
   heartbeat ~30s; post-call sync includes outcome/disposition and
   may report `transport: "sip_trunk"` + `sipDestination`.
10. Ring/no-answer timing on the PC (how long Sophia rings before
    giving up) aligned with the trunk timeout and the MCA routing
    config's recorded ring timeout.
11. Test calls, both paths, before relying on it: agent on (Sophia
    answers over SIP, sync lands with transport stamp), agent off /
    PC unreachable (caller experience, hangup cause/code logged,
    missed task created, failover voicemail if configured), and
    after-hours.

## Batch D tests

`tests/sprint5-batch-d.test.ts` (7 tests): migration additive SIP
columns + no credential columns + still 43 tables, destination
validation (URI/endpoint/token, embedded-password and bad-shape
refusals), hangup classification (480/486/408/503 + causes) and
defensive signal extraction (incl. credential-bearing values never
extracted), routing decision online/offline fallback modes +
batch A legacy unchanged, config API (create, credential refusal
without echo, invalid mode/timeout, SDR 403, cross-org 404/empty,
status view), SIP inbound offline (fallback decision, zero media
commands) → 480 hangup missed + task/notification idempotent →
recording voicemail reusing task, online SIP leg + status view +
sync transport stamp + credential-carrying sync refused, 486/503
statuses, cross-org empty, failover leg voicemail media commands,
full webhook payload initiated/hangup/gather wiring. No real keys,
sends or calls — Telnyx fetch is a mocked seam.

## Migration runner (follow-up: no more Neon paste)

Manual Neon SQL-editor pastes of 0013 kept truncating (tables
missing, later statements 42P01). Server-side runner instead:

- UI: Settings -> Database Migrations (Agency Director only),
  `/admin-migrations`. Shows deployment environment label
  (preview/staging vs production), tables present of 43, missing
  list, leads counts; type `APPLY 0013` exactly to run.
- API: `GET /api/admin/migrations/status?migration=0013`,
  `POST /api/admin/migrations/run {migration:'0013', confirm:'APPLY 0013'}`.
  Director-only `migrations.manage` permission, rate-limited,
  audit-logged (`migration.run`), advisory-locked, sequential
  autocommit statements, stops on first error with statement
  index, idempotent/resumable by re-run. Responses never contain
  SQL or connection details.
- SQL bundled at build time: `tools/generate-migration-sql.mjs 0013`
  -> `src/server/migrations/sql0013.generated.ts` (test asserts
  byte-identical to `drizzle/0013_sprint5_calling_ai.sql`).
  Future migration: generate + one registry entry in
  `src/server/migrationRunner.ts`.
- Applies to whichever DB the deployment points to: staging
  preview first (verify 43/43, leads total 2), then production
  after merge (verify 43/43, leads total 5,198).

## Migration 0013 legacy-table hardening (2026-12-20)

First live runner attempt on staging: status 3/43, stopped at
statement 9/310, `column "lead_id" does not exist` (42703). Cause:
`inbound_calls` is a legacy runtime-created table predating Sprint 5
(migration 0009 already had to add `organization_id` to it), so
`CREATE TABLE IF NOT EXISTS` skipped and the lead index failed.
0013 is now phased (290 statements) to complete against ANY
pre-existing partial/legacy version of its 43 tables:

1. Per table: create if absent (fresh shape, no inline FKs), then
   one ALTER adding EVERY column (`ADD COLUMN IF NOT EXISTS`, type +
   default, never NOT NULL, never inline FK). NOT NULL-without-
   default columns (incl. `organization_id`) land nullable on legacy
   tables — no fabricated sentinels/orgs; legacy NULL-org rows stay
   service-context-only under RLS, as under 0009.
2. Per-table DO block: backfill + SET NOT NULL for defaulted
   NOT NULL columns; add PK on `id` if none. Guarded.
3. Per-table DO block: 143 FKs as named `<table>_<column>_fk`
   constraints (CASCADE preserved), skipped if an FK already covers
   the column. Guarded.
4. Indexes: plain direct; 21 unique indexes guarded DO blocks.
5. Per-table DO block: ENABLE/FORCE RLS + tenant_isolation policy.

Guarded-step failures (orphan FK rows, duplicates blocking a unique
index, un-backfillable NOT NULL) RAISE NOTICE
`MCA_MIGRATION_WARNING: ...`; the runner collects notices and
surfaces `warnings`/`warningCount` in the API result, audit
`newData` and the Database Migrations page. Run still succeeds;
fix the named data and re-run to complete those steps (uniqueness
is never silently dropped on a fresh install — every FK/unique
index is created there). No runtime ensure-schema code creates any
0013 table (checked: callingRepository has none; legacy
`inbound_calls` DDL predates the current codebase), so nothing
recreates a legacy shape after migration.

Re-run steps (staging): push branch -> preview redeploys -> Settings
-> Database Migrations -> banner Preview/staging, leads 2 -> type
`APPLY 0013` -> expect 290/290, 43/43 tables, leads still 2, warnings
listed if legacy data blocks any guarded step. Production: same
after merge, banner Production, leads 5,198 unchanged.

## Migration 0013 inbound_calls UUID alignment (2026-12-20)

Staging re-run after the phased hardening: **43/43 tables,
290/290 statements, leads 2**, with exactly 5 guarded warnings —
FKs `voicemail_messages` / `call_followup_tasks` /
`agent_call_syncs` / `call_disposition_records` /
`human_handoff_requests` `.inbound_call_id -> inbound_calls.id`
"cannot be implemented". Operator query confirmed the legacy
`inbound_calls.id` data_type is **uuid**; Sprint 5 had created the
five referencing columns as integer and typed `inboundCallId` as
number in the app.

Fix (production-safe; production `inbound_calls` may hold real UUID
rows and is never converted/dropped/rewritten):

- Fresh shape: `inbound_calls.id uuid PRIMARY KEY DEFAULT
  gen_random_uuid()` (guarded `CREATE EXTENSION IF NOT EXISTS
  pgcrypto`; core since PG13), five `inbound_call_id uuid` columns.
- New phase 1.5 (one guarded DO, after all column adds, before
  FKs): an already-applied integer `inbound_call_id` converts to
  uuid ONLY when empty/all-NULL (`USING NULL::uuid`); non-null
  integer values warn by name and are left untouched. An integer
  `inbound_calls.id` (earlier 0013 fresh shape) converts only when
  no row carries an id; real rows warn and stay. A uuid id only
  gains a `gen_random_uuid()` default when it has none.
- App: `InboundCall.id` and every `inboundCallId` are
  `string | null` (UUID); repository generates the UUID app-side on
  insert (works even if a legacy column has no DB default), maps
  UUIDs verbatim (no `Number()` coercion), agent-sync/handoff APIs
  validate UUID shape (`INBOUND_CALL_ID_INVALID`), inbound lists
  sort by timestamp, not id.
- Statement count now **292**. Staging re-run expectation:
  **292/292, 43/43 tables, leads 2, 0 warnings** (the five integer
  columns are empty and convert; the five FKs then add). Production
  after merge: same page, banner Production, leads 5,198 unchanged,
  0 warnings expected unless a referencing column somehow holds
  non-null integers (then it warns by name instead of destroying
  data).
