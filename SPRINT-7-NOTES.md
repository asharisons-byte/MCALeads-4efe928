# Sprint 7 Notes

## Batch A — MCA-055 (design system + WCAG 2.2 AA) and MCA-056 (mobile inbox + dialer)

Local commit only on `sprint-7/final-hardening`. No push/merge/deploy, no
database or environment changes, no real keys, sends or calls. Sprint 1–6
guarantees (tenant isolation, consent gate, fail-closed billing/AI,
durable queue, honest labels) are untouched: this batch is presentation,
semantics and labelling only, plus one display-honesty fix (below).

### Audit scope and method

Static code audit (no browser/axe harness exists in this repo and no new
dependency was added) of the main surfaces: app shell, sidebar/nav,
header, dashboard (incl. telemetry grid), leads table, lead detail,
lead-management tabs and panels, SMS inbox + conversation, dialer,
approvals, settings/migrations, help, portal admin, and login /
access-denied / auth-unavailable screens. Counts below are from source
greps before → after.

Baseline findings: 17 `aria-label`s in the whole app, 6 `role=`, zero
`aria-live`, zero `tabIndex`, 1 `htmlFor`, 119 `outline-none` utilities
with no global focus style, no skip link, no reduced-motion support,
fixed `w-64` sidebar with no mobile layout, and dim text that fails AA
(slate-500 `#64748b` ≈ 3.3:1 and slate-600 `#475569` ≈ 1.9:1 on the
hover surface; placeholders and table headers used `#64748b`).

### MCA-055 — what was fixed

- **Design tokens**: `src/design/tokens.ts` is the source of truth
  (surfaces, text, accents, focus ring, 44px touch target) mirrored in
  `src/index.css` (`@theme` + CSS variables). `CONTRAST_PAIRS` lists
  every text token on every surface; tests recompute the WCAG ratios.
- **Contrast**: Tailwind slate-500/600 are re-based to AA values
  (`#8494ad` / `#7c8da6`, ≥ 4.5:1 on every MCA surface), so the ~420
  existing `text-slate-500/600` usages pass without a class rewrite.
  Placeholder, table-header, `--outline` and `hud-text-outline` colours
  raised likewise. Neon purple is documented decorative-only; violet
  text uses `#c4b5fd`.
- **Visible focus**: unlayered `:focus-visible` 2px cyan outline +
  offset at the end of `index.css`, deliberately winning over the 119
  `outline-none` utilities. Forced-colours mode keeps a Highlight ring.
- **Keyboard**: skip link to `#main-content` (tabIndex −1 landmark),
  Escape closes header dropdowns and the mobile drawer, shared
  `useModalA11y` focus trap (focus in, Tab cycles, Escape closes,
  focus restored) applied to the dialer and all three approval
  dialogs. Dialer Escape is ignored mid-call so it cannot drop a live
  call; End Call / Close remain explicit.
- **Names/roles/live regions**: mechanical codemod added 486
  `aria-label`s across 84 files (icon-only buttons from `title`/icon,
  ✕ buttons as "Close", inputs/selects/textareas from placeholder,
  title or value-variable name; example-only placeholders skipped).
  Totals after: 503 `aria-label`, 49 `role=`, 13 `aria-live`.
  Nav groups labelled, `aria-current` kept, tab lists
  (lead management, approvals) use `tablist`/`tab`/`aria-selected`,
  filter toggles use `aria-pressed`, errors use `role="alert"`,
  notices/loading/sync/call-state use `role="status"`, message list
  is `role="log"`, login screens are `<main>` landmarks, 404 and
  help/portal headings corrected to `h1`, dashboard heading order
  fixed, chart wrapped with an `aria-label` summary.
- **Click-only divs**: sidebar telemetry, all 10 dashboard telemetry
  cards, dashboard priority-lead cards, leads-table business-name and
  latest-message cells, and the inbox thread row (explicit
  "Open thread" button; row click kept for mouse) are now real
  buttons. Row checkboxes are named per lead.
- **Reduced motion**: `prefers-reduced-motion` stops animation/
  transition/smooth-scroll globally.
- **Empty/error states**: shared `EmptyState` / `ErrorState` /
  `LiveRegion` / `SkipLink` / `QueueStatusChip` in
  `src/components/a11y.tsx`; existing empty states on inbox,
  conversation and approvals gained `role="status"`.
- **Images**: audit found 4 `<img>` elements, all already had `alt`;
  a test now guards that.

