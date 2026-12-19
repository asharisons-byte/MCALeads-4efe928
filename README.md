<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/ea555911-563b-4815-800c-45420e46add6

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Sprint 3 — billing, onboarding, sender wizard, team/permissions

Branch `sprint-3/billing-onboarding` adds Stripe billing with a
grandfathered legacy plan (MCA-027), usage metering + caps
(MCA-028), self-serve signup + onboarding (MCA-029), a sender/domain
setup wizard (MCA-030), and team members/roles/permissions with
seat-capped invites (MCA-053). All schema changes are in
`drizzle/0011_sprint3_billing_onboarding.sql`; env var names are in
`.env.example` (values are never committed). Migration apply order,
Stripe test-mode setup, behaviour summary and the staging
verification checklist: see [SPRINT-3-NOTES.md](SPRINT-3-NOTES.md).
Nothing is deployed by merging code alone — migration application,
env configuration and production promotion are separate approved
steps.
