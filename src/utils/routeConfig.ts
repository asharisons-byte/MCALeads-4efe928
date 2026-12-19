import type { NavigationItem } from '../components/Sidebar';

export type ParsedAppRoute =
  | { kind: 'accept_invite' }
  | { kind: 'portal' }
  | { kind: 'crm'; tab: NavigationItem; leadId?: string }
  | { kind: 'not_found'; pathname: string };

const TAB_TO_PATH: Record<NavigationItem, string> = {
  command_center: '/command-center',
  dashboard: '/dashboard',
  leads: '/leads',
  import_leads: '/import-leads',
  lead_lists: '/lead-lists',
  lead_management: '/lead-management',
  lead_intelligence: '/lead-intelligence',
  ai_analysis: '/ai-analysis',
  call_intelligence: '/call-intelligence',
  lead_scoring: '/lead-scoring',
  opportunities: '/opportunities',
  pipeline: '/pipeline',
  audits_proposals: '/audits-proposals',
  follow_ups: '/follow-ups',
  email_outreach: '/email-outreach',
  sms: '/sms',
  calls: '/calls',
  analytics: '/analytics',
  revenue: '/revenue',
  agency_settings: '/agency-settings',
  integrations: '/integrations',
  billing: '/billing',
  onboarding: '/onboarding',
  team: '/team',
  migrations: '/admin-migrations',
  security_compliance: '/security-compliance',
  ai_workforce: '/ai-workforce',
  ai_approvals: '/ai-approvals',
  client_portal: '/client-portal',
  help_support: '/help',
};

const SEGMENT_TO_TAB: Record<string, NavigationItem> = {};
for (const [tab, path] of Object.entries(TAB_TO_PATH) as Array<[NavigationItem, string]>) {
  const slug = path.slice(1).toLowerCase();
  SEGMENT_TO_TAB[slug] = tab;
  SEGMENT_TO_TAB[tab.toLowerCase()] = tab;
}

export function normalizePathname(pathname: string): string {
  const raw = String(pathname || '/').split('?')[0].split('#')[0].trim();
  if (!raw || raw === '/') return '/';
  const normalized = raw.replace(/\/+$/, '');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

export function getPathForTab(tab: NavigationItem, leadId?: string | null): string {
  if (leadId && String(leadId).trim()) {
    return `/leads/${encodeURIComponent(String(leadId).trim())}`;
  }
  return TAB_TO_PATH[tab] || '/dashboard';
}

export function parseAppLocation(pathname: string): ParsedAppRoute {
  const normalized = normalizePathname(pathname);
  const lower = normalized.toLowerCase();

  if (lower === '/accept-invite') {
    return { kind: 'accept_invite' };
  }

  // External client portal (MCA-052): separate minimal layout, no
  // agency auth/nav. Magic link arrives as /portal?token=...
  if (lower === '/portal' || lower.startsWith('/portal/')) {
    return { kind: 'portal' };
  }

  if (normalized === '/') {
    return { kind: 'crm', tab: 'dashboard' };
  }

  const segments = normalized.slice(1).split('/').filter(Boolean);
  if (segments.length === 0) {
    return { kind: 'crm', tab: 'dashboard' };
  }

  const first = segments[0].toLowerCase();
  if (first === 'leads') {
    if (segments.length === 1) {
      return { kind: 'crm', tab: 'leads' };
    }
    if (segments.length === 2) {
      let decodedId = segments[1];
      try {
        decodedId = decodeURIComponent(segments[1]);
      } catch {
        decodedId = segments[1];
      }
      if (decodedId.trim()) {
        return { kind: 'crm', tab: 'leads', leadId: decodedId.trim() };
      }
    }
    return { kind: 'not_found', pathname: normalized };
  }

  if (segments.length === 1 && SEGMENT_TO_TAB[first]) {
    return { kind: 'crm', tab: SEGMENT_TO_TAB[first] };
  }

  return { kind: 'not_found', pathname: normalized };
}
