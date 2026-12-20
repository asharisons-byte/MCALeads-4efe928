/**
 * Help centre content (Sprint 6 batch C, MCA-054).
 *
 * Static, versioned articles in code (no table): content describes
 * only features that are actually built, and says plainly where a
 * provider must be configured by the operator before anything works
 * (Telnyx, Gemini, Stripe, Google Calendar, Sophia home PC). Nothing
 * here claims an unconfigured integration is live.
 */

export interface HelpArticle {
  id: string;
  title: string;
  category: string;
  summary: string;
  body: string[];
  keywords: string[];
}

export const HELP_ARTICLES: HelpArticle[] = [
  {
    id: 'getting-started',
    title: 'Getting started: workspace, team and first leads',
    category: 'Getting started',
    summary: 'Sign in, invite your team, import leads and check what is configured.',
    body: [
      'Sign in with Google. New workspaces are created through onboarding; existing team members must be invited by an Agency Director or Sales Manager (Team page) — there is no self-signup into an existing organisation.',
      'Roles decide what you can do: Agency Director (everything), Sales Manager (team, billing, senders, campaigns), sales roles (day-to-day lead work, SMS and calls), Client Success and Operations Analyst. The Team page shows the full permission matrix; the server re-checks every gated action.',
      'Import leads from CSV or add them manually. Leads are always scoped to your organisation; nobody in another organisation can see them.',
      'Before sending anything, check the Status tab in Help & Support: it shows which providers (database, Firebase, Telnyx, Gemini, Sophia backend, Stripe) are actually configured in this environment. Unconfigured means that feature will refuse honestly rather than pretend.',
    ],
    keywords: ['onboarding', 'invite', 'team', 'roles', 'setup', 'workspace'],
  },
  {
    id: 'leads-import',
    title: 'Leads: import, dedupe, segments and pipelines',
    category: 'Leads',
    summary: 'CSV import with duplicate handling, custom fields, tags, segments and stages.',
    body: [
      'Import CSV files from Import Leads. Duplicate detection matches on phone/email within your organisation and reports duplicates instead of silently creating second copies; review the import report before confirming.',
      'Lead Management (director/manager) holds custom fields, tags, segments, pipeline stages and assignment rules. Segments evaluate against real lead data and can be used as campaign audiences.',
      'Exports are permission-gated and audited. If your organisation enabled PII redaction for exports (AI Ops), exported phone/email/name fields are masked and the export is recorded as redacted.',
      'Deleting leads requires the leads.delete permission. Cross-organisation lead ids always answer "not found" — there is no way to address another tenant\'s data.',
    ],
    keywords: ['csv', 'import', 'duplicate', 'segment', 'pipeline', 'export', 'tags'],
  },
  {
    id: 'sms-consent-compliance',
    title: 'SMS consent and compliance gates',
    category: 'SMS & compliance',
    summary: 'Why sends are blocked without consent, quiet hours, opt-outs and sender checks.',
    body: [
      'Every outbound SMS/AI call is checked server-side before anything is sent: a recorded consent for that contact and channel, opt-out lists, quiet hours in the lead\'s local timezone (21:00-08:00 by default), daily/weekly/lifetime frequency caps, and an approved sender identity.',
      'A blocked send is recorded with the exact reason (for example no consent record, opted out, quiet hours). Blocked is not queued-and-hoped: nothing is sent until the gate passes.',
      'Limit blocks (daily/weekly cap, quiet hours, consent) show when the next send is allowed and do not mark the lead Fail SMS; only provider/delivery failures do. Only successfully sent messages count toward caps. To test your own numbers, set SMS_OPERATOR_TEST_NUMBERS (comma-separated) in the server environment: manual single sends to those numbers bypass caps, quiet hours and the consent registry (never opt-outs or sender checks), and every bypass is audit-logged.',
      'Consent must come from a real source (for example your website form with source and date recorded per contact). A spreadsheet asserting consent, or a verbal assurance, is not a consent record the gate can verify.',
      'Inbound replies land in the unified inbox; STOP-style opt-outs are honoured for future sends. Sending itself requires Telnyx to be configured by the operator — see Status.',
    ],
    keywords: ['consent', 'opt-out', 'quiet hours', 'compliance', 'blocked', 'telnyx', 'sms'],
  },
  {
    id: 'campaigns',
    title: 'Campaigns: drafts, launch gates and results',
    category: 'Campaigns',
    summary: 'Build SMS/email campaigns; launch re-checks every recipient.',
    body: [
      'Campaigns are created as drafts (creating one sends nothing). Audiences come from a segment or an explicit lead list; templates support placeholders that are validated before launch.',
      'Launch evaluates every recipient through the same consent/compliance/sender/plan gates as a manual send. Blocked recipients are recorded with reasons and counts; eligible recipients are queued on the durable job queue.',
      'Pause, resume and cancel act on queued work. Campaign progress and per-recipient outcomes (sent, blocked, failed, unknown) are shown from real queue/recipient records — an "unknown" outcome is parked for an operator decision, never blindly retried.',
      'Email campaigns additionally require the gated email provider to be configured; unconfigured email is labelled as such and sends nothing.',
    ],
    keywords: ['campaign', 'launch', 'draft', 'audience', 'queue', 'email campaign'],
  },
  {
    id: 'sophia-home-pc-inbound',
    title: 'Sophia inbound calling: home-PC agent, SIP trunk and heartbeat',
    category: 'Calling & Sophia',
    summary: 'How inbound calls reach Sophia on your home PC, and what you must configure.',
    body: [
      'Sophia (the AI voice agent) runs on your own home PC, not in this app. Inbound call media is delivered by a Telnyx SIP trunk directly to that PC; this app identifies and logs the call, checks the agent heartbeat, and syncs the outcome, transcript and recording metadata to the lead timeline.',
      'Setup you own: (1) configure the Telnyx SIP trunk destination to your home PC, (2) register the home-PC agent in Calling settings so it receives its agent token, (3) keep the agent running so its heartbeat stays fresh. The agent makes outbound connections to this app (registration, heartbeat, post-call sync) — no inbound ports into this app are needed for the agent itself.',
      'If the PC is offline, this app cannot reroute a SIP leg already delivered to it. Offline voicemail/fallback needs Telnyx no-answer/failover-to-Voice-API routing configured and verified in your Telnyx portal.',
      'Until the agent is registered and heartbeating, AI calling is blocked fail-closed and labelled unconfigured. Simulated/demo call results are never presented as real calls.',
    ],
    keywords: ['sophia', 'inbound', 'sip', 'trunk', 'home pc', 'agent', 'heartbeat', 'registration', 'voicemail'],
  },
  {
    id: 'call-recordings',
    title: 'Call recordings: Telnyx metadata-only storage',
    category: 'Calling & Sophia',
    summary: 'Recordings stay at Telnyx; MCA stores references and plays back on demand.',
    body: [
      'Call recordings are stored by Telnyx, not copied into this app\'s database. MCA keeps only metadata and the Telnyx recording reference on the call/lead timeline.',
      'Playback and transcription fetch the recording from Telnyx on demand through the API and require the recordings.access permission plus lead access. If Telnyx is unconfigured or the recording is gone at Telnyx, playback fails honestly with that reason.',
      'Because recordings live at the provider, your Telnyx retention settings govern how long they exist. Deleting a lead here does not delete the Telnyx recording.',
    ],
    keywords: ['recording', 'playback', 'transcription', 'telnyx', 'metadata'],
  },
  {
    id: 'billing-usage',
    title: 'Billing, plans and usage metering',
    category: 'Billing',
    summary: 'Plans, grandfathered legacy access, usage caps and AI cost reporting.',
    body: [
      'Billing runs through Stripe. Until Stripe is configured by the operator, billing is fail-closed for new checkouts and pre-billing (legacy) organisations keep full access — nobody is locked out of their own workspace by missing billing config.',
      'Usage is metered from real events (SMS segments, AI call minutes, AI tokens, emails). Plan caps are checked server-side before spend; the AI cost ledger prices usage only when the operator has set cost rates — otherwise cost is shown as unknown, never estimated.',
      'AI budgets (AI Ops) can alert at a threshold or block AI spend at the limit. Blocking never blocks the core CRM. No budget alert emails are sent; alerts are recorded in-app and audited.',
    ],
    keywords: ['billing', 'stripe', 'plan', 'usage', 'budget', 'cost', 'legacy'],
  },
  {
    id: 'team-rbac',
    title: 'Team, roles and permissions (RBAC)',
    category: 'Team & access',
    summary: 'Who can do what, seat-capped invites and last-admin protection.',
    body: [
      'Permissions are defined once and enforced server-side on every gated route; hiding a button in the UI is never the only control. Denied attempts are audited.',
      'Agency Director holds every permission. Sales Managers manage team/billing/senders/campaigns but cannot grant, demote or remove an Agency Director, and cannot run database migrations (director only).',
      'Invites are seat-capped by plan. Removing a member deactivates their access; the last admin cannot be removed, so an organisation cannot lock itself out.',
      'Client portal viewers are NOT team members: they are external, grant-scoped viewers with their own invite/session flow (Client Portal page) and no access to the agency workspace.',
    ],
    keywords: ['rbac', 'permissions', 'roles', 'invite', 'seats', 'admin'],
  },
  {
    id: 'api-keys-oauth-webhooks',
    title: 'Public API, API keys, OAuth and webhooks',
    category: 'API & integrations',
    summary: 'Versioned REST API with scoped keys, OAuth client-credentials and signed webhooks.',
    body: [
      'Integrations → API & Connectors manages API keys (shown once, stored hashed, scoped, expirable, revocable, rate-limited) and OAuth clients for the versioned /api/v1 REST API (leads, segments, campaigns, conversations). Cross-organisation ids answer 404; campaign launch and conversation replies through the API go through the same consent/compliance/sender gates as the UI.',
      'OAuth token issuance requires the operator signing secret to be configured; without it, token issuance is refused (503) while API keys keep working. Revoking a client or narrowing its scopes takes effect on the next request, including for already-issued tokens.',
      'Webhooks POST signed events (HMAC-SHA256 over timestamp + body) to your public https URL with delivery logs and retries. A delivery whose outcome is unknown (timeout) is parked for manual redelivery, never blindly retried. The OpenAPI document is at /api/v1/openapi.json.',
    ],
    keywords: ['api', 'api key', 'oauth', 'webhook', 'openapi', 'scopes', 'rest'],
  },
  {
    id: 'connectors',
    title: 'Connectors: Google Calendar and generic CRM sync',
    category: 'API & integrations',
    summary: 'Calendar sync for booked meetings, generic webhook/CSV CRM sync, honest statuses.',
    body: [
      'Google Calendar: the operator configures the Google OAuth client in env; your organisation stores its refresh token encrypted (never plaintext). Booked meetings create a calendar event row and queue a sync; unconfigured means the event is labelled not_configured with a sync log entry — never a faked success.',
      'Generic CRM: signed outbound webhook per lead, CSV export/import with field mapping and last-write-wins conflict logging, and an HMAC-verified inbound webhook. Conflicts are recorded with the overwritten fields.',
      'HubSpot, Salesforce, GoHighLevel and Zapier are documented extension points, labelled not-configured: no provider adapter is built for them. Zapier-style tools can use webhook subscriptions + API keys today.',
    ],
    keywords: ['connector', 'google calendar', 'crm', 'hubspot', 'salesforce', 'zapier', 'csv sync'],
  },
  {
    id: 'database-migrations',
    title: 'Database migrations runner (APPLY confirm)',
    category: 'Administration',
    summary: 'Director-only, in-app, idempotent migrations with warnings — no SQL paste.',
    body: [
      'Settings → Database Migrations (Agency Director only) applies pending schema migrations server-side. Type the exact confirm (APPLY <number>) to run one; each run is idempotent and audited, and reports applied statement counts and warnings.',
      'Use this runner instead of pasting SQL into a database console: pasted migrations can truncate silently. Before applying, confirm you are targeting the right database (the runner shows lead counts — staging vs production) and read every warning it returns.',
      'Features that need a pending migration degrade honestly until it is applied: reads show storeAvailable=false and mutations fail closed with a coded 503. Nothing is fabricated in the meantime.',
    ],
    keywords: ['migration', 'apply', 'database', 'schema', '0014', 'runner'],
  },
  {
    id: 'client-portal',
    title: 'Client portal: invites, grants and revocation',
    category: 'Client portal',
    summary: 'Share exactly what you choose with an external client viewer.',
    body: [
      'Directors and Sales Managers invite a portal client by email from the Client Portal page and choose explicit grants: dashboard summary, specific campaigns, lead views, report snapshots or documents. The magic-link token is shown once (only its hash is stored), expires, and can be revoked; no invite email is sent by the app — share the link yourself.',
      'The client opens the link, gets a signed, expiring session, and sees only their grants for your organisation — read-only views, approval items you shared with them, and a feedback box. Every portal access is audit-logged.',
      'Revoking a grant, a session or the whole client takes effect immediately on the next request. One client can never address another client\'s or another organisation\'s data; ungranted resources answer 404.',
      'White-label name/logo for the portal is set on the Client Portal page. If the portal signing secret is not configured by the operator, the portal is unavailable and says so.',
    ],
    keywords: ['portal', 'client', 'invite', 'magic link', 'grants', 'white label', 'approval'],
  },
  {
    id: 'troubleshooting',
    title: 'Troubleshooting: blocked sends, unconfigured providers, store unavailable',
    category: 'Troubleshooting',
    summary: 'Read the reason codes: gates, 503 store-unavailable and provider config.',
    body: [
      '"Blocked" with a reason code means a gate did its job: check consent record, opt-out, quiet hours, frequency caps and sender approval for that contact, in that order.',
      'A 503 with a *_STORE_UNAVAILABLE code means the database migration for that feature has not been applied yet (director: Database Migrations runner). Reads degrade with storeAvailable=false; mutations refuse rather than lose data.',
      '"Not configured" labels name the missing provider config (Telnyx, Gemini, Stripe, Google Calendar, Sophia agent, signing secrets). The Status tab shows the live configuration booleans; secrets themselves are never displayed.',
      'If a webhook/calendar delivery shows "unknown", the provider may or may not have received it: check the receiver first, then use manual redelivery — the system will not guess.',
      'Still stuck? Open a support ticket from Help & Support with the exact error code and what you were doing. Tickets are in-app only; no email is sent.',
    ],
    keywords: ['troubleshooting', 'blocked', '503', 'not configured', 'error', 'unknown', 'support'],
  },
];

