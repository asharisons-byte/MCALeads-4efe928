# MCALeads Security & Production Remediation Walkthrough

# Security Summary

This audit resolved all CRITICAL, HIGH, and MEDIUM security, authentication, telephony, webhook, schema migration, environment, and routing defects across the MCALeads codebase without removing features or breaking production bundle limits.

## Summary of Remediations

1. **CRITICAL — Secured Telnyx WebRTC Credentials**
   - `GET /api/telephony/webrtc/token` now requires Firebase authentication and an active CRM database user (`requireActiveUser`).
   - Removed the plaintext SIP password fallback (`sip_credentials`, `TELNYX_WEBRTC_SIP_PASSWORD`, `sip_password`) from both backend (`src/services/telnyxWebRtcCredentials.ts`, `server.ts`) and browser client (`src/services/telnyxWebRTCService.ts`). Only short-lived Telnyx WebRTC JWT `login_token` credentials are returned.
   - Enforced `Cache-Control: no-store, no-cache, must-revalidate, max-age=0` on all token responses (including error paths), scoped caching per user/connection, redacted provider secrets in diagnostics, and added user attribution logs (`userId`, `uid`, `organizationId`, `connectionId`).

2. **CRITICAL — Protected Every CRM, AI, Telephony & Integration API Route**
   - Enforced `requireActiveUser`, role-based checks (`requireRoles`), lead-level ownership checks (`canUserAccessLead`), and server-derived `organizationId` scoping across all routes in `server.ts`, `src/routes/databaseRoutes.ts`, `src/routes/integrationRoutes.ts`, and `telephony-server.ts`.
   - Updated every frontend service (`src/lib/authHeaders.ts`, `src/services/*`) and modal (`src/components/SophiaAICallModal.tsx`, `src/components/AcceptInvitePage.tsx`) to attach the user's Firebase ID token via `Authorization: Bearer <token>`.
   - Blocked uninvited users (`403 NO_INVITE`) and inactive/suspended users (`403 ACCOUNT_INACTIVE`) on protected routes, prevented cross-tenant access and `organizationId` body spoofing, restricted admin/integration/webhook endpoints to leadership roles, stripped privileged fields on invite/profile updates, enforced timing-safe `X-MCA-Secret` checks on agent webhooks, and validated outbound/proxy URLs against private/metadata hosts.

3. **HIGH — Fixed Firebase Project ID Configuration & Lead Access Fail-Open**
   - Updated `getFirebaseProjectId()` in `src/middleware/auth.ts` to read `FIREBASE_PROJECT_ID || VITE_FIREBASE_PROJECT_ID || 'mcaleads'` and removed all hardcoded legacy Firebase project IDs and empty `catch {}` JWT/role fail-open paths.

4. **HIGH — Authenticated All Telnyx Webhooks (Ed25519)**
   - Added `requireTelnyxWebhookSignature` (`src/utils/telnyxWebhookAuth.ts`) to verify `telnyx-signature-ed25519` and `telnyx-timestamp` headers over `${timestamp}|${rawBodyUtf8}` with a 300-second replay window using `TELNYX_PUBLIC_KEY` / `TELNYX_WEBHOOK_PUBLIC_KEY`.
   - Routes fail closed (`503` if key unconfigured, `401` if signature missing/invalid/expired). UI webhook simulators were moved behind authenticated director routes (`/api/integrations/webhooks/simulate-sms`, `/api/integrations/webhooks/simulate-voice`).

5. **HIGH — Fixed SMS Webhook Idempotency Under Concurrency**
   - Added partial unique index `sms_messages_external_msg_id_uniq` (`WHERE external_message_id IS NOT NULL`) in Drizzle schema and migration `0004_reconcile_schema_and_indexes.sql`, combined with in-flight deduplication and atomic `ON CONFLICT DO NOTHING` inserts so concurrent webhook retries never create duplicate SMS rows or timeline activities.

6. **HIGH — Implemented Real Telnyx Voice Webhooks**
   - Implemented `handleTelnyxVoiceWebhook` (`src/services/telnyxVoiceWebhook.ts`) wired behind `requireTelnyxWebhookSignature` on `/webhooks/telnyx/voice` and `/api/webhooks/telnyx/voice`, handling `call.initiated`, `call.answered`, `call.hangup`, `call.recording.saved`, and `call.transcription.saved`, updating call records, lead contacted status, and activity logs.

7. **HIGH — Corrected Deprecated Telnyx From Number**
   - Updated `getAuthoritativeFromNumber()` in `src/config/telnyxConfig.ts` to reject deprecated numbers (`DEPRECATED_TELNYX.OLD_NUMBERS`, including `+14052853816`) and fake `555` numbers, falling back safely to `+18333130053`.

