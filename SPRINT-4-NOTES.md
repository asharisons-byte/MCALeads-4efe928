# Sprint 4 notes — lead management (batches A + B + C, final)

Branch: `sprint-4/lead-management` (tree = Sprint 3). Batch A:
MCA-031 custom fields/tags/segments/smart lists/saved views,
MCA-032 multiple pipelines/stages + SLA/assignment rules.
Batch B: MCA-033 async import + verification/enrichment,
MCA-034 duplicate candidates/merge/undo.
Batch C (final): MCA-035 call recording metadata + on-demand Telnyx
playback/transcription, MCA-039 per-tenant numbers + campaign builder,
MCA-046 real email sending provider.
**Nothing here is deployed.** Production merge, migration application
and env changes are separate, explicitly approved steps.

## Migration 0012 — apply order

One file: `drizzle/0012_sprint4_lead_management.sql` (idempotent,
additive only). Apply it **once, whole, on staging first**, after
0007–0011, before enabling lead-management mutations in an environment.
It adds twenty-one tenant tables, all `organization_id NOT NULL` + FORCE
RLS `tenant_isolation`: the ten batch A tables
(`custom_field_definitions`, `lead_custom_field_values`, `lead_tags`,
`lead_tag_assignments`, `lead_segments`, `lead_saved_views`,
`pipelines`, `pipeline_stages`, `lead_pipeline_assignments`,
`assignment_rules`) plus the four batch B tables
(`lead_import_runs`, `lead_contact_verifications`, `lead_enrichments`,
`lead_merge_records`) plus the seven batch C tables
(`call_recordings`, `org_sender_assignments`, `campaigns`,
`campaign_recipients`, `email_consents`, `email_suppressions`,
`email_send_attempts`).

Pre-migration behaviour (a late apply cannot lock anyone out): reads
degrade to empty lists / a virtual, explicitly unpersisted default
pipeline with `storeAvailable: false`; mutations fail closed with 503
`LEAD_MANAGEMENT_STORE_UNAVAILABLE`. Existing `leads.lead_status` stage
flow is untouched either way.

## Behaviour summary

- **RBAC:** new `leads.manage` permission (Agency Director + Sales
  Manager) builds fields/tags/segments/pipelines/stages/assignment
  rules and runs the SLA escalation sweep. Day-to-day work (custom
  values, tagging, segment evaluation, moving a lead, applying rules,
  own saved views) stays on `leads.read`/`leads.write`. Mutations are
  plan-gated via `requirePlan({})`: grandfathered legacy orgs and
  active/trialing subscriptions pass; expired/canceled get 402 +
  audited denial. Reads of own data are never plan-gated.
- **Counts** are computed live over leads visible to the actor
  (restricted sales roles see only their own leads) and labelled
  `countScope: leads_visible_to_actor`. Segment scans page through at
  most 100,000 leads and report `truncated` if that ceiling is hit.
- **Custom fields:** text/number/boolean/date/select/multi_select,
  per-org unique key (immutable after creation), required fields cannot
  be cleared, type cannot change while values exist, archive keeps
  values, hard delete only when unused.
- **Tags:** per-org slug taxonomy, idempotent bulk assign/unassign,
  archive vs hard delete (assignments cascade on hard delete).
- **Segments = smart lists:** rules over core fields, `tag`
  has/not_has, and `custom:<key>`; match all/any; evaluated live, never
  stored counts. Saved views are private or org-visible and may
  reference a segment (smart list with live count/leads) or carry
  filters only (no server-side lead set — stated in the API response).
- **Pipelines:** default pipeline seeded lazily per org; its stages
  mirror the pre-Sprint-4 `lead_status` names and moving a lead inside
  it syncs `lead_status`. A lead with no assignment row is implicitly
  in the default pipeline at its `lead_status` stage (counted as such;
  unknown stage names are reported as `unmappedStageLeads`, not
  dropped silently). Non-default pipelines never rewrite
  `lead_status`. One live default per org; default cannot be
  archived/deleted; stage delete requires reassigning its leads.
