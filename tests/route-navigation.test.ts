import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getPathForTab,
  normalizePathname,
  parseAppLocation,
} from '../src/utils/routeConfig.js';
import type { NavigationItem } from '../src/components/Sidebar.js';

const ALL_TABS: NavigationItem[] = [
  'command_center',
  'dashboard',
  'leads',
  'import_leads',
  'lead_lists',
  'lead_management',
  'lead_intelligence',
  'ai_analysis',
  'call_intelligence',
  'lead_scoring',
  'opportunities',
  'pipeline',
  'audits_proposals',
  'follow_ups',
  'email_outreach',
  'sms',
  'calls',
  'analytics',
  'revenue',
  'agency_settings',
  'integrations',
  'billing',
  'onboarding',
  'team',
  'migrations',
  'ai_workforce',
  'ai_approvals',
  'client_portal',
];

test('Nested route parsing, round-tripping, accept-invite, lead deep links, and 404 handling', () => {
  assert.equal(normalizePathname('/'), '/');
  assert.equal(normalizePathname('/leads/?foo=bar#sec'), '/leads');
  assert.equal(normalizePathname('/sms///'), '/sms');

  // Round-trip every sidebar tab
  for (const tab of ALL_TABS) {
    const pathUrl = getPathForTab(tab);
    const parsed = parseAppLocation(pathUrl);
    assert.equal(parsed.kind, 'crm', `Expected crm route for tab ${tab}`);
    if (parsed.kind === 'crm') {
      assert.equal(parsed.tab, tab, `Round-trip failed for ${tab} (${pathUrl})`);
    }
  }

  // Root maps to dashboard
  assert.deepEqual(parseAppLocation('/'), { kind: 'crm', tab: 'dashboard' });

  // /accept-invite maps to invitation acceptance flow
  assert.deepEqual(parseAppLocation('/accept-invite'), { kind: 'accept_invite' });

  // Lead deep links encode and decode lead IDs cleanly
  const leadUrl = getPathForTab('leads', 'MCA-5578 173');
  assert.equal(leadUrl, '/leads/MCA-5578%20173');
  assert.deepEqual(parseAppLocation(leadUrl), {
    kind: 'crm',
    tab: 'leads',
    leadId: 'MCA-5578 173',
  });

  // Unknown or overly deep routes map to not_found (handled cleanly instead of infinite hang/blank)
  assert.deepEqual(parseAppLocation('/nonexistent/route'), {
    kind: 'not_found',
    pathname: '/nonexistent/route',
  });
  assert.deepEqual(parseAppLocation('/leads/a/b'), {
    kind: 'not_found',
    pathname: '/leads/a/b',
  });

  // Verify vercel.json preserves SPA fallback rewrite for nested browser refresh
  const vercelJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8')
  );
  assert.ok(
    Array.isArray(vercelJson.rewrites) &&
      vercelJson.rewrites.some(
        (r: any) => r.source === '/(.*)' && r.destination === '/index.html'
      ),
    'vercel.json must rewrite nested browser paths to /index.html'
  );
});
