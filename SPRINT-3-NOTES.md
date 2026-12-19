# Sprint 3 notes — billing, usage, signup, sender wizard, team/permissions

Branch: `sprint-3/billing-onboarding`. Batches: MCA-027 Stripe billing
core, MCA-028 usage metering + caps, MCA-029 self-serve signup + org
provisioning, MCA-030 sender/domain setup wizard, MCA-053 team
members/roles/permissions. **Nothing here is deployed.** Production
merge, migration application, env changes and Stripe configuration are
separate, explicitly approved steps.

No secrets in this file. Env var *names* only; values live in the
hosting provider's env store / secure vault.

## Migration 0011 — apply order

One file: `drizzle/0011_sprint3_billing_onboarding.sql` (all five
batches appended sections to it; it is idempotent — `IF NOT EXISTS`
throughout — so re-running the whole file is safe).

Apply it **once, whole, before** enabling any Sprint 3 feature in an
environment, in this order relative to configuration:

1. Back up / snapshot the target database (staging first).
2. Apply migrations in numeric order up to and including 0011
   (0007–0010 must already be applied; 0011 references
   `sender_identities` from 0010 and relies on the `users`
   tenant-isolation FORCE RLS policy from 0008).
3. Only then set the Stripe webhook secret / price ids (step below),
   so webhook deliveries land in `billing_events` instead of
   retrying against missing tables.
4. Deploy the branch build to staging and run the verification
   checklist below.

What 0011 adds: `organizations` plan columns; `subscriptions`,
`billing_events`, `usage_records`, `usage_alerts`, `onboarding_state`,
`domain_identities` (all `organization_id NOT NULL` + FORCE RLS
`tenant_isolation`); attestation columns on `sender_identities`;
`users.deactivated_at` + `(organization_id, status)` index.

Pre-migration behaviour (so a late apply cannot lock anyone out):
existing orgs stay on the grandfathered `legacy` plan (unlimited
seats/caps, no subscription row); billing writes, signup, sender/
domain mutations and capped-plan usage checks fail closed with 503/
402 codes; team management falls back to status-only reads/writes if
`users.deactivated_at` is absent.

## Stripe test setup (test mode only)

1. In the Stripe dashboard (test mode), create one Product + recurring
   Price per purchasable plan in the catalogue (default test plans:
   `trial`, `starter`, `pro`, `agency` — see
   `src/server/planCatalogue.ts`; override with `BILLING_PLANS_JSON`).
2. Set env vars (names in `.env.example`): `STRIPE_SECRET_KEY`
   (test key — a live key is refused unless
   `BILLING_ALLOW_LIVE_STRIPE=true` is set deliberately),
   `STRIPE_PRICE_TRIAL` / `STRIPE_PRICE_STARTER` / `STRIPE_PRICE_PRO`
   / `STRIPE_PRICE_AGENCY`, and return URLs via `APP_BASE_URL` or
   `BILLING_SUCCESS_URL` / `BILLING_CANCEL_URL` /
   `BILLING_PORTAL_RETURN_URL`.
3. Register the webhook endpoint `POST /api/billing/webhook` in
   Stripe (test mode) for checkout/subscription/invoice events, then
   set `STRIPE_WEBHOOK_SECRET` from that endpoint. Signature
   verification uses the raw body; events are idempotent by Stripe
   event id (`billing_events` ledger).
4. The `trial` plan can run card-free locally (no Stripe price):
   checkout for `trial` without a configured price starts a local
   trial subscription. One trial per org, ever.
5. No card data touches the app; checkout and the customer portal are
   Stripe-hosted pages.

## Behaviour summary

- **Plans/gates:** no subscription row = grandfathered `legacy`
  (full access). `past_due` keeps paid features for
  `BILLING_DUNNING_GRACE_DAYS` (default 7); expired trial / canceled /
  unpaid lose paid features but never login, own data, or billing
  routes. Denials are 402 + audited.