- **SLA:** per-stage `sla_hours` (terminal stages have none); entering
  a stage sets `sla_due_at`; states on_track/due_soon/breached/
  escalated. The escalation sweep flags breached assignments
  (level +1, at most once per 24h per lead) with audit entries.
  **No email/notification is sent** — there is no notification handler
  wired; the flag + audit entry are the record. Only explicit pipeline
  assignments carry timers; implicit default leads have none until
  assigned.
- **Assignment rules:** priority order, first active match wins.
  Round-robin rotates from the persisted cursor; territory rules match
  states/cities/postal prefixes/industries/niches/sources and rotate
  among their assignees (one assignee = fixed owner). Inactive
  assignees are skipped; assignees must belong to the org. Dry-run
  previews without persisting owner or cursor. Applying writes the
  lead owner through the existing `updateDbLead` assignment path.
- **Audit:** every mutation writes an audit entry (`lead.*` actions);
  plan-gate and permission denials keep their Sprint 3 auditing.

## Known residuals

- Segment/tag/pipeline counts load the org's visible leads into the
  app (paged, capped at 100,000 with a `truncated` flag) rather than
  pushing rules into SQL; fine at current scale, revisit for very
  large orgs.
- Round-robin cursor updates are last-write-wins under concurrent
  applies (no row lock across lead-owner + cursor writes); a race can
  repeat an assignee, never assign outside the rule/org.
- SLA escalation has no scheduler/cron wiring and sends no
  notification; it runs when a manager calls the sweep (UI button or
  API). Wiring it to the Sprint 2 job queue is a later batch decision.
- The UI is a minimal management page (single-rule segment form,
  stage lists as text); multi-rule segment building and drag-and-drop
  pipeline boards are API-complete but UI-light.
- DB paths are covered by the in-memory mirror semantics + migration
  shape tests; they have not run against a live Postgres with 0012
  applied (staging verification still required, as with 0011).

## Batch B — MCA-033 async import + verification/enrichment

- **Async import** (`POST /api/lead-management/imports`, leads.write +
  plan gate): rows (max 5,000/run) are staged in `lead_import_runs` and
  a `lead_import` job goes on the Sprint 2 durable queue
  (`outbound_jobs`); the cron drain (`/api/cron/drain-jobs`) processes
  it in 100-row chunks through the existing `batchImportDbLeads`, so
  dedup is identical to the synchronous import (confirmed duplicates
  merge/skip, possible duplicates held unless `allowPossible` /
  `allowPossibleRowIndices`). The synchronous
  `POST /api/leads/batch-import` route is unchanged.
- Progress + per-row results (`inserted`/`merged`/`skipped_duplicate`/
  `possible_duplicate`/`error` with reasons) persist after every chunk;
  `next_row_index` is the resume cursor and rows get deterministic
  `IMP-<run>-<index>` lead ids when they have none, so a queue retry
  resumes and re-processing a chunk dedups instead of double-inserting.
  Staged rows are cleared at terminal states except failed/blocked
  (kept for the retry endpoint). Cancel is honoured between chunks.
- Contact cap is checked for the whole file at enqueue (402, audited,
  same as sync) and again per chunk before inserting; losing the cap
  race ends the run `blocked` rather than over-importing. Inserted
  contacts are metered idempotently per lead id. Restricted sales
  roles import into their own assignment; foreign assignee ids are
  stripped; no consent is created or inferred from import rows.
- **Verification** (`GET/POST …/leads/:id/verification[/run]`): local
  phone/email format + heuristics (NANP shape, 555-01xx fictional,
  toll-free/premium, disposable/role/typo email flags). Local results
  are `format_valid_unverified` / `format_invalid` / `missing` — never
  "verified", and no DNS/MX or carrier claim is made. Only an
  env-configured provider (`LEAD_VERIFICATION_PROVIDER_URL` +
  `LEAD_VERIFICATION_PROVIDER_API_KEY`, optional `_NAME`; POST
  `{channel,value,normalizedValue}` → `{status:verified|invalid|unknown}`)
  can set `provider_verified`/`provider_invalid`; provider failure
  falls back to the local result with a `provider_error` flag.