### MCA-056 — what was fixed

- **Mobile shell**: bottom navigation (Home / Leads / Inbox / Dialer /
  More, 56px targets, safe-area padding, `aria-current`, unread and
  approvals badges) below `md`; the sidebar becomes an overlay drawer
  (scrim + close button + Escape) so every desktop route stays
  reachable; QuickActionDock yields to the bottom nav on mobile;
  header search flexes, filters collapse below `lg`, icon buttons are
  44px on mobile. Main content gets bottom padding so nothing hides
  behind the nav.
- **Inbox**: thread panel moves first on mobile, filter tabs are
  44px with `aria-pressed`, row actions are 44px and wrap, empty
  state is announced, search input is 16px on mobile (no iOS focus
  zoom) with a 44px target.
- **Conversation**: `72dvh` on phones, wider bubbles, sticky composer
  with safe-area padding, 44px send button with a state-aware label,
  send errors `role="alert"`, blocked-send reason `role="status"`.
- **Honest queue states (display bug fixed)**: the conversation view
  rendered every non-failed, non-delivered outbound status — including
  QUEUED / PENDING / UNKNOWN — as "Sent". `src/lib/queueStatus.ts`
  now labels existing durable-queue/provider statuses honestly:
  "Queued — not sent yet", "Sending…", "Unknown — verify before
  resending", and only explicit SENT/DELIVERED may claim delivery.
  The inbox list shows the same chip. No send behaviour changed.
- **Dialer**: full-screen sheet on phones (`100dvh`), scrollable
  columns, sticky one-handed call controls with safe-area padding,
  56px labelled keypad keys, `type="tel"` number input, mute/hold/
  keypad `aria-pressed`, call state announced via live region
  (duration timer excluded so it does not announce every second).
- **Approvals + lead quick view**: approval actions wrap and share
  width at 44px on phones, dialogs are capped/scrollable sheets;
  lead detail gets a sticky mobile back/next-lead bar and 44px stage
  select. Shared panel button/input classes (lead management, help,
  portal, calling, automation, AI ops, etc.) now carry 44px targets.
- **PWA-ready, honestly**: `public/manifest.webmanifest` + generated
  192/512/maskable/apple-touch PNG icons, theme colour and
  `viewport-fit=cover`. **No service worker** is registered: caching
  the authenticated shell risks serving a stale session after
  sign-out or revocation, so installability is offered without any
  offline claim; the manifest description says a network connection
  is required. There is no offline send queue in the browser — queued
  work is the existing server-side durable queue, shown as queued.

### Tests

`tests/sprint7-batch-a.test.ts` (9 tests): contrast matrix recomputed
from tokens, CSS guarantees (AA re-base, focus-visible, reduced
motion, skip link, 44px, safe area, forced colours), queue-status
honesty unit tests, shell/nav/inbox/dialer/tab/dialog static checks,
aria-label scale + img-alt guard, manifest/icon validity (real PNGs,
dimensions match) and no-service-worker assertion.

### Residuals (honest)

- **Not axe-clean and not screen-reader verified.** No browser was
  run; this is a static audit. A real axe + NVDA/VoiceOver pass on a
  staging build is still needed before claiming WCAG 2.2 AA
  conformance.
- 35 click-handler `div`s remain outside the audited main surfaces
  (command-center widgets, audits/proposals, media attachments, some
  modal backdrops). Several wrap nested buttons, so they need
  per-widget restructuring rather than `role="button"`.
- Small text remains widespread (`text-[10px]` × ~580, `text-[9px]`
  × 42 after sidebar badges were raised to 11px). Contrast now
  passes, but 10px labels are a readability debt.
- Only the dialer and approval dialogs have the focus trap; the many
  other modals (import, composer, call detail, Sophia, etc.) still
  rely on their close buttons and need the same treatment.