- **Usage caps:** UTC calendar month; caps block pre-action (no
  overage mode); 80%/100% alert rows + audit + API flags, no email.
- **Signup:** verified email, no existing membership; atomic org +
  Agency Director + local trial + onboarding state. Invited users
  claim invites instead. Sample mode is a flag/labelling only — no
  sample rows are seeded.
- **Senders/domains:** verification is admin-attested with proof
  reference + evidence (no provider verification call is made);
  domain `verified` comes from a live DNS TXT check or attestation,
  labelled as such. Consent import records rows as provided; it does
  not manufacture consent.
- **Team/permissions (MCA-053):** matrix in
  `src/utils/permissions.ts`, enforced server-side via
  `requirePermission` on team, billing, sender, audit, export, delete,
  settings and integration routes. Legacy `Admin` = Agency Director
  (all permissions); Sales Manager keeps the previous org-admin set
  except agency settings, and cannot invite/promote/demote/remove a
  director. Seats = active members + unexpired pending invites;
  over-cap invites/reactivations are 402 `PLAN_SEAT_LIMIT` + audited;
  legacy orgs unlimited. Last active director cannot be removed,
  demoted or suspended. Removing a member soft-deactivates
  (`status='suspended'` + `deactivated_at`); revoking deletes the
  never-claimed invite row. Invite links are 72h, token hashed at
  rest, claimed with a verified matching email. No invite email is
  sent automatically — the link is shared manually.

## Staging verification checklist

Run on staging (test Stripe keys, staging DB/Firebase) before any
production step:

- [ ] Migrations 0007–0011 applied; `\d users` shows
      `deactivated_at`; new tables show FORCE RLS enabled.
- [ ] Existing legacy org: login works, leads load, plan reads
      `legacy`/grandfathered, team page shows unlimited seats.
- [ ] `GET /api/billing/plans` + `/api/billing/subscription` as
      director and as SDR (SDR can read, cannot checkout — 403
      `PERMISSION_DENIED`).
- [ ] Local trial checkout for a fresh signup org; second trial
      attempt refused; trial expiry denies a paid feature with 402.
- [ ] Stripe test checkout with a test card; webhook delivered,
      `billing_events` row `processed`, subscription `active`;
      redelivered event is a duplicate no-op; portal opens.
- [ ] Usage: send metered actions on a capped plan; `/api/usage`
      counts move; at cap the next action is blocked pre-action.
- [ ] Signup with a brand-new verified email provisions org +
      director + trial + checklist; repeat signup is idempotent;
      invited email is routed to invite claim, not a second org.
- [ ] Sender wizard: register number (starts unverified), attest
      with proof; domain add + DNS verify + attest paths labelled
      correctly; SDR cannot mutate (403).
- [ ] Team: invite (seat count +1), claim with verified email,
      resend (old link dead), revoke (email reusable), role change,
      suspend/reactivate, remove (access gone, row kept), last
      director removal refused (409 `LAST_ADMIN`), manager cannot
      touch a director, over-seat invite on trial plan 402 +
      audit row, cross-org ids 404.
- [ ] Audit log (`GET /api/audit-logs`, director/manager/analyst)
      shows billing, team, permission-denied and plan-gate rows.
- [ ] Full test suite + lint + build green on the exact commit
      being promoted (`npm test`, `npm run lint`, `npm run build`).

## Known residuals

- Invite/usage-alert emails are not sent (no email send handler);
  links and alerts are in-app only.
- Permission matrix is code, not per-org configurable; the legacy
  `roles`/`permissions` tables are unused by it.
- `sms.send` / `ai.call` permissions are defined and shown in the
  matrix but the send/call routes still gate on active membership +
  compliance/consent/plan checks, not on those two permissions.
- Duplicate-report/backups/dismiss and command-center routes keep
  their previous role lists (no single permission matches them).