- **Enrichment** (`POST …/leads/:id/enrichment/run`): same shape via
  `LEAD_ENRICHMENT_PROVIDER_URL`/`_API_KEY` (POST business name +
  website domain + city/state only — no phone/email). Without a
  provider: status `unavailable`, empty `fields`, nothing invented.
  Provider fields are whitelisted; locally derived facts (website/email
  domain match etc.) are reported separately as `derived`. Import runs
  can opt into `verifyContacts` / `enrich` for newly inserted leads.

## Batch B — MCA-034 duplicate candidates + merge/undo

- **Candidates** (`GET …/duplicates/candidates`, leads.manage): scored
  pairs from the existing dedup evaluator (exact phone/email/website/
  place-id/name+city…), confirmed groups + possible pairs, dismissed
  pairs hidden, only pairs the actor can access. `autoMerge` is always
  false — there is no automatic merge path.
- **Preview** (`POST …/duplicates/preview`): per-field survivorship
  diff with non-destructive defaults (survivor wins, gaps fill from
  merged), custom-field/owner/pipeline choices, tag union, and
  do-not-contact shown locked on if either lead had it.
- **Merge** (`POST …/duplicates/merge`, leads.manage + plan gate,
  `confirm: true` required): reuses `mergeDbDuplicatePair` for standard
  history (messages/activities/notes/calls/tasks/… move to survivor,
  merged lead archived, reversible dedup backup), applies survivorship
  choices, then moves batch A/B state (tags union, custom values,
  pipeline assignment, verifications, enrichments). Cross-org pairs
  answer 404. A failure after the pair merge records `failed_partial`
  with the merge id; undo stays available. Every step is audited
  (`lead.merged` / `lead.merge_failed` / `lead.merge_undone` /
  `lead.duplicate_dismissed`).
- **Undo** (`POST …/duplicates/merges/:id/undo`, confirm required):
  restores survivor fields/owner, restores the dedup backup
  (un-archives merged lead, moves history back), and reverses every
  batch A/B move from the merge-record snapshot.
- Also fixed en route: `updateDbLead`'s duplicate guard is now
  org-scoped (another tenant's identical phone no longer blocks an
  update), and memory/DB parity for survivorship fields + Sophia
  assignment.

## Batch B residuals

- Import chunk cap check uses valid-row count, so a chunk of mostly
  duplicates can be blocked near the cap even though few contacts
  would be created (same whole-file conservatism as the sync route).
- A crash between a chunk commit and its progress write re-processes
  that chunk on retry: leads dedup by deterministic lead id, but the
  re-processed rows count as merged/skipped in the report.
- Verification/enrichment provider contract is operator-configured
  HTTPS; no provider is bundled or called without both URL and key.
  Local checks do no DNS/MX, carrier or mailbox lookup.
- Merge undo restores the merged lead's dedup keys only in memory
  mode; in DB mode the restored lead keeps `normalized_phone/domain`
  null (existing dedup-restore behaviour) until its next identity-field
  update recomputes them. Candidate detection still matches on the
  raw phone/website values.
- DB paths are covered by in-memory mirror semantics + migration shape
  tests; not yet run against live Postgres with 0012 applied (staging
  verification required, as with batch A).

## Batch C — recordings, numbers/campaigns, email

### MCA-035 Call recordings (metadata only — user override)

- **Audio stays at Telnyx. MCA stores no audio, no blob/base64, and no
  recording/download URL.** `call_recordings` holds metadata/reference
  only: Telnyx recording id (when known), call control/session/leg ids,
  org/lead/local-call link, direction, from/to, status, duration,
  channels, disclosure status, recording timestamps, transcript
  status/text (only when explicitly stored, see below), last playback
  stamp, and the source webhook event id. A migration-shape test
  asserts the table definition contains no audio/blob/bytea/base64/url
  column.