8. **MEDIUM — Repaired Drizzle Schema & Forward-Only Migrations**
   - Added `drizzle.config.ts`, `db:generate` and `db:migrate` scripts in `package.json`, `drizzle/0004_reconcile_schema_and_indexes.sql`, and updated `drizzle/meta/_journal.json` to reconcile missing columns, tables (`sms_read_states`, `sms_conversation_analyses`, `lead_dedup_backups`, `lead_dedup_dismissals`), and indexes idempotently without destructive drops. (Not executed against live Neon PostgreSQL in this environment because `DATABASE_URL` is intentionally unset locally.)

9. **MEDIUM — Repaired Environment Variables & Fallback URLs**
   - Supported `TELNYX_VOICE_API_APPLICATION_ID || TELNYX_VOICE_APPLICATION_ID`, documented all client/server environment variables in `.env.example`, removed plaintext SIP password/token entries, and replaced every `http://localhost:8000` fallback with `https://dial.marketingcharmagency.com`.

10. **MEDIUM — Fixed Nested Route Refresh & Unknown Routes**
    - Created `src/utils/routeConfig.ts` and updated `src/App.tsx` to synchronize browser pathname with CRM tabs and lead deep links (`/leads/:leadId`) via `pushState` and `popstate`, preserve `/accept-invite` and client portal flows, enforce Firebase auth gating on nested paths, and render a clean authenticated 404 screen for unknown paths while maintaining `vercel.json` SPA rewrites.

---

## PoC Verification

### 1. Automated Test Suite (`npx tsx --test tests/*.test.ts`)
- **Result**: **110 / 110 tests passed (0 failures)** across all existing and new test suites:
  - `tests/security-auth-rbac.test.ts`: Verified `401` on unauthenticated API/WebRTC calls, `403 NO_INVITE` / `403 ACCOUNT_INACTIVE`, zero SIP password leakage + `Cache-Control: no-store` on `/api/telephony/webrtc/token`, cross-organization tenant isolation, spoofed `organizationId` rejection, SDR role access boundaries, SSRF blocking on `/api/import/google-sheet`, timing-safe `X-MCA-Secret` fail-closed behavior, and `getFirebaseProjectId()` env priority.
  - `tests/telnyx-webhooks-security.test.ts`: Verified fail-closed `503` when `TELNYX_PUBLIC_KEY` is unset, `401` for missing/tampered/expired (`>300s`) Ed25519 signatures, 5-way concurrent SMS webhook idempotency (1 SMS row, 1 activity), full Telnyx voice webhook lifecycle persistence, and deprecated `+14052853816` override rejection.
  - `tests/drizzle-migrations.test.ts`: Verified `drizzle.config.ts`, `package.json` migration scripts, sequential `drizzle/meta/_journal.json`, non-destructive idempotent `0004_reconcile_schema_and_indexes.sql`, `.env.example` completeness, and zero `localhost:8000` fallbacks.
  - `tests/route-navigation.test.ts`: Verified URL normalization, round-trip mapping across all 24 CRM tabs, `/leads/:leadId` encoding/decoding, `/accept-invite`, `not_found` routing, and `vercel.json` SPA rewrite rules.

### 2. TypeScript & Production Bundle Verification
- `npx tsc --noEmit`: Passed with **0 errors**.
- `npm run build`: Passed cleanly with **0 Vite chunk size warnings**. All client JS chunks remain `< 500 kB` (largest chunks: `CommandCenter` `462.94 kB`, `index` `454.62 kB`, `vendor-react` `446.83 kB`, `vendor-excel` `429.53 kB`, `vendor-charts` `417.33 kB`), and `dist/server.mjs` (`897.0 kB`) compiled cleanly.

### 3. Live Dev Server HTTP Checks (`http://127.0.0.1:3000`)
- `GET /api/health` -> `HTTP 200` (`{"status":"ok"}`)
- `GET /api/leads` (unauthenticated) -> `HTTP 401`
- `GET /api/telephony/webrtc/token` (unauthenticated) -> `HTTP 401`
- `POST /api/sms/webhook` (unsigned / key unset) -> `HTTP 503`
- `POST /webhooks/telnyx/voice` (unsigned / key unset) -> `HTTP 503`
- `GET /leads` (nested browser refresh) -> `HTTP 200` (SPA `index.html`)

### 4. Production Dependency Audit (`npm audit --omit=dev`)
- Direct production code has zero leaked secrets or insecure fallbacks.
- `npm audit --omit=dev` reports **22 transitive advisories** (9 moderate, 12 high, 1 critical) primarily inside `firebase` (`@firebase/firestore` -> `@grpc/grpc-js`) and `exceljs` (`archiver`/`glob`), whose automated fixes require breaking major-version upgrades (`firebase@13.5.1`, `exceljs@3.4.0`). Plan dependency upgrades separately in a tested release window.

### 5. Environment Credentials Note
- Live Neon PostgreSQL (`DATABASE_URL`), live Telnyx WebRTC/SMS (`TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`), and Firebase Hosting credentials are not present in this sandbox, so database migration `0004` and real provider callbacks must be applied and smoke-tested in your target environment with production env vars configured.