export interface ChangelogEntry {
  sprint: string;
  title: string;
  items: string[];
}

/** Accurate, static changelog from the sprint notes (Sprints 1-7). */
export const CHANGELOG: ChangelogEntry[] = [
  {
    sprint: 'Sprint 1',
    title: 'Tenant isolation & security foundations',
    items: [
      'Organisation scoping on tenant data with row-level security backstop; cross-organisation ids answer 404.',
      'Security headers, rate limiting, fail-closed authentication (no hardcoded Firebase project fallback).',
      'Consent/compliance gates for outbound SMS and AI calls: consent records, opt-outs, quiet hours, frequency caps, sender registry.',
    ],
  },
  {
    sprint: 'Sprint 2',
    title: 'Durable queues, senders & audit',
    items: [
      'Durable outbound job queue with backoff, dead-letter and UNKNOWN-outcome parking (never blind retry).',
      'Sender identities/number pools, audit log for sensitive actions including denied attempts.',
      'Health endpoint with honest degraded status and provider configuration booleans.',
    ],
  },
  {
    sprint: 'Sprint 3',
    title: 'Billing, onboarding & RBAC',
    items: [
      'Stripe billing with grandfathered legacy plan (fail-closed until configured), usage metering and plan gates.',
      'Onboarding/signup flow, seat-capped team invites, permission matrix enforced server-side.',
    ],
  },
  {
    sprint: 'Sprint 4',
    title: 'Lead management & campaigns',
    items: [
      'Custom fields, tags, segments, pipelines, assignment rules; campaign drafts with per-recipient launch gates.',
      'Call recording playback/transcription fetched from Telnyx on demand (metadata-only storage).',
      'Gated email sending with consent/suppression handling.',
    ],
  },
  {
    sprint: 'Sprint 5',
    title: 'Calling, Sophia AI & automation',
    items: [
      'Inbound calling design: Sophia on the operator home PC via Telnyx SIP trunk, agent registration/heartbeat, voicemail and power dialer.',
      'AI SMS governance, sequences + unified inbox, workflow automation with approval gates.',
      'In-app Database Migrations runner (APPLY confirm, idempotent, audited) replacing SQL paste.',
    ],
  },
  {
    sprint: 'Sprint 6',
    title: 'AI cost, public API, connectors, portal & help',
    items: [
      'AI cost ledger from real metering, budgets with block/alert enforcement, model routing, PII redaction policies.',
      'Attribution funnel and cost-per-meeting from real events; report snapshots (not sent by email).',
      'Versioned public API with scoped API keys, OAuth client-credentials and signed webhooks; Google Calendar + generic CRM connectors.',
      'Server-side client portal (grant-scoped external viewers, magic-link invites, audit) replacing the legacy browser-only portal; help centre, live status and in-app support tickets.',
    ],
  },
  {
    sprint: 'Sprint 7',
    title: 'Accessibility, mobile, SSO/MFA, compliance readiness & hardening',
    items: [
      'Design tokens with WCAG-checked contrast, visible focus, keyboard/ARIA semantics, mobile inbox/dialer with honest queued/sending states, and an installable PWA manifest (no offline mode is claimed).',
      'SSO (OIDC verified; SAML assertions fail closed until an XMLDSig verifier is wired) and TOTP MFA with recovery codes, director-set policy with grace period, and grandfathered legacy exemption so nobody is locked out by default.',
      'SOC 2 readiness inventory (not certification), redacted audit-log export, access reviews, vulnerability-report import, DPA/subprocessor register and an internal security test suite (not an external pen test).',
      'Monoliths split by domain with behaviour preserved, plus E2E/contract test suites (mocked providers) and an env-based feature-flag seam with honest defaults.',
    ],
  },
];

export function searchHelpArticles(query?: string, category?: string): HelpArticle[] {
  const q = String(query || '').trim().toLowerCase();
  const cat = String(category || '').trim().toLowerCase();
  return HELP_ARTICLES.filter((a) => {
    if (cat && a.category.toLowerCase() !== cat) return false;
    if (!q) return true;
    const haystack = [a.title, a.category, a.summary, ...a.body, ...a.keywords]
      .join('\n')
      .toLowerCase();
    return q.split(/\s+/).every((term) => haystack.includes(term));
  });
}

export function helpCategories(): string[] {
  return [...new Set(HELP_ARTICLES.map((a) => a.category))];
}