- **Webhook ingest:** `call.recording.saved` / `.completed` / `.failed`
  are handled inside the existing durable webhook flow (event row first,
  then metadata upsert). Payload `recording_urls` are deliberately not
  copied into `call_recordings`. If no lead/org can be matched, no
  tenant is guessed; the durable webhook event remains the replayable
  record. Pre-migration, metadata ingest degrades to a warning and the
  webhook still succeeds.
- **Playback is on demand:** `GET /api/recordings/:id/playback`
  (authenticated, `recordings.access`, org-scoped — cross-org is 404,
  lead-access checked, audit-logged for success/denial/failure). The
  server fetches the recording from Telnyx at request time
  (`GET /v2/recordings/:id`, Bearer `TELNYX_API_KEY`) and proxy-streams
  the media bytes with `Range` forwarded and
  `Cache-Control: private, no-store`. The Telnyx download URL is never
  returned to the client as data and never stored. If the recording id
  is unknown, a bounded list search (`GET /v2/recordings`, page size
  100, `TELNYX_RECORDING_SEARCH_PAGES` pages, default 3, max 10)
  matches locally on call control/session/leg id — no unverified
  list-filter parameter is assumed. A discovered id/duration/status is
  written back as metadata only. Missing key → 503
  `RECORDING_PROVIDER_NOT_CONFIGURED`; Telnyx 404 / not-ready / provider
  errors have distinct coded errors.
- **Disclosure gate (Sprint 2):** disclosure evidence is read from
  webhook `client_state`/payload and stored as `included` /
  `not_included` / `unknown`. Playback and transcription are blocked
  (403 `RECORDING_DISCLOSURE_NOT_INCLUDED`) when explicitly
  `not_included` while `COMPLIANCE_REQUIRE_RECORDING_DISCLOSURE` stays
  enabled. `unknown` (legacy recordings without evidence) is surfaced
  in API/UI, not silently treated as disclosed.
- **Transcription on demand only:** `POST /api/recordings/:id/transcribe`
  (`recordings.access` + plan gate, audit-logged). Provider is
  env-configured and fail-closed (503
  `TRANSCRIPTION_PROVIDER_NOT_CONFIGURED` when URL/key missing).
  Contract: POST `{recordingId, callControlId, format, downloadUrl}`
  with Bearer key; response `{transcript|text, language?, confidence?}`.
  The one-time Telnyx download URL is fetched on demand and handed only
  to the operator-configured provider; it is not stored. **Transcript
  text is stored only when the request sets `storeTranscript: true`**;
  otherwise it is returned once and not persisted.
- **UI:** recordings list on the lead call-intelligence tab and a Call
  Recordings tab, with Play (on-demand) and Transcribe buttons, a
  default-off "save transcript" checkbox, and honest unavailable /
  unconfigured / disclosure-blocked states.

### MCA-039 Per-tenant numbers + campaign builder

- **Number assignment:** `org_sender_assignments` binds a
  sender-registry identity to org/channel/purpose. Assignment requires
  `evaluateSender()` to pass — unverified, suspended, type-mismatched,
  wrong-channel, or 10DLC-incomplete numbers cannot be assigned (403,
  audited). One live assignment per org/channel/purpose; assigning a
  replacement archives the previous one. Reads `leads.read`; mutations
  `sender.manage` + plan gate.
- **Per-tenant dispatch:** SMS dispatch authorises the requested From
  number when it is a verified sender-registry identity for the actor's
  org (its messaging profile is preferred), in addition to the
  env-configured sender. Non-verified/non-env numbers are still
  rejected, never silently substituted.
- **Campaigns** (`campaigns.manage`; create/launch/pause/resume/cancel
  plan-gated on `automation_queue`): audience is a batch A
  segment/smart list or explicit lead ids, actor-visibility scoped,
  ceiling 5,000 recipients. Message templates allow only
  `{{business_name}}`, `{{contact_name}}`, `{{city}}`, `{{state}}`,
  `{{phone}}`, `{{email}}`; unknown placeholders are rejected.