- Codemod labels derived from value-variable names (e.g. "Amd
  policy") are serviceable, not editorial; visible `<label>` elements
  mostly still lack `htmlFor` association (aria-label covers the
  accessible name).
- Touch targets were raised on audited surfaces and shared classes;
  dense desktop tables/toolbars elsewhere still have sub-44px
  controls (WCAG 2.2 AA 2.5.8 minimum is 24px; 44px is our mobile
  convention, not yet universal).
- Charts (recharts) have summary labels only; no data-table
  alternative yet.
- PWA install prompts depend on the serving origin/HTTPS; not
  verified against production. No offline mode is claimed or built.

## Batch B — MCA-057 (SSO/SAML + MFA enforcement) and MCA-058 (SOC 2 readiness + pen-test readiness)

Local commit only on `sprint-7/final-hardening`. No push/merge/deploy,
no database or environment changes, no real keys, sends or calls.
Sprint 1–6 guarantees preserved; migration 0015 is additive only.

### Lockout protection (critical, by design)

- No policy row = MFA off + SSO off + `grandfatheredExempt=true`.
  Applying 0015 changes nothing for the legacy org/users.
- Enforcement requires a director to explicitly clear the exemption
  AND set `required` AND pass the grace period (`mfaEnforcedFrom` +
  `mfaGraceDays`, default 14). Role scoping (`mfaRequiredRoles`)
  can narrow it further.
- Even then only sensitive actions are gated (security policy/SSO
  config changes, recovery-code regeneration, MFA disable, audit
  export, migration run) via `requireMfaStepUp`. Plain login, core
  CRM reads/writes and the enrolment endpoints themselves are never
  gated, so a required-but-unenrolled user can always enrol.
- Director recovery path: (1) one-time recovery code at step-up;
  (2) another director resets policy/enrolment; (3) operator clears
  the `security_policies` row or re-sets `grandfathered_exempt=true`
  in the database. There is no code bypass.

### MCA-057 — what was built

- **SSO, env-configured fail-closed**: `MCA_SSO_ENABLED` master
  switch (unset = honest 503 `SSO_NOT_CONFIGURED`), SP entity/ACS and
  OIDC redirect from env/`APP_BASE_URL`. Per-org IdP config is DB
  config entered by the director (`security.manage`, director-only):
  protocol, issuer/entity ID, metadata/SSO/JWKS/authorization/token
  URLs (https-only, credential-embedding rejected), client ID +
  secret (AES-256-GCM under `MCA_ENCRYPTION_MASTER_KEY`, fail closed
  without it), audience, public IdP certificate, attribute mapping,
  captured domains (exact-domain match), enforcement
  (off/optional/required). No IdP endpoint is ever invented.
- **OIDC is really verified**: discovery only off the configured
  issuer (`/.well-known/openid-configuration`, issuer must match),
  PKCE S256 authorization URL, ID-token verification via jose
  against the IdP JWKS (signature/issuer/audience/expiry/nonce).
- **SAML**: SP metadata (`WantAssertionsSigned=true`), redirect-
  binding AuthnRequest (DEFLATE+base64), assertion validation for
  XXE/DOCTYPE, exactly-one-assertion (wrapping), unsigned rejection,
  issuer, audience, NotBefore/NotOnOrAfter with clock skew, NameID/
  email attribute extraction. **Signature acceptance requires an
  injected XMLDSig verifier; none is wired (no XMLDSig library in
  the dependency set), so production SAML assertions are checked
  structurally and then rejected with
  `SAML_SIGNATURE_VERIFIER_NOT_CONFIGURED` — never fake-accepted.**
  Wiring a verifier is the remaining operator/vendor decision.
- Callback validation proves identity claims and audits them;
  session issuance stays with the existing Firebase sign-in (no
  parallel session system invented).
- **MFA TOTP (RFC 4226/6238)**: 160-bit secret shown once with
  otpauth provisioning URI, pending until a code verifies, ±1-step
  drift, counter-replay rejection, 5-failure/15-minute lockout.
  Secrets are AES-256-GCM encrypted at rest under the existing
  master-key pattern — a hashed verifier is impossible because the
  server must recompute HOTP codes — and enrolment fails closed
  without the key. Recovery codes (10) are shown once, SHA-256
  hashed, single-use, regeneration invalidates the old set.
- **Policy/session/network**: per-org/role MFA policy
  (off/optional/required + grace), SSO enforcement, session max
  age/idle evaluation seam (`GET /api/security/session-status` is
  the login step-up seam), IP allowlist (IPv4/IPv6 exact + CIDR),
  trusted-device registration (device id hashed) with
  off/register/trusted_only policy, audit retention days (30-day
  floor). All mutations and denials audited.
- Permissions: `security.manage` director-only (managers cannot
  weaken MFA/SSO policy); `compliance.read/manage` director+manager
  (analyst read-only). Own-MFA needs no permission.

### MCA-058 — what was built

- **Controls inventory**: 32 controls mapped to SOC 2 criteria
  (CC1–CC9, A1, C1) with honest implemented/partial/planned status
  and evidence pointers to code/tests; org attestations can record
  a reviewed status/note. **Readiness, not certification — no SOC 2
  report exists.**
- **Audit log export**: CSV/JSON, org-scoped, `compliance.manage` +
  step-up gated, redacted by default (email/IP/UA masked, PII
  scrubbed from payloads), CSV formula-injection guard, row cap
  (`MCA_AUDIT_EXPORT_MAX_ROWS`), export itself audited + job row.
  Retention is policy config + reporting; **no automated purge job
  is built** — deletion stays an operator action.
- **Access reviews**: snapshot of org members with stale-access
  flags (never logged in / no login >90 days), keep/revoke/
  needs-change decisions, sign-off blocked while items are pending.
  Decisions are recorded; revoking access itself stays in Team
  management.
- **Vulnerability reporting**: operator imports `npm audit --json`
  (CI/local); parser validates shape and summarises severities +
  packages. No report = honest "scan not run — this does NOT mean
  there are no vulnerabilities". No scanner runs in-app.
- **Pen-test readiness**: 13-item checklist (external test =
  `not_ready`, explicitly not performed/claimed) + internal
  security test suite (`tests/security-internal.test.ts`): authz,
  tenant isolation, injection/SSRF-shaped input, XSS-as-data,
  security headers, MFA rate limiting.
- **DPA/subprocessor register**: seeded defaults (Neon, Vercel,
  Firebase, Telnyx, Stripe, Gemini) labelled operator-to-confirm
  with DPA status `unknown`; org can record purpose/data
  categories/location/DPA status. Defaults are not evidence of a
  signed DPA.

### Migration 0015

12 tenant tables: `sso_configurations`, `security_policies`,
`mfa_enrolments`, `mfa_recovery_codes`, `security_step_up_grants`,
`trusted_devices`, `access_reviews`, `access_review_items`,
`audit_export_jobs`, `vulnerability_reports`, `subprocessors`,
`compliance_control_attestations`. Hardened phased shape like
0012–0014 (create + add-all-columns, guarded backfill/NOT NULL/PK,
guarded named FKs, guarded unique indexes = repository ON CONFLICT
targets, FORCE RLS + tenant_isolation), 76 statements, registered
in the runner with bundled generated SQL + `APPLY 0015` UI entry.
Referenced tables are serial-integer PKs and every referencing
column is integer — no UUID hazard. Pre-migration: reads degrade
(`storeAvailable=false`), security mutations fail closed 503, core
CRM unaffected. Runbook: Neon backup branch first, staging preview
APPLY 0015 (expect 76/76, 12/12 tables, leads unchanged, 0
warnings), then production the same way.

### UI

Settings → Security & Compliance (`/security-compliance`, all
members; admin sections explain the director-only gate instead of
erroring): Security tab (own MFA enrol/verify/recovery, policy +
session/IP/retention form, SSO config list + add form) and
Compliance tab (controls + pen-test checklist, access reviews with
decide/sign-off, audit export download, vuln import, subprocessor
register). Batch A standards: aria labels, tablist/tab semantics,
44px targets, role=status/alert.

### Env names added (names only in .env.example)

`MCA_SSO_ENABLED`, `MCA_SSO_SP_ENTITY_ID`, `MCA_SSO_ACS_URL`,
`MCA_SSO_OIDC_REDIRECT_URI`, `MCA_MFA_ISSUER`,
`MCA_MFA_STEP_UP_TTL_MINUTES`, `MCA_AUDIT_EXPORT_MAX_ROWS`.
Reuses `MCA_ENCRYPTION_MASTER_KEY` and `APP_BASE_URL`.

### Tests

`tests/sprint7-batch-b.test.ts` (17 tests: RFC TOTP vectors/replay,
recovery hashing, grandfather/grace/role policy, IP/session policy,
permissions, SSO config validation, SAML seam + structural
rejections, SP metadata escaping, OIDC discovery + real RS256
verification/nonce/audience, enrol→verify→step-up→recovery service
flow + tenant isolation, sensitive-action gate, controls honesty,
npm-audit parsing/not-run, audit export redaction/CSV guard/org
scope, access-review stale/sign-off, 0015 registry + phased shape)
and `tests/security-internal.test.ts` (3 HTTP tests: authz/tenant
isolation, injection/XSS/headers/SSO fail-closed, MFA rate limit).

### Residuals (honest)

- **SAML assertion acceptance is not live** until an XMLDSig
  verifier library is chosen and wired into the seam; until then
  SAML callbacks reject fail-closed. OIDC verification is complete
  but untested against a real IdP (no real IdP/keys in this batch).
- SSO proves identity claims; it does not replace Firebase session
  issuance. Domain-capture enforcement at password login is policy
  + start/callback endpoints, not a Firebase-side block.
- Session max-age/idle and IP/device controls are evaluated at the
  session-status seam and sensitive-action gate, not enforced on
  every request (per-request enforcement needs auth_time/activity
  plumbing in `requireActiveUser`).
- SOC 2: readiness inventory only. No auditor, observation period,
  SIEM/alerting, automated backup verification/restore drill,
  formal IR plan, or external pen test. Audit retention has no
  purge job. Vulnerability scanning is import-only (operator/CI
  must run `npm audit`).
- Access-review member snapshot needs the DB; without it the review
  is honestly empty-labelled. Revoke decisions do not themselves
  deactivate users.

## Batch C — MCA-059 (split monoliths) and MCA-060 (E2E + contract tests)

Local commits only on `sprint-7/final-hardening`. No push/merge/deploy,
no database or environment changes, no real keys, sends or calls.
Sprint 1–6 guarantees preserved; extractions are verbatim moves with
re-export shims, verified by tsc + targeted tests after each step and
the full suite at the end.

### MCA-059 — before/after (lines, measured with wc -l)

| File | Before | After | Extracted to |
| --- | ---: | ---: | --- |
| `src/db/repository.ts` | 13,187 | 9,525 | `repositoryState.ts` (293, shared in-memory state + agency settings + lead write lock), `usersRepository.ts` (706), `dashboardRepository.ts` (700), `duplicateRepository.ts` (1,205), `noReplyArchiveRepository.ts` (672), `leadReadRepository.ts` (60), `leadDedupSchema.ts` (245, dedup runtime DDL), pure helpers to `repositoryShared.ts` |
| `server.ts` | 6,087 | 5,059 | `src/server/deterministicContent.ts` (1,060, 14 pure no-provider fallback generators) |
| `src/services/messagingService.ts` | 3,099 | 2,810 | `smsEligibility.ts` (336, phone/opt-out/eligibility helpers; `detectSMSType` stays — it depends on `getSMSMessages`) |
| `src/routes/databaseRoutes.ts` | 2,590 | 1,720 | `smsDatabaseRoutes.ts` (974, SMS inbox/read/attempts/history/no-reply/cron/analyzer, mounted at the same position so route order is unchanged) |
| `src/App.tsx` | 2,438 | 2,400 | `src/app/lazyViews.tsx` (91, lazy view registry + loading fallbacks) |

How behaviour was preserved:

- Repository domain modules share the one in-memory store via
  `repositoryState.ts` live bindings; assignments go through the
  `repoState` accessor seam (imported bindings are read-only).
  `repository.ts` re-exports every moved symbol, so all 85 existing
  import sites and tests are unchanged.
- `ensureLeadDeduplicationProtection` reaches duplicate cleanup via
  dynamic import (no static cycle); bundled migration SQL and the
  migration runner were not touched.
- `App.tsx` beyond the lazy registry is one stateful shell component;
  it was deliberately not split further in this batch (risky rewrite
  for little gain). Same honesty for the remaining repository core
  (leads CRUD, consent/attempts, inbound/unread SMS): still large,
  now with domain seams around it.
- Strict-TS improvement is modest and honest: extracted modules carry
  typed state/interfaces (`repositoryState` record types, archive/
  reconciliation result types moved with the state), but moved code
  kept its existing `any` where it had it — no cosmetic retyping.

### MCA-060 — E2E + contract tests, feature-flag seam

- `tests/e2e-critical-flows.test.ts` (6 tests): in-process HTTP
  against the real app, Firebase verifier stubbed, in-memory stores,
  Telnyx HTTP intercepted and counted. Login/org isolation + lead
  CRUD (cross-org denied, no data leaked; public API cross-org is
  404), consent-gated SMS block (403 `CONSENT_REQUIRED`, zero jobs,
  zero provider calls) then allowed after consent, migration runner
  status/confirm-gate/`APPLY 0015` against a mock executor +
  idempotent re-run + unknown-migration refusal, API key
  valid/invalid/scope-denied/revoked, money path signup → local
  trial (Stripe unconfigured — `stripeSubscriptionId` asserted null,
  nothing faked) → batch import → first send blocked, feature flags.
- `tests/contract-api.test.ts` (6 tests): OpenAPI paths/methods ==
  public API v1 route table (both directions), lead/error wire
  shapes, outbound webhook `X-MCA-*` signing verified independently
  + live signed delivery via mocked fetch, Sophia heartbeat/poll/
  call-sync shapes + idempotency + org pinning, Telnyx fixtures
  (`message.received`, `message.finalized`, `call.initiated`,
  `call.recording.saved`) with Ed25519 test signatures, SSO/OIDC
  discovery + ID-token claim contract.
- The contract suite caught real OpenAPI drift: the Lead schema was
  missing `industry`, `postalCode`, `country`, `address`,
  `estimatedValue`, `estimatedRetainer`, `isHotTarget`,
  `assignedUserId`, `assignedTo` that `publicApiLead` returns. Spec
  fixed to match the wire shape.
- Feature-flag seam (`src/server/featureFlags.ts`): env-based
  `MCA_FEATURE_<NAME>=true|false`, honest defaults (shipped surfaces
  on, SSO off, unknown flags fail closed), `MCA_SSO_ENABLED`
  honoured for the SSO flag, snapshot on `GET /api/health`. It is a
  seam only — no per-org targeting or remote config is claimed, and
  no existing gate was re-wired onto it in this batch.
- CI-ready: `npm run test:e2e` runs both suites (12 tests).
  `.github/workflows/ci.yml` is unchanged and CI is **not** claimed
  green — the GitHub App workflows permission is still pending
  externally, so the workflow file cannot be updated/verified here.

### Final sweep

- `.env.example`: every env name read by code is now listed (names
  only), including the previously missing compliance-disclosure,
  lead verification/enrichment, Gmail and Telnyx label names, plus
  `MCA_FEATURE_*`. Platform-provided names (`VERCEL*`,
  `NODE_TEST_CONTEXT`) are documented as such.
- Help changelog gained the Sprint 7 entry (Sprints 1–7).

### Final staging runbook (operator steps, in order)

1. Push `sprint-7/final-hardening`, open PR, merge to production
   branch only on the owner's approval (merge gate unchanged).
2. Staging preview deploy; confirm the preview points at the
   staging database (lead count check: staging small, production
   5,198 — never run migrations against the wrong one).
3. Neon backup branch first (pre-sprint7 backup).
4. In-app Settings → Database Migrations on staging: banner must say
   the staging environment; type `APPLY 0015`; expect 76/76
   statements, 12/12 tables, leads unchanged, 0 warnings. (0014 must
   already be applied — it was the Sprint 6 production step.)
5. Smoke staging: login, leads list, SMS inbox (queued states read
   honestly), mobile inbox/dialer, Settings → Security & Compliance
   (MFA enrolment optional, grandfathered), `/api/health` shows
   `featureFlags`, public API `GET /api/v1/openapi.json`.
6. Production: same backup-branch + `APPLY 0015` sequence, expect
   76/76, 12/12, leads 5,198 unchanged, 0 warnings; then the same
   smoke checks. Legacy org/users remain grandfather-exempt — no
   lockout from applying 0015 or from this deploy.
7. Only after that, director decisions: MFA policy (required +
   grace), SSO IdP config, `MCA_SSO_ENABLED`, feature-flag overrides.

### Residuals (honest, carried forward)

- Batch A/B residuals stand: no axe/screen-reader verification yet,
  SAML assertion acceptance needs an XMLDSig verifier wired, OIDC
  untested against a real IdP, SOC 2 is readiness only (no report,
  no external pen test), audit retention has no purge job.
- Monoliths are smaller, not small: `repository.ts` 9,525 and
  `server.ts` 5,059 lines remain the next split candidates (leads
  CRUD / consent / inbound SMS; AI routes / telephony / AI-calls).
  `App.tsx` shell was not decomposed.
- E2E/contract suites are mocked-provider tests: they prove wire
  contracts and gates, not live Telnyx/Stripe/Firebase/IdP behaviour.
  No browser E2E (Playwright etc.) exists in this repo.
- CI is not verified green (workflows permission pending); local
  lint + full tests + build are the evidence for this batch.
- Feature flags do not yet gate any existing surface; wiring them
  into routes is future work, deliberately not bundled into the
  hardening batch.