- **No bypass:** preview evaluates gates without queueing; launch
  re-evaluates every recipient before queueing and records blocked
  recipients with `blockCode`/`blockReason` plus blocked-reason counts;
  dispatch re-checks gates again. SMS gates: valid phone,
  do-not-contact, Sprint 2 consent gate, compliance gate when enforced,
  quiet hours (delays the job via `runAfter`, does not block),
  frequency/attempt/timezone, cumulative plan usage cap by segments.
  Email gates: valid email, do-not-contact, email
  consent/suppression/unsubscribe gate, cumulative email plan cap.
  Campaign-level gates (verified SMS sender, email provider configured,
  email domain verified) throw before anything is queued.
- **Execution:** eligible recipients get Sprint 2 durable queue jobs
  under campaign id `campaign:<id>`; future `scheduledAt` schedules via
  `runAfter`. Pause/resume/cancel act on the durable jobs and mirror
  campaign/recipient status. Progress reports recipient counts by
  status, blocked reasons, and queue progress. Dispatch outcomes mark
  recipients sent/blocked/failed/unknown; the campaign completes when
  no queued/pending recipients remain. Launch is idempotent for an
  already running/scheduled campaign. All lifecycle actions audited.

### MCA-046 Email sending provider

- **Provider abstraction, fail-closed:** env-configured generic HTTPS
  provider (`EMAIL_PROVIDER_URL` + `EMAIL_PROVIDER_API_KEY`, optional
  `EMAIL_PROVIDER_NAME` / `EMAIL_PROVIDER_TIMEOUT_MS`). No vendor is
  bundled and no endpoint/credential is invented. Contract: POST with
  Bearer key, body `{from:{email,name}, to:[{email}], subject, text,
  html?, headers, idempotencyKey}`; success response
  `{id|messageId, status?}`. Unconfigured/invalid/non-HTTPS (except
  localhost) → 503 `EMAIL_PROVIDER_NOT_CONFIGURED`, nothing queued.
  Provider 4xx is a terminal failure; timeout/network/5xx is UNKNOWN —
  the durable job parks via `UnknownOutcomeError`, never blindly resent.
- **Domain gate:** the From domain must exist in the org's Sprint 3
  `domain_identities`, be `verified`, and have SPF, DKIM, and DMARC
  each `present` or `attested`; otherwise sending is blocked with a
  coded error.
- **Consent/suppression:** marketing email requires granted, unexpired
  consent in `email_consents` (the Sprint 2 consent registry is
  phone-keyed, hence the separate table) and no active
  `email_suppressions` row; lead do-not-contact blocks marketing and
  transactional. Transactional email skips consent/suppression/
  unsubscribe requirements but not provider/domain/plan/do-not-contact
  gates. Consent revocation also creates a suppression.
- **Unsubscribe:** marketing requires `EMAIL_UNSUBSCRIBE_SECRET` plus
  `EMAIL_UNSUBSCRIBE_BASE_URL` (or `APP_BASE_URL`). Signed HMAC-SHA256
  token over `<orgId>.<normalizedEmail>`; messages carry an unsubscribe
  footer plus `List-Unsubscribe` and one-click
  `List-Unsubscribe-Post` headers. `GET /api/email/unsubscribe` only
  renders a confirmation form (scanner-prefetch safe); `POST` performs
  the unsubscribe, creates the suppression, revokes consent, and audits.
- **Queue/metering/audit:** `POST /api/email/send` (`email.send` + plan
  feature `email_outreach`) enqueues a durable `email` job and returns
  202 (200 for a duplicate idempotency key). The job handler re-checks
  provider/domain/consent/suppression/do-not-contact and the
  `EMAIL_SENT` usage cap at send time. Confirmed sends mark the
  `email_send_attempts` row sent, meter usage idempotently by provider
  message id/job, record lead email history with the real provider id
  (or `job:<id>` fallback — never a fabricated provider id), and audit
  `email.send`. Gate blocks mark attempt/recipient blocked; unknown
  outcomes park.
- **Permissions:** new `recordings.access`, `campaigns.manage`,
  `email.send`. Agency Director and Sales Manager hold all three; SDR /
  Account Executive / Appointment Setter / Outreach Specialist hold
  recordings + email (not campaigns); Client Success holds email only;
  Operations Analyst holds none. Per-lead access checks still apply.

### Batch C env names (names only — no values set by this batch)

New: `TELNYX_API_BASE_URL` (default `https://api.telnyx.com/v2`),
`TELNYX_RECORDING_SEARCH_PAGES`, `TELNYX_RECORDING_TIMEOUT_MS`,
`TRANSCRIPTION_PROVIDER_URL`, `TRANSCRIPTION_PROVIDER_API_KEY`,
`TRANSCRIPTION_PROVIDER_NAME`, `EMAIL_PROVIDER_URL`,
`EMAIL_PROVIDER_API_KEY`, `EMAIL_PROVIDER_NAME`,
`EMAIL_PROVIDER_TIMEOUT_MS`, `EMAIL_UNSUBSCRIBE_SECRET`,
`EMAIL_UNSUBSCRIBE_BASE_URL`. Already existing and reused:
`TELNYX_API_KEY`, `APP_BASE_URL`, `CRON_SECRET`,
`COMPLIANCE_REQUIRE_RECORDING_DISCLOSURE` and the other Sprint 2
compliance/sender env names. All are documented in `.env.example`.

### Batch C staging steps

1. Apply migrations 0007–0012 whole on staging (0012 now 21 tables);
   confirm FORCE RLS on all seven batch C tables and that pre-existing
   users/leads still load (no lockout).
2. Set staging env names above with staging-only provider accounts;
   confirm `GET /api/email/provider-status` reports provider/domain/
   unsubscribe state without exposing secrets, and that unset provider
   env fails closed with the coded 503s.
3. Verify a staging sender identity, assign it as the org SMS number,
   and confirm an unverified sender cannot be assigned.
4. Record a staging Telnyx call with disclosure; confirm the recording
   webhook creates a metadata row with no URL/audio stored, playback
   streams on demand, a second org gets 404, and audit entries exist.
5. With a staging transcription provider configured, transcribe once
   without storing (transcript absent afterwards) and once with
   `storeTranscript: true` (transcript persisted).
6. Build a small segment campaign mixing consented, unconsented, and
   do-not-contact leads; preview and launch; confirm only eligible
   recipients queue, blocked reasons/counts are recorded, and
   pause/resume/cancel move the durable jobs.
7. Verify a staging sending domain (SPF/DKIM/DMARC), record email
   consent for a test inbox, send one marketing email through the
   queue, confirm metering + attempt row + audit, then unsubscribe via
   the footer link and confirm further marketing sends are suppressed.
8. Only after staging passes: production merge remains the user's gate.

### Batch C residuals

- Migration 0012 is prepared only, **not applied**; DB paths are
  covered by in-memory mirror semantics + migration-shape tests, not
  yet run against live Postgres. No real Telnyx, email, or
  transcription provider call has been made; tests use mocked fetch.
- Legacy surface kept intentionally: the pre-existing voice webhook
  still populates `calls.recording_url` / in-memory `recordingUrl`
  (existing behaviour/tests). The new `call_recordings` table and the
  batch C playback path store no URL and no audio; retiring the legacy
  column is a separate, approved cleanup.
- Disclosure status is `unknown` for legacy recordings and webhooks
  without disclosure evidence; it is surfaced, and only explicit
  `not_included` blocks while the Sprint 2 gate is enabled.
- When the Telnyx recording id is unknown, playback/transcription use
  a bounded recording-list search matched on call ids; a recording
  older than the searched pages returns an honest not-found error
  rather than a guessed match.
- The transcription provider receives a one-time Telnyx download URL
  for the requested recording (never stored by MCA); choose a provider
  whose data handling is acceptable for call audio.
- Email uses a generic env-configured HTTPS provider contract; no
  vendor adapter is bundled. Wiring a specific vendor means pointing
  the env contract at it (or a small adapter) and verifying on staging.
- Campaign audience ceiling is 5,000 recipients; segment evaluation
  reports truncation if its scan ceiling is hit, and launch returns
  truncation/missing-lead detail rather than silently dropping rows.
