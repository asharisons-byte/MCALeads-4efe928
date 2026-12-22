export type DuplicateClassification = 'confirmed' | 'possible' | 'none';

export interface NormalizedPhoneResult {
  raw: string;
  digits: string;
  canonical10: string | null;
  e164: string | null;
  key: string | null;
  valid: boolean;
}

export interface NormalizedWebsiteResult {
  raw: string;
  host: string | null;
  path: string;
  identityKey: string | null;
  valid: boolean;
}

export interface NormalizedMapsResult {
  rawUrl: string;
  placeId: string | null;
  profileKey: string | null;
  placeSlug: string | null;
  isSyntheticFallback: boolean;
  valid: boolean;
}

export interface NormalizedYelpResult {
  rawUrl: string;
  slugKey: string | null;
  valid: boolean;
}

export interface NormalizedLocationResult {
  street: string;
  city: string;
  state: string;
  postal5: string;
  hasStreetAddress: boolean;
  cityStateKey: string | null;
  cityKey: string | null;
}

export interface LeadDedupSnapshot {
  id?: number | string;
  serialNo: string;
  leadId: string;
  businessName: string;
  contactName: string;
  phone: string;
  phoneE164: string;
  email: string;
  website: string;
  yelpUrl: string;
  googleMapsUrl: string;
  googlePlaceId: string;
  address: string;
  city: string;
  state: string;
  postalCode: string;
  ccbLicenseNumber: string;
  niche: string;
  industry: string;
  serviceCategory: string;
  leadStatus: string;
  leadScore: number;
  isHotTarget: boolean;
  doNotContact: boolean;
  estimatedRetainer: number;
  opportunityAngle: string;
  recommendedService: string;
  firstConnectionAttempt: any;
  createdAt: any;
  notesCount: number;
  communicationsCount: number;
  rawRecord: any;
}

export interface DuplicateMatchEvaluation {
  classification: DuplicateClassification;
  confidence: number;
  reason: string;
  matchedFields: string[];
  conflictKind?: 'maps_mismatch' | 'shared_identifier' | 'same_name_city' | 'shared_email';
}

export interface DuplicateCandidateMatch {
  existingLead: LeadDedupSnapshot;
  serialNo: string;
  leadId: string;
  businessName: string;
  leadStatus: string;
  classification: 'confirmed' | 'possible';
  confidence: number;
  reason: string;
  matchedFields: string[];
}

export interface DuplicateCheckSummary {
  isDuplicate: boolean;
  hasConfirmedDuplicate: boolean;
  hasPossibleDuplicate: boolean;
  classification: DuplicateClassification;
  status: 'confirmed' | 'possible' | 'clear';
  existingLead: (LeadDedupSnapshot & { serialNo: string }) | null;
  confirmedMatch: DuplicateCandidateMatch | null;
  possibleMatches: DuplicateCandidateMatch[];
  matches: DuplicateCandidateMatch[];
}

export interface DuplicateGroupReportItem {
  groupKey: string;
  primaryLead: LeadDedupSnapshot;
  duplicateLeads: Array<LeadDedupSnapshot & { matchReason: string; matchedFields: string[] }>;
  matchReasons: string[];
  matchedFields: string[];
  mergedFieldsPreview: Record<string, any>;
}

export interface PossibleDuplicatePairItem {
  pairKey: string;
  leadA: LeadDedupSnapshot;
  leadB: LeadDedupSnapshot;
  reason: string;
  matchedFields: string[];
  confidence: number;
  conflictKind?: 'maps_mismatch' | 'shared_identifier' | 'same_name_city' | 'shared_email';
  suggestedMapsUnlinkSide?: 'leadA' | 'leadB' | null;
}

export interface DuplicateAuditReport {
  generatedAt: string;
  totalLeadsScanned: number;
  confirmedDuplicateGroupCount: number;
  confirmedDuplicateGroups: DuplicateGroupReportItem[];
  totalDuplicateRecordsToRemove: number;
  uniqueLeadsRetained: number;
  possibleDuplicatesCount: number;
  possibleDuplicatesForReview: PossibleDuplicatePairItem[];
}

const PLACEHOLDER_VALUES = new Set([
  '',
  '-',
  '--',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'unknown',
  'not provided',
  'no website',
  'no email',
  'no phone',
  'no address',
  'tbd',
]);

const GENERIC_CATEGORY_FALLBACKS = new Set([
  '',
  'local business',
  'general contractor',
  'contractor',
  'construction',
  'uncategorized',
  'other',
  'business',
  'general',
  'unknown',
  'none',
  'n/a',
  'na',
]);

const LEGAL_ENTITY_SUFFIXES = new Set([
  'llc',
  'l.l.c',
  'inc',
  'incorporated',
  'corp',
  'corporation',
  'co',
  'company',
  'ltd',
  'limited',
  'lp',
  'llp',
  'pllc',
  'pc',
  'pa',
  'dba',
]);

const MULTI_TENANT_DIRECTORY_HOSTS = new Set([
  'facebook.com',
  'm.facebook.com',
  'fb.com',
  'instagram.com',
  'linkedin.com',
  'yelp.com',
  'm.yelp.com',
  'sites.google.com',
  'wixsite.com',
  'wordpress.com',
  'blogspot.com',
  'squarespace.com',
  'linktr.ee',
  'angi.com',
  'homeadvisor.com',
  'thumbtack.com',
  'houzz.com',
  'bbb.org',
  'nextdoor.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'x.com',
  'twitter.com',
  'buildzoom.com',
  'porch.com',
  'yellowpages.com',
  'mapquest.com',
  'chamberofcommerce.com',
]);

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'dclid',
  'yclid',
  'mc_cid',
  'mc_eid',
  '_ga',
  '_gl',
  'igshid',
  'si',
  'ref',
  'ref_src',
  'source',
  'campaign',
  'trk',
  'trk_info',
]);

const STREET_TOKEN_MAP: Record<string, string> = {
  street: 'st',
  str: 'st',
  avenue: 'ave',
  av: 'ave',
  boulevard: 'blvd',
  boul: 'blvd',
  road: 'rd',
  drive: 'dr',
  drv: 'dr',
  lane: 'ln',
  court: 'ct',
  circle: 'cir',
  place: 'pl',
  parkway: 'pkwy',
  pky: 'pkwy',
  highway: 'hwy',
  terrace: 'ter',
  trail: 'trl',
  way: 'way',
  square: 'sq',
  loop: 'loop',
  north: 'n',
  south: 's',
  east: 'e',
  west: 'w',
  northeast: 'ne',
  northwest: 'nw',
  southeast: 'se',
  southwest: 'sw',
  suite: 'ste',
  apartment: 'apt',
  building: 'bldg',
  floor: 'fl',
  unit: 'unit',
};

const US_STATE_ABBR: Record<string, string> = {
  alabama: 'al',
  alaska: 'ak',
  arizona: 'az',
  arkansas: 'ar',
  california: 'ca',
  colorado: 'co',
  connecticut: 'ct',
  delaware: 'de',
  'district of columbia': 'dc',
  florida: 'fl',
  georgia: 'ga',
  hawaii: 'hi',
  idaho: 'id',
  illinois: 'il',
  indiana: 'in',
  iowa: 'ia',
  kansas: 'ks',
  kentucky: 'ky',
  louisiana: 'la',
  maine: 'me',
  maryland: 'md',
  massachusetts: 'ma',
  michigan: 'mi',
  minnesota: 'mn',
  mississippi: 'ms',
  missouri: 'mo',
  montana: 'mt',
  nebraska: 'ne',
  nevada: 'nv',
  'new hampshire': 'nh',
  'new jersey': 'nj',
  'new mexico': 'nm',
  'new york': 'ny',
  'north carolina': 'nc',
  'north dakota': 'nd',
  ohio: 'oh',
  oklahoma: 'ok',
  oregon: 'or',
  pennsylvania: 'pa',
  'rhode island': 'ri',
  'south carolina': 'sc',
  'south dakota': 'sd',
  tennessee: 'tn',
  texas: 'tx',
  utah: 'ut',
  vermont: 'vt',
  virginia: 'va',
  washington: 'wa',
  'west virginia': 'wv',
  wisconsin: 'wi',
  wyoming: 'wy',
};

const PIPELINE_STAGE_RANK: Record<string, number> = {
  archived: 0,
  'fail sms': 0,
  'failed sms': 0,
  'new lead': 1,
  new: 1,
  contacted: 2,
  'audit sent': 3,
  'proposal sent': 4,
  negotiation: 5,
  won: 6,
  'won retainer': 7,
  retainer: 7,
};

export function isMeaningfulValue(val: any): boolean {
  if (val === null || val === undefined) return false;
  const trimmed = String(val).trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_VALUES.has(trimmed.toLowerCase());
}

export function isGenericCategoryFallback(val?: string | null): boolean {
  const trimmed = String(val || '').trim().toLowerCase();
  if (!trimmed) return true;
  if (!isMeaningfulValue(trimmed)) return true;
  return GENERIC_CATEGORY_FALLBACKS.has(trimmed);
}

export function cleanOptionalText(val: any): string {
  return isMeaningfulValue(val) ? String(val).trim() : '';
}

function expandExcelScientificNotation(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?[eE][+\-]?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num).toString();
    }
  }
  return trimmed;
}

export function normalizePhoneForDedup(phone?: string | number | null): NormalizedPhoneResult {
  const rawStr = phone === null || phone === undefined ? '' : String(phone).trim();
  if (!isMeaningfulValue(rawStr)) {
    return { raw: rawStr, digits: '', canonical10: null, e164: null, key: null, valid: false };
  }

  let prepared = expandExcelScientificNotation(rawStr);
  // Strip extensions like "ext 102", "ext. 102", "x102", ";ext=102", "#102"
  prepared = prepared.replace(/(?:;?\s*(?:ext\.?|extension|x)\s*[:=\-]?\s*\d+|\s+#\s*\d+)\s*$/i, '');

  const digits = prepared.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { raw: rawStr, digits, canonical10: null, e164: null, key: null, valid: false };
  }

  // Reject obvious dummy/test digits
  if (/^(\d)\1{6,}$/.test(digits) || digits === '1234567890' || digits === '0123456789') {
    return { raw: rawStr, digits, canonical10: null, e164: null, key: null, valid: false };
  }

  // Normalize North American 10-digit & +1 11-digit numbers consistently
  if (digits.length === 11 && digits.startsWith('1') && /^[2-9]/.test(digits.slice(1))) {
    const canonical10 = digits.slice(1);
    return {
      raw: rawStr,
      digits,
      canonical10,
      e164: `+1${canonical10}`,
      key: `us:${canonical10}`,
      valid: true,
    };
  }

  if (digits.length === 10 && /^[2-9]/.test(digits)) {
    return {
      raw: rawStr,
      digits,
      canonical10: digits,
      e164: `+1${digits}`,
      key: `us:${digits}`,
      valid: true,
    };
  }

  // 7-digit local number or international number
  if (digits.length === 7) {
    return {
      raw: rawStr,
      digits,
      canonical10: null,
      e164: null,
      key: `local7:${digits}`,
      valid: true,
    };
  }

  return {
    raw: rawStr,
    digits,
    canonical10: digits.length >= 10 ? digits.slice(-10) : null,
    e164: `+${digits}`,
    key: `intl:${digits}`,
    valid: true,
  };
}

function isMultiTenantHost(host: string): boolean {
  if (MULTI_TENANT_DIRECTORY_HOSTS.has(host)) return true;
  for (const dirHost of MULTI_TENANT_DIRECTORY_HOSTS) {
    if (host.endsWith(`.${dirHost}`)) return true;
  }
  return false;
}

function isGoogleMapsHostOrPath(host: string, pathname: string): boolean {
  const h = host.toLowerCase();
  const p = pathname.toLowerCase();
  return (
    h === 'maps.google.com' ||
    h === 'maps.app.goo.gl' ||
    h === 'goo.gl' ||
    h === 'g.page' ||
    ((h === 'google.com' || h.endsWith('.google.com')) && p.startsWith('/maps'))
  );
}

export function normalizeWebsiteForDedup(website?: string | null): NormalizedWebsiteResult {
  const raw = website ? String(website).trim() : '';
  if (!isMeaningfulValue(raw)) {
    return { raw, host: null, path: '', identityKey: null, valid: false };
  }
  // Ignore bare email addresses accidentally placed in website field
  if (raw.includes('@') && !raw.includes('/')) {
    return { raw, host: null, path: '', identityKey: null, valid: false };
  }

  let candidate = raw;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate.replace(/^\/+/, '')}`;
  }

  try {
    const parsed = new URL(candidate);
    let host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    if (!host || !host.includes('.') || host.length < 4) {
      return { raw, host: null, path: '', identityKey: null, valid: false };
    }

    // Do not treat Google Maps URLs as a business's own website domain
    if (isGoogleMapsHostOrPath(host, parsed.pathname)) {
      return { raw, host: null, path: '', identityKey: null, valid: false };
    }

    // Strip tracking query parameters
    const keptParams: Array<[string, string]> = [];
    parsed.searchParams.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (!lowerKey.startsWith('utm_') && !TRACKING_QUERY_PARAMS.has(lowerKey)) {
        keptParams.push([key, value]);
      }
    });
    keptParams.sort(([a], [b]) => a.localeCompare(b));
    const cleanQuery =
      keptParams.length > 0
        ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : '';

    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();

    if (isMultiTenantHost(host)) {
      // Directory/social/builder platforms require a meaningful path/profile slug
      const pathAndQuery = `${cleanPath}${cleanQuery}`;
      if (!pathAndQuery || pathAndQuery === '/') {
        return { raw, host, path: '', identityKey: null, valid: false };
      }
      return {
        raw,
        host,
        path: cleanPath,
        identityKey: `${host}${pathAndQuery}`,
        valid: true,
      };
    }

    // For normal standalone business domains, compare normalized host (preserving non-www subdomains)
    return {
      raw,
      host,
      path: cleanPath,
      identityKey: host,
      valid: true,
    };
  } catch {
    return { raw, host: null, path: '', identityKey: null, valid: false };
  }
}

export function extractGoogleMapsIdentity(
  url?: string | null,
  explicitPlaceId?: string | null
): NormalizedMapsResult {
  const rawUrl = url ? String(url).trim() : '';
  const cleanExplicitPlaceId =
    isMeaningfulValue(explicitPlaceId) && String(explicitPlaceId).trim().length >= 8
      ? String(explicitPlaceId).trim()
      : null;

  if (!isMeaningfulValue(rawUrl)) {
    return {
      rawUrl,
      placeId: cleanExplicitPlaceId,
      profileKey: cleanExplicitPlaceId ? `place_id:${cleanExplicitPlaceId}` : null,
      placeSlug: null,
      isSyntheticFallback: false,
      valid: Boolean(cleanExplicitPlaceId),
    };
  }

  let candidate = rawUrl;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate.replace(/^\/+/, '')}`;
  }

  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname;

    // Extract /maps/place/<slug> if present so callers can detect cross-company Maps mismatches
    const placePathMatch = pathname.match(/\/maps\/place\/([^/]+)/i);
    const extractedPlaceSlug =
      placePathMatch && placePathMatch[1]
        ? decodeURIComponent(placePathMatch[1])
            .toLowerCase()
            .replace(/\+/g, ' ')
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim() || null
        : null;

    // 1. Explicit place_id or query_place_id in query string
    const qpPlaceId =
      parsed.searchParams.get('query_place_id') ||
      parsed.searchParams.get('place_id') ||
      null;
    const placeId = cleanExplicitPlaceId || (qpPlaceId && qpPlaceId.trim().length >= 8 ? qpPlaceId.trim() : null);
    if (placeId) {
      return {
        rawUrl,
        placeId,
        profileKey: `place_id:${placeId}`,
        placeSlug: extractedPlaceSlug,
        isSyntheticFallback: false,
        valid: true,
      };
    }

    // 2. Numeric CID parameter
    const cid = parsed.searchParams.get('cid');
    if (cid && /^\d{5,}$/.test(cid.trim())) {
      return {
        rawUrl,
        placeId: null,
        profileKey: `cid:${cid.trim()}`,
        placeSlug: extractedPlaceSlug,
        isSyntheticFallback: false,
        valid: true,
      };
    }

    // 3. Google Maps feature ID in data param (!1s0x...:0x...)
    const ftidMatch = rawUrl.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
    if (ftidMatch) {
      return {
        rawUrl,
        placeId: null,
        profileKey: `fid:${ftidMatch[1].toLowerCase()}`,
        placeSlug: extractedPlaceSlug,
        isSyntheticFallback: false,
        valid: true,
      };
    }

    // 4. Short Google Maps URLs (maps.app.goo.gl/..., goo.gl/maps/..., g.page/...)
    const cleanPath = pathname.replace(/\/+$/, '');
    if (
      host === 'maps.app.goo.gl' ||
      (host === 'goo.gl' && cleanPath.toLowerCase().startsWith('/maps/')) ||
      host === 'g.page'
    ) {
      if (cleanPath && cleanPath !== '/') {
        return {
          rawUrl,
          placeId: null,
          profileKey: `short:${host}${cleanPath}`,
          placeSlug: extractedPlaceSlug,
          isSyntheticFallback: false,
          valid: true,
        };
      }
    }

    // 5. Canonical /maps/place/<slug>
    if (extractedPlaceSlug) {
      const coordMatch = pathname.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
      const coordPart = coordMatch
        ? `@${Number(coordMatch[1]).toFixed(3)},${Number(coordMatch[2]).toFixed(3)}`
        : '';
      return {
        rawUrl,
        placeId: null,
        profileKey: `place:${extractedPlaceSlug}${coordPart}`,
        placeSlug: extractedPlaceSlug,
        isSyntheticFallback: false,
        valid: true,
      };
    }

    // 6. Synthetic app-generated search fallback (?q=... or /maps/search/?api=1&query=...)
    const isSearchFallback =
      (parsed.searchParams.has('q') && !parsed.searchParams.has('cid')) ||
      pathname.toLowerCase().includes('/maps/search');

    return {
      rawUrl,
      placeId: null,
      profileKey: null,
      placeSlug: null,
      isSyntheticFallback: isSearchFallback,
      valid: false,
    };
  } catch {
    return {
      rawUrl,
      placeId: cleanExplicitPlaceId,
      profileKey: cleanExplicitPlaceId ? `place_id:${cleanExplicitPlaceId}` : null,
      placeSlug: null,
      isSyntheticFallback: false,
      valid: Boolean(cleanExplicitPlaceId),
    };
  }
}

export function normalizeYelpUrlForDedup(url?: string | null): NormalizedYelpResult {
  const rawUrl = url ? String(url).trim() : '';
  if (!isMeaningfulValue(rawUrl)) {
    return { rawUrl, slugKey: null, valid: false };
  }
  let candidate = rawUrl;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate.replace(/^\/+/, '')}`;
  }
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase().replace(/^(www|m)\./, '');
    if (!host.endsWith('yelp.com') && !host.endsWith('yelp.co.uk')) {
      return { rawUrl, slugKey: null, valid: false };
    }
    const match = parsed.pathname.match(/^\/biz\/([^/?#]+)/i);
    if (!match || !match[1]) {
      return { rawUrl, slugKey: null, valid: false };
    }
    const slug = decodeURIComponent(match[1]).toLowerCase().replace(/\/+$/, '').trim();
    if (!slug) {
      return { rawUrl, slugKey: null, valid: false };
    }
    return {
      rawUrl,
      slugKey: `biz:${slug}`,
      valid: true,
    };
  } catch {
    return { rawUrl, slugKey: null, valid: false };
  }
}

export function normalizeEmailForDedup(email?: string | null): string {
  const clean = cleanOptionalText(email).toLowerCase();
  if (!clean || !clean.includes('@') || !clean.includes('.')) return '';
  return clean;
}

export function normalizeBusinessName(name?: string | null): string {
  if (!isMeaningfulValue(name)) return '';
  return String(name)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeBusinessNameCore(name?: string | null): string {
  const norm = normalizeBusinessName(name);
  if (!norm) return '';
  const tokens = norm.split(' ').filter(Boolean);
  while (tokens.length > 1 && LEGAL_ENTITY_SUFFIXES.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  return tokens.join(' ');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[b.length];
}

export function stringSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

export type NameCompatibility = 'exact' | 'similar' | 'different' | 'unknown';

export function areBusinessNamesCompatible(nameA?: string | null, nameB?: string | null): NameCompatibility {
  const normA = normalizeBusinessName(nameA);
  const normB = normalizeBusinessName(nameB);
  if (!normA || !normB) return 'unknown';

  const coreA = normalizeBusinessNameCore(nameA);
  const coreB = normalizeBusinessNameCore(nameB);

  if (normA === normB || (coreA && coreA === coreB)) {
    return 'exact';
  }

  // Strip generic filler words like "the" at start
  const trimmedA = coreA.replace(/^the\s+/, '');
  const trimmedB = coreB.replace(/^the\s+/, '');
  if (trimmedA && trimmedA === trimmedB) {
    return 'exact';
  }

  const tokensA = new Set(trimmedA.split(' ').filter((t) => t.length > 0));
  const tokensB = new Set(trimmedB.split(' ').filter((t) => t.length > 0));
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = union > 0 ? intersection / union : 0;
  const levSim = stringSimilarity(trimmedA, trimmedB);

  // Guard against confusing two different businesses that merely share a trade noun ("Alpha Plumbing" vs "Beta Plumbing")
  if (tokensA.size >= 2 && tokensB.size >= 2 && tokensA.size === tokensB.size) {
    const arrA = [...tokensA];
    const arrB = [...tokensB];
    if (arrA[0] !== arrB[0] && stringSimilarity(arrA[0], arrB[0]) < 0.7) {
      return 'different';
    }
  }

  if (levSim >= 0.86 || (jaccard >= 0.75 && levSim >= 0.72)) {
    return 'similar';
  }

  // DBA / prefix-variant containment (e.g. "One Hour S & H Cleaners" vs "S & H Cleaners"):
  // Only match when the shorter normalized core name has >= 3 tokens, covers >= 50% of the longer name,
  // and appears as an exact contiguous prefix or suffix word sequence.
  const arrTokensA = [...tokensA];
  const arrTokensB = [...tokensB];
  const shorterStr = arrTokensA.length <= arrTokensB.length ? trimmedA : trimmedB;
  const longerStr = arrTokensA.length <= arrTokensB.length ? trimmedB : trimmedA;
  const shorterCount = Math.min(arrTokensA.length, arrTokensB.length);
  const longerCount = Math.max(arrTokensA.length, arrTokensB.length);
  if (
    shorterCount >= 3 &&
    shorterCount < longerCount &&
    shorterCount / longerCount >= 0.5 &&
    (longerStr.startsWith(`${shorterStr} `) || longerStr.endsWith(` ${shorterStr}`))
  ) {
    return 'similar';
  }

  return 'different';
}

function normalizeStateCode(rawState?: string | null): string {
  const clean = cleanOptionalText(rawState).toLowerCase().replace(/[^a-z\s]/g, '').trim();
  if (!clean) return '';
  if (clean.length === 2) return clean;
  return US_STATE_ABBR[clean] || clean;
}

function normalizePostal5(rawPostal?: string | null): string {
  const digits = String(rawPostal || '').replace(/\D/g, '');
  if (digits.length >= 5) return digits.slice(0, 5);
  return '';
}

function normalizeStreetString(rawStreet: string): string {
  const cleaned = rawStreet
    .toLowerCase()
    .replace(/[,#]/g, ' ')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens = cleaned.split(' ').map((tok) => STREET_TOKEN_MAP[tok] || tok);
  return tokens.join(' ').trim();
}

export function normalizeLocationForDedup(input: {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
}): NormalizedLocationResult {
  const rawAddress = cleanOptionalText(input.address);
  let city = cleanOptionalText(input.city).toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  let state = normalizeStateCode(input.state);
  let postal5 = normalizePostal5(input.postalCode);

  let street = '';
  let hasStreetAddress = false;

  if (rawAddress) {
    // Detect synthetic "City, State ZIP" fallback strings stored inside `address`
    const cityStateZipOnly = rawAddress.match(/^([A-Za-z\s.'-]+),\s*([A-Za-z]{2})(?:\s+(\d{5})(?:-\d{4})?)?$/);
    const hasDigitInAddress = /\d/.test(rawAddress);
    const matchesCityStateOnly =
      cityStateZipOnly &&
      !hasDigitInAddress;
    const matchesCityStateWithZipOnly =
      cityStateZipOnly &&
      (!city || cityStateZipOnly[1].trim().toLowerCase() === city);

    if (matchesCityStateOnly || matchesCityStateWithZipOnly) {
      if (!city && cityStateZipOnly) city = cityStateZipOnly[1].trim().toLowerCase();
      if (!state && cityStateZipOnly) state = normalizeStateCode(cityStateZipOnly[2]);
      if (!postal5 && cityStateZipOnly?.[3]) postal5 = cityStateZipOnly[3];
    } else {
      // Remove trailing ", City, State ZIP" if present in full formatted address so street comparison matches both formatted and split inputs
      let streetPart = rawAddress;
      if (city) {
        const escapedCity = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        streetPart = streetPart.replace(
          new RegExp(`,\\s*${escapedCity}(?:\\s*,?\\s*[A-Za-z]{2,})?(?:\\s+\\d{5}(?:-\\d{4})?)?\\s*$`, 'i'),
          ''
        );
      } else {
        streetPart = streetPart.replace(/,\s*[A-Za-z\s.'-]+,\s*[A-Za-z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*$/, '');
      }
      const normStreet = normalizeStreetString(streetPart);
      // Verify it's actually a street (contains street number or multiple tokens not identical to city)
      if (normStreet && normStreet !== city && (/\d/.test(normStreet) || normStreet.split(' ').length >= 2)) {
        street = normStreet;
        hasStreetAddress = true;
      }
    }
  }

  const cityStateKey = city && state ? `${city}|${state}` : null;
  const cityKey = city || null;
  return {
    street,
    city,
    state,
    postal5,
    hasStreetAddress,
    cityStateKey,
    cityKey,
  };
}

export type AddressMatchResult = 'street_match' | 'city_state_match' | 'conflict' | 'insufficient';

export function compareLocationsForDedup(
  locA: NormalizedLocationResult,
  locB: NormalizedLocationResult
): AddressMatchResult {
  if (locA.hasStreetAddress && locB.hasStreetAddress) {
    if (locA.street === locB.street) {
      if (locA.postal5 && locB.postal5 && locA.postal5 !== locB.postal5) return 'conflict';
      if (locA.state && locB.state && locA.state !== locB.state) return 'conflict';
      if (locA.city && locB.city && locA.city !== locB.city) return 'conflict';
      return 'street_match';
    }
    return 'conflict';
  }

  if (locA.state && locB.state && locA.state !== locB.state) return 'conflict';
  if (locA.city && locB.city && locA.city !== locB.city) return 'conflict';
  if (locA.postal5 && locB.postal5 && locA.postal5 !== locB.postal5) return 'conflict';

  if (locA.cityStateKey && locB.cityStateKey && locA.cityStateKey === locB.cityStateKey) {
    return 'city_state_match';
  }
  if (locA.cityKey && locB.cityKey && locA.cityKey === locB.cityKey) {
    return 'city_state_match';
  }
  if (locA.postal5 && locB.postal5 && locA.postal5 === locB.postal5) {
    return 'city_state_match';
  }

  return 'insufficient';
}

export function extractLeadDedupSnapshot(raw: any): LeadDedupSnapshot {
  const payload = raw?.rawPayload || raw?.original_data || {};
  const id = raw?.id;
  const leadId = cleanOptionalText(raw?.leadId || raw?.lead_id || payload?.lead_id);
  const serialNo =
    id !== undefined && id !== null && String(id).trim() !== ''
      ? String(id)
      : leadId || 'Pending';

  const businessName = cleanOptionalText(
    raw?.businessName ||
      raw?.business_name ||
      raw?.company_name ||
      raw?.companyName ||
      raw?.['Business Name'] ||
      raw?.['Company Name'] ||
      raw?.name ||
      payload?.business_name
  );
  const contactName = cleanOptionalText(
    raw?.contactName ||
      raw?.contact_name ||
      raw?.['Contact Name'] ||
      raw?.['Contact Person'] ||
      payload?.contact_name
  );
  const phone = cleanOptionalText(
    raw?.phone ||
      raw?.Phone ||
      raw?.['Phone Number'] ||
      raw?.phone_e164 ||
      raw?.phoneE164 ||
      payload?.phone
  );
  const phoneE164 = cleanOptionalText(
    raw?.phoneE164 || raw?.phone_e164 || payload?.phone_e164 || phone
  );
  const email = cleanOptionalText(
    raw?.email || raw?.Email || raw?.['Email Address'] || payload?.email
  );
  const website = cleanOptionalText(
    raw?.website || raw?.Website || raw?.url || raw?.URL || payload?.website
  );
  const yelpUrl = cleanOptionalText(
    raw?.yelpUrl || raw?.yelp_url || raw?.yelp || raw?.['Yelp URL'] || payload?.yelp_url
  );
  const googleMapsUrl = cleanOptionalText(
    raw?.googleMapsUrl ||
      raw?.google_maps_url ||
      raw?.gmbMapsUrl ||
      raw?.gmb_url ||
      raw?.['Google Maps URL'] ||
      payload?.google_maps_url ||
      payload?.gmbMapsUrl
  );
  const googlePlaceId = cleanOptionalText(
    raw?.googlePlaceId ||
      raw?.google_place_id ||
      raw?.placeId ||
      raw?.place_id ||
      payload?.google_place_id ||
      payload?.place_id
  );
  const address = cleanOptionalText(
    raw?.address || raw?.Address || raw?.street || raw?.Street || payload?.address
  );
  const city = cleanOptionalText(raw?.city || raw?.City || payload?.city);
  const state = cleanOptionalText(
    raw?.stateRegion || raw?.state || raw?.State || raw?.state_region || payload?.state
  );
  const postalCode = cleanOptionalText(
    raw?.postalCode || raw?.postal_code || raw?.zip || raw?.Zip || raw?.Postal || payload?.postal_code
  );
  const ccbLicenseNumber = cleanOptionalText(
    raw?.ccbLicenseNumber ||
      raw?.ccb_license_number ||
      raw?.licenseNumber ||
      raw?.['CCB License'] ||
      payload?.ccb_license_number
  );
  const niche = cleanOptionalText(
    raw?.niche ||
      raw?.Niche ||
      raw?.['Niche / Industry'] ||
      raw?.category ||
      raw?.Category ||
      raw?.['Lead Category'] ||
      raw?.trade ||
      raw?.Trade ||
      payload?.niche ||
      payload?.['Niche / Industry'] ||
      raw?.industry ||
      raw?.Industry ||
      payload?.industry
  );
  const industry = cleanOptionalText(
    raw?.industry || raw?.Industry || raw?.['Industry Category'] || payload?.industry
  );
  const serviceCategory = cleanOptionalText(
    raw?.serviceCategory ||
      raw?.service_category ||
      raw?.['Service Category'] ||
      payload?.service_category
  );
  const leadStatus = cleanOptionalText(
    raw?.leadStatus || raw?.pipeline_stage || raw?.lead_status || 'New Lead'
  ) || 'New Lead';
  const rawScore = Number(raw?.leadScore ?? raw?.lead_score ?? raw?.Score ?? 65);
  const leadScore = Number.isFinite(rawScore) ? Math.min(100, Math.max(0, Math.round(rawScore))) : 65;

  const notesArr = Array.isArray(raw?.notes) ? raw.notes : [];
  const commsCount =
    (Array.isArray(raw?.sms) ? raw.sms.length : 0) +
    (Array.isArray(raw?.calls) ? raw.calls.length : 0) +
    (Array.isArray(raw?.emails) ? raw.emails.length : 0);

  return {
    id,
    serialNo,
    leadId,
    businessName,
    contactName,
    phone,
    phoneE164,
    email,
    website,
    yelpUrl,
    googleMapsUrl,
    googlePlaceId,
    address,
    city,
    state,
    postalCode,
    ccbLicenseNumber,
    niche,
    industry,
    serviceCategory,
    leadStatus,
    leadScore,
    isHotTarget: Boolean(raw?.isHotTarget ?? raw?.is_hot_target ?? leadScore >= 80),
    doNotContact: Boolean(raw?.doNotContact ?? raw?.do_not_contact),
    estimatedRetainer: Number(raw?.estimatedRetainer ?? raw?.estimated_retainer ?? 0) || 0,
    opportunityAngle: cleanOptionalText(raw?.opportunityAngle || raw?.opportunity_angle),
    recommendedService: cleanOptionalText(raw?.recommendedService || raw?.recommended_service),
    firstConnectionAttempt: raw?.firstConnectionAttempt || raw?.first_connection_attempt || null,
    createdAt: raw?.createdAt || raw?.created_at || null,
    notesCount: notesArr.length,
    communicationsCount: commsCount,
    rawRecord: raw,
  };
}

export function evaluateLeadDuplicatePair(
  candidateInput: any,
  existingInput: any
): DuplicateMatchEvaluation {
  const cand = extractLeadDedupSnapshot(candidateInput);
  const exist = extractLeadDedupSnapshot(existingInput);

  // Skip exact self-comparison when both have matching numeric DB IDs
  if (
    cand.id !== undefined &&
    cand.id !== null &&
    exist.id !== undefined &&
    exist.id !== null &&
    String(cand.id) === String(exist.id)
  ) {
    return { classification: 'none', confidence: 0, reason: '', matchedFields: [] };
  }

  const matchedFields: string[] = [];

  // 0. Exact Lead ID / CCB License ID
  if (cand.leadId && exist.leadId && cand.leadId.toLowerCase() === exist.leadId.toLowerCase()) {
    return {
      classification: 'confirmed',
      confidence: 100,
      reason: `Matching Lead ID (${exist.leadId})`,
      matchedFields: ['lead_id'],
    };
  }

  const normCcbA = cand.ccbLicenseNumber.replace(/[^a-z0-9]/gi, '').toUpperCase();
  const normCcbB = exist.ccbLicenseNumber.replace(/[^a-z0-9]/gi, '').toUpperCase();
  if (normCcbA && normCcbB && normCcbA.length >= 4 && normCcbA === normCcbB) {
    return {
      classification: 'confirmed',
      confidence: 100,
      reason: `Matching License Number (${exist.ccbLicenseNumber})`,
      matchedFields: ['ccb_license_number'],
    };
  }

  // A. Phone check (primary or phoneE164)
  const candPhone = normalizePhoneForDedup(cand.phone || cand.phoneE164);
  const candPhoneE164 = normalizePhoneForDedup(cand.phoneE164 || cand.phone);
  const existPhone = normalizePhoneForDedup(exist.phone || exist.phoneE164);
  const existPhoneE164 = normalizePhoneForDedup(exist.phoneE164 || exist.phone);
  const candPhoneKey = candPhone.valid ? candPhone.key : candPhoneE164.valid ? candPhoneE164.key : null;
  const existPhoneKey = existPhone.valid ? existPhone.key : existPhoneE164.valid ? existPhoneE164.key : null;
  const phoneMatch = Boolean(candPhoneKey && existPhoneKey && candPhoneKey === existPhoneKey);
  if (phoneMatch) matchedFields.push('phone');

  // B. Website check
  const candWeb = normalizeWebsiteForDedup(cand.website);
  const existWeb = normalizeWebsiteForDedup(exist.website);
  const websiteMatch = Boolean(candWeb.valid && existWeb.valid && candWeb.identityKey === existWeb.identityKey);
  if (websiteMatch) matchedFields.push('website');

  // C. Google Maps / Place ID check
  const candMaps = extractGoogleMapsIdentity(cand.googleMapsUrl, cand.googlePlaceId);
  const existMaps = extractGoogleMapsIdentity(exist.googleMapsUrl, exist.googlePlaceId);
  const placeIdMatch = Boolean(candMaps.placeId && existMaps.placeId && candMaps.placeId === existMaps.placeId);
  const mapsProfileMatch = Boolean(
    candMaps.valid &&
      existMaps.valid &&
      candMaps.profileKey &&
      existMaps.profileKey &&
      candMaps.profileKey === existMaps.profileKey
  );
  const mapsMatch = placeIdMatch || mapsProfileMatch;
  if (placeIdMatch) matchedFields.push('google_place_id');
  else if (mapsProfileMatch) matchedFields.push('google_maps_url');

  // C2. Yelp Business URL check
  const candYelp = normalizeYelpUrlForDedup(cand.yelpUrl);
  const existYelp = normalizeYelpUrlForDedup(exist.yelpUrl);
  const yelpMatch = Boolean(candYelp.valid && existYelp.valid && candYelp.slugKey === existYelp.slugKey);
  if (yelpMatch) matchedFields.push('yelp_url');

  // Email check
  const candEmail = normalizeEmailForDedup(cand.email);
  const existEmail = normalizeEmailForDedup(exist.email);
  const emailMatch = Boolean(candEmail && existEmail && candEmail === existEmail);
  if (emailMatch) matchedFields.push('email');

  // D. Business name & address compatibility
  const nameCompat = areBusinessNamesCompatible(cand.businessName, exist.businessName);
  const candLoc = normalizeLocationForDedup({
    address: cand.address,
    city: cand.city,
    state: cand.state,
    postalCode: cand.postalCode,
  });
  const existLoc = normalizeLocationForDedup({
    address: exist.address,
    city: exist.city,
    state: exist.state,
    postalCode: exist.postalCode,
  });
  const addrMatch = compareLocationsForDedup(candLoc, existLoc);

  // Safety rule: if strong identifier (phone/website/Maps/Yelp) matches, check whether business names are clearly different
  const hasStrongIdentifierMatch = phoneMatch || websiteMatch || mapsMatch || yelpMatch;
  if (hasStrongIdentifierMatch && nameCompat === 'different') {
    const isMapsOnlyConflict = mapsMatch && !phoneMatch && !websiteMatch && !yelpMatch;
    if (isMapsOnlyConflict && addrMatch === 'conflict') {
      return {
        classification: 'possible',
        confidence: 70,
        conflictKind: 'maps_mismatch',
        reason: `Mismatched Google Maps link shared across unrelated businesses in different cities ("${cand.businessName}" in ${cand.city || 'Unknown'} vs "${exist.businessName}" in ${exist.city || 'Unknown'}) — clear wrong Maps URL`,
        matchedFields,
      };
    }

    const labels = [
      phoneMatch ? 'phone number' : '',
      websiteMatch ? 'website' : '',
      yelpMatch ? 'Yelp URL' : '',
      mapsMatch ? 'Google Maps profile' : '',
    ].filter(Boolean);
    return {
      classification: 'possible',
      confidence: 70,
      conflictKind: isMapsOnlyConflict ? 'maps_mismatch' : 'shared_identifier',
      reason: `Shared ${labels.join(' & ')} across different business names ("${cand.businessName}" vs "${exist.businessName}") — manual review required`,
      matchedFields,
    };
  }

  // Confirmed Matches (Rules A, B, C, C2, D)
  if (mapsMatch && addrMatch !== 'conflict') {
    return {
      classification: 'confirmed',
      confidence: 99,
      reason: placeIdMatch
        ? `Matching Google Place ID (${existMaps.placeId})`
        : 'Matching Google Business Profile URL',
      matchedFields,
    };
  }

  if (phoneMatch) {
    if (addrMatch === 'conflict') {
      return {
        classification: 'possible',
        confidence: 78,
        conflictKind: 'shared_identifier',
        reason: `Matching phone number (${existPhone.e164 || exist.phone}) at different addresses ("${cand.address || cand.city || 'Unknown'}" vs "${exist.address || exist.city || 'Unknown'}") — manual review required`,
        matchedFields,
      };
    }
    return {
      classification: 'confirmed',
      confidence: 98,
      reason: `Matching normalized phone number (${existPhone.e164 || exist.phone})`,
      matchedFields,
    };
  }

  if (yelpMatch && addrMatch !== 'conflict') {
    return {
      classification: 'confirmed',
      confidence: 97,
      reason: `Matching Yelp business listing (${existYelp.slugKey})`,
      matchedFields,
    };
  }

  if (websiteMatch) {
    return {
      classification: 'confirmed',
      confidence: 96,
      reason: `Matching normalized website (${existWeb.identityKey})`,
      matchedFields,
    };
  }

  // Rule D: Business Name + Street Address
  if ((nameCompat === 'exact' || nameCompat === 'similar') && addrMatch === 'street_match') {
    matchedFields.push('business_name', 'address');
    return {
      classification: 'confirmed',
      confidence: 94,
      reason: `Matching business name & street address (${exist.address || cand.address})`,
      matchedFields,
    };
  }

  // Exact name + exact email (and no conflicting street/city)
  if (nameCompat === 'exact' && emailMatch && addrMatch !== 'conflict') {
    matchedFields.push('business_name');
    return {
      classification: 'confirmed',
      confidence: 92,
      reason: `Matching business name & email (${existEmail})`,
      matchedFields,
    };
  }

  // Safety check: Never auto-merge businesses with similar/exact names at conflicting addresses
  if ((nameCompat === 'exact' || nameCompat === 'similar') && addrMatch === 'conflict') {
    return { classification: 'none', confidence: 0, reason: '', matchedFields: [] };
  }

  // Possible duplicate when exact business name + same city/state (without street address) AND no conflicting phone/website/maps
  const phoneConflict = Boolean(candPhoneKey && existPhoneKey && candPhoneKey !== existPhoneKey);
  const webConflict = Boolean(candWeb.valid && existWeb.valid && candWeb.identityKey !== existWeb.identityKey);
  const mapsConflict = Boolean(candMaps.valid && existMaps.valid && candMaps.profileKey !== existMaps.profileKey);

  if (
    nameCompat === 'exact' &&
    addrMatch === 'city_state_match' &&
    !phoneConflict &&
    !webConflict &&
    !mapsConflict
  ) {
    const locLabel = [exist.city || cand.city, exist.state || cand.state].filter(Boolean).join(', ') || exist.postalCode || 'same city';
    return {
      classification: 'possible',
      confidence: 65,
      conflictKind: 'same_name_city',
      reason: `Exact business name in same city (${locLabel}) without street address — manual review`,
      matchedFields: ['business_name', 'city_state'],
    };
  }

  if (emailMatch && nameCompat !== 'different' && addrMatch !== 'conflict') {
    return {
      classification: 'possible',
      confidence: 68,
      conflictKind: 'shared_email',
      reason: `Matching email (${existEmail}) — manual review`,
      matchedFields,
    };
  }

  // Never auto-merge or flag on name similarity alone without address/identifier confirmation
  return { classification: 'none', confidence: 0, reason: '', matchedFields: [] };
}

export function findDuplicateMatches(
  candidateInput: any,
  existingLeads: any[]
): DuplicateCheckSummary {
  const matches: DuplicateCandidateMatch[] = [];

  for (const existing of existingLeads || []) {
    if (!existing || existing.deletedAt) continue;
    const evaluation = evaluateLeadDuplicatePair(candidateInput, existing);
    if (evaluation.classification === 'none') continue;

    const snap = extractLeadDedupSnapshot(existing);
    matches.push({
      existingLead: snap,
      serialNo: snap.serialNo,
      leadId: snap.leadId,
      businessName: snap.businessName,
      leadStatus: snap.leadStatus,
      classification: evaluation.classification,
      confidence: evaluation.confidence,
      reason: evaluation.reason,
      matchedFields: evaluation.matchedFields,
    });
  }

  matches.sort((a, b) => {
    if (a.classification !== b.classification) {
      return a.classification === 'confirmed' ? -1 : 1;
    }
    return b.confidence - a.confidence;
  });

  const confirmedMatch = matches.find((m) => m.classification === 'confirmed') || null;
  const possibleMatches = matches.filter((m) => m.classification === 'possible');
  const primary = confirmedMatch || possibleMatches[0] || null;

  const classification: DuplicateClassification = confirmedMatch
    ? 'confirmed'
    : possibleMatches.length > 0
    ? 'possible'
    : 'none';

  return {
    isDuplicate: matches.length > 0,
    hasConfirmedDuplicate: Boolean(confirmedMatch),
    hasPossibleDuplicate: possibleMatches.length > 0,
    classification,
    status: confirmedMatch ? 'confirmed' : possibleMatches.length > 0 ? 'possible' : 'clear',
    existingLead: primary ? { ...primary.existingLead, serialNo: primary.serialNo } : null,
    confirmedMatch,
    possibleMatches,
    matches,
  };
}

function getPipelineStageRank(status?: string | null): number {
  const norm = String(status || 'new lead').trim().toLowerCase().replace(/[-_\s]+/g, ' ');
  return PIPELINE_STAGE_RANK[norm] ?? 1;
}

export function scoreLeadCompleteness(leadInput: any): number {
  const snap = extractLeadDedupSnapshot(leadInput);
  let score = 0;

  score += getPipelineStageRank(snap.leadStatus) * 18;
  if (snap.firstConnectionAttempt) score += 20;
  if (normalizePhoneForDedup(snap.phone || snap.phoneE164).valid) score += 12;
  if (normalizeEmailForDedup(snap.email)) score += 12;
  if (normalizeWebsiteForDedup(snap.website).valid) score += 12;
  if (isMeaningfulValue(snap.yelpUrl)) score += 8;

  const maps = extractGoogleMapsIdentity(snap.googleMapsUrl, snap.googlePlaceId);
  if (maps.placeId) score += 12;
  else if (maps.valid) score += 8;
  else if (isMeaningfulValue(snap.googleMapsUrl)) score += 3;

  const loc = normalizeLocationForDedup({
    address: snap.address,
    city: snap.city,
    state: snap.state,
    postalCode: snap.postalCode,
  });
  if (loc.hasStreetAddress) score += 12;
  if (loc.city && loc.state) score += 6;
  if (loc.postal5) score += 4;
  if (snap.contactName && snap.contactName.toLowerCase() !== snap.businessName.toLowerCase()) score += 6;
  if (snap.ccbLicenseNumber) score += 6;
  if (snap.opportunityAngle) score += 3;
  if (snap.recommendedService) score += 3;
  score += Math.min(20, snap.notesCount * 4);
  score += Math.min(25, snap.communicationsCount * 5);

  return score;
}

export function choosePrimaryAndMergePayload(groupRecords: any[]): {
  primary: LeadDedupSnapshot;
  duplicates: LeadDedupSnapshot[];
  mergeUpdates: Record<string, any>;
} {
  const snapshots = groupRecords.map((r) => extractLeadDedupSnapshot(r));

  const sorted = [...snapshots].sort((a, b) => {
    const scoreDiff = scoreLeadCompleteness(b.rawRecord) - scoreLeadCompleteness(a.rawRecord);
    if (scoreDiff !== 0) return scoreDiff;

    const idA = Number(a.id);
    const idB = Number(b.id);
    if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) {
      return idA - idB; // Retain earlier Serial No. on exact tie
    }

    const tA = a.createdAt ? new Date(a.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
    const tB = b.createdAt ? new Date(b.createdAt).getTime() : Number.MAX_SAFE_INTEGER;
    return tA - tB;
  });

  const primary = sorted[0];
  const duplicates = sorted.slice(1);
  const mergeUpdates: Record<string, any> = {};

  const pickBackfill = (getter: (s: LeadDedupSnapshot) => string): string | null => {
    const current = getter(primary);
    if (isMeaningfulValue(current)) return null;
    for (const dup of duplicates) {
      const candidate = getter(dup);
      if (isMeaningfulValue(candidate)) return candidate;
    }
    return null;
  };

  // Preserve richer primary contactName (don't overwrite actual person name with businessName)
  if (
    (!isMeaningfulValue(primary.contactName) ||
      primary.contactName.toLowerCase() === primary.businessName.toLowerCase())
  ) {
    const betterContact = duplicates.find(
      (d) =>
        isMeaningfulValue(d.contactName) &&
        d.contactName.toLowerCase() !== d.businessName.toLowerCase()
    );
    if (betterContact) {
      mergeUpdates.contactName = betterContact.contactName;
    }
  }

  const phoneBackfill = pickBackfill((s) => s.phone);
  if (phoneBackfill) mergeUpdates.phone = phoneBackfill;

  const phoneE164Backfill = pickBackfill((s) => s.phoneE164);
  if (phoneE164Backfill) mergeUpdates.phoneE164 = phoneE164Backfill;

  const emailBackfill = pickBackfill((s) => s.email);
  if (emailBackfill) mergeUpdates.email = emailBackfill;

  const websiteBackfill = pickBackfill((s) => s.website);
  if (websiteBackfill) mergeUpdates.website = websiteBackfill;

  const yelpBackfill = pickBackfill((s) => s.yelpUrl);
  if (yelpBackfill) mergeUpdates.yelpUrl = yelpBackfill;

  const placeIdBackfill = pickBackfill((s) => s.googlePlaceId);
  if (placeIdBackfill) mergeUpdates.googlePlaceId = placeIdBackfill;

  // Prefer real Maps profile over synthetic ?q= fallback
  const primaryMaps = extractGoogleMapsIdentity(primary.googleMapsUrl, primary.googlePlaceId);
  if (!primaryMaps.valid) {
    const betterMaps = duplicates.find(
      (d) => extractGoogleMapsIdentity(d.googleMapsUrl, d.googlePlaceId).valid
    );
    if (betterMaps?.googleMapsUrl) {
      mergeUpdates.googleMapsUrl = betterMaps.googleMapsUrl;
    } else if (!isMeaningfulValue(primary.googleMapsUrl)) {
      const anyMaps = pickBackfill((s) => s.googleMapsUrl);
      if (anyMaps) mergeUpdates.googleMapsUrl = anyMaps;
    }
  }

  // Prefer full street address over synthetic city/state fallback
  const primaryLoc = normalizeLocationForDedup({
    address: primary.address,
    city: primary.city,
    state: primary.state,
    postalCode: primary.postalCode,
  });
  if (!primaryLoc.hasStreetAddress) {
    const betterStreet = duplicates.find((d) =>
      normalizeLocationForDedup({
        address: d.address,
        city: d.city,
        state: d.state,
        postalCode: d.postalCode,
      }).hasStreetAddress
    );
    if (betterStreet?.address) {
      mergeUpdates.address = betterStreet.address;
    } else if (!isMeaningfulValue(primary.address)) {
      const anyAddr = pickBackfill((s) => s.address);
      if (anyAddr) mergeUpdates.address = anyAddr;
    }
  }

  const cityBackfill = pickBackfill((s) => s.city);
  if (cityBackfill) mergeUpdates.city = cityBackfill;

  const stateBackfill = pickBackfill((s) => s.state);
  if (stateBackfill) mergeUpdates.stateRegion = stateBackfill;

  const postalBackfill = pickBackfill((s) => s.postalCode);
  if (postalBackfill) mergeUpdates.postalCode = postalBackfill;

  const ccbBackfill = pickBackfill((s) => s.ccbLicenseNumber);
  if (ccbBackfill) mergeUpdates.ccbLicenseNumber = ccbBackfill;

  if (isGenericCategoryFallback(primary.niche)) {
    const specificNiche = duplicates.find((d) => !isGenericCategoryFallback(d.niche));
    if (specificNiche?.niche) {
      mergeUpdates.niche = specificNiche.niche;
    } else {
      const nicheBackfill = pickBackfill((s) => s.niche);
      if (nicheBackfill) mergeUpdates.niche = nicheBackfill;
    }
  }
  if (isGenericCategoryFallback(primary.industry)) {
    const specificIndustry = duplicates.find((d) => !isGenericCategoryFallback(d.industry));
    if (specificIndustry?.industry) {
      mergeUpdates.industry = specificIndustry.industry;
    } else {
      const industryBackfill = pickBackfill((s) => s.industry);
      if (industryBackfill) mergeUpdates.industry = industryBackfill;
    }
  }
  if (isGenericCategoryFallback(primary.serviceCategory)) {
    const specificCat = duplicates.find((d) => !isGenericCategoryFallback(d.serviceCategory));
    if (specificCat?.serviceCategory) {
      mergeUpdates.serviceCategory = specificCat.serviceCategory;
    } else {
      const catBackfill = pickBackfill((s) => s.serviceCategory);
      if (catBackfill) mergeUpdates.serviceCategory = catBackfill;
    }
  }

  const oppBackfill = pickBackfill((s) => s.opportunityAngle);
  if (oppBackfill) mergeUpdates.opportunityAngle = oppBackfill;

  const recBackfill = pickBackfill((s) => s.recommendedService);
  if (recBackfill) mergeUpdates.recommendedService = recBackfill;

  // Never downgrade primary stage; only promote if a duplicate progressed further
  let bestStage = primary.leadStatus;
  let bestRank = getPipelineStageRank(bestStage);
  for (const dup of duplicates) {
    const r = getPipelineStageRank(dup.leadStatus);
    if (r > bestRank) {
      bestRank = r;
      bestStage = dup.leadStatus;
    }
  }
  if (bestStage !== primary.leadStatus) {
    mergeUpdates.leadStatus = bestStage;
  }

  // Earliest firstConnectionAttempt
  const validDates = [primary, ...duplicates]
    .map((s) => (s.firstConnectionAttempt ? new Date(s.firstConnectionAttempt) : null))
    .filter((d): d is Date => Boolean(d && !isNaN(d.getTime())));
  if (validDates.length > 0) {
    validDates.sort((a, b) => a.getTime() - b.getTime());
    const earliest = validDates[0];
    const currentFirst = primary.firstConnectionAttempt
      ? new Date(primary.firstConnectionAttempt)
      : null;
    if (!currentFirst || isNaN(currentFirst.getTime()) || earliest.getTime() < currentFirst.getTime()) {
      mergeUpdates.firstConnectionAttempt = earliest;
    }
  }

  const maxScore = Math.max(primary.leadScore, ...duplicates.map((d) => d.leadScore));
  if (maxScore > primary.leadScore) mergeUpdates.leadScore = maxScore;

  if (!primary.isHotTarget && duplicates.some((d) => d.isHotTarget)) {
    mergeUpdates.isHotTarget = true;
  }
  if (!primary.doNotContact && duplicates.some((d) => d.doNotContact)) {
    mergeUpdates.doNotContact = true;
  }

  return { primary, duplicates, mergeUpdates };
}

export function canonicalPossiblePairKey(idA: string | number, idB: string | number): string {
  const a = String(idA).trim();
  const b = String(idB).trim();
  const numA = Number(a);
  const numB = Number(b);
  if (Number.isFinite(numA) && Number.isFinite(numB)) {
    return numA <= numB ? `possible-${numA}-${numB}` : `possible-${numB}-${numA}`;
  }
  return a <= b ? `possible-${a}-${b}` : `possible-${b}-${a}`;
}

function inferSuggestedMapsUnlinkSide(
  leadA: LeadDedupSnapshot,
  leadB: LeadDedupSnapshot,
  matchedFields: string[]
): 'leadA' | 'leadB' | null {
  const hasMaps = matchedFields.includes('google_maps_url') || matchedFields.includes('google_place_id');
  if (!hasMaps) return null;
  const mapsA = extractGoogleMapsIdentity(leadA.googleMapsUrl, leadA.googlePlaceId);
  const mapsB = extractGoogleMapsIdentity(leadB.googleMapsUrl, leadB.googlePlaceId);
  const slug = mapsA.placeSlug || mapsB.placeSlug;
  if (!slug) return null;

  const compatA = areBusinessNamesCompatible(leadA.businessName, slug);
  const compatB = areBusinessNamesCompatible(leadB.businessName, slug);
  const normA = normalizeBusinessNameCore(leadA.businessName);
  const normB = normalizeBusinessNameCore(leadB.businessName);
  const slugIncludesA = Boolean(normA && (slug.includes(normA) || normA.includes(slug)));
  const slugIncludesB = Boolean(normB && (slug.includes(normB) || normB.includes(slug)));

  const aMatches = compatA === 'exact' || compatA === 'similar' || slugIncludesA;
  const bMatches = compatB === 'exact' || compatB === 'similar' || slugIncludesB;

  if (bMatches && !aMatches) return 'leadA';
  if (aMatches && !bMatches) return 'leadB';
  return null;
}

export function buildDuplicateAuditReport(
  rawLeads: any[],
  options?: { dismissedPairKeys?: Set<string> }
): DuplicateAuditReport {
  const activeLeads = (rawLeads || []).filter((l) => l && !l.deletedAt);
  const n = activeLeads.length;
  const dismissedPairKeys = options?.dismissedPairKeys;

  // Union-Find for confirmed duplicates
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // Indexed bucketing for O(n) average performance even on thousands of leads
  const phoneBuckets = new Map<string, number[]>();
  const webBuckets = new Map<string, number[]>();
  const mapsBuckets = new Map<string, number[]>();
  const yelpBuckets = new Map<string, number[]>();
  const nameStreetBuckets = new Map<string, number[]>();
  const nameCityStateBuckets = new Map<string, number[]>();
  const nameCityBuckets = new Map<string, number[]>();
  const emailBuckets = new Map<string, number[]>();
  const leadIdBuckets = new Map<string, number[]>();
  const ccbBuckets = new Map<string, number[]>();

  const pushBucket = (map: Map<string, number[]>, key: string, idx: number) => {
    if (!key) return;
    const arr = map.get(key);
    if (arr) arr.push(idx);
    else map.set(key, [idx]);
  };

  for (let i = 0; i < n; i++) {
    const snap = extractLeadDedupSnapshot(activeLeads[i]);
    if (snap.leadId) pushBucket(leadIdBuckets, snap.leadId.toLowerCase(), i);

    const ccb = snap.ccbLicenseNumber.replace(/[^a-z0-9]/gi, '').toUpperCase();
    if (ccb.length >= 4) pushBucket(ccbBuckets, ccb, i);

    const p = normalizePhoneForDedup(snap.phone || snap.phoneE164);
    if (p.valid && p.key) pushBucket(phoneBuckets, p.key, i);

    const w = normalizeWebsiteForDedup(snap.website);
    if (w.valid && w.identityKey) pushBucket(webBuckets, w.identityKey, i);

    const m = extractGoogleMapsIdentity(snap.googleMapsUrl, snap.googlePlaceId);
    if (m.valid && m.profileKey) pushBucket(mapsBuckets, m.profileKey, i);

    const y = normalizeYelpUrlForDedup(snap.yelpUrl);
    if (y.valid && y.slugKey) pushBucket(yelpBuckets, y.slugKey, i);

    const em = normalizeEmailForDedup(snap.email);
    if (em) pushBucket(emailBuckets, em, i);

    const loc = normalizeLocationForDedup({
      address: snap.address,
      city: snap.city,
      state: snap.state,
      postalCode: snap.postalCode,
    });
    const coreName = normalizeBusinessNameCore(snap.businessName);
    if (coreName && loc.hasStreetAddress && loc.street) {
      pushBucket(nameStreetBuckets, `${coreName}|${loc.street}`, i);
    }
    if (coreName && loc.cityStateKey) {
      pushBucket(nameCityStateBuckets, `${coreName}|${loc.cityStateKey}`, i);
    }
    if (coreName && loc.cityKey) {
      pushBucket(nameCityBuckets, `${coreName}|${loc.cityKey}`, i);
    }
  }

  const candidatePairs = new Set<string>();
  const addBucketPairs = (buckets: Map<string, number[]>) => {
    for (const indices of buckets.values()) {
      if (indices.length < 2) continue;
      for (let a = 0; a < indices.length; a++) {
        for (let b = a + 1; b < indices.length; b++) {
          const i = indices[a];
          const j = indices[b];
          const key = i < j ? `${i}:${j}` : `${j}:${i}`;
          candidatePairs.add(key);
        }
      }
    }
  };

  addBucketPairs(leadIdBuckets);
  addBucketPairs(ccbBuckets);
  addBucketPairs(phoneBuckets);
  addBucketPairs(webBuckets);
  addBucketPairs(mapsBuckets);
  addBucketPairs(yelpBuckets);
  addBucketPairs(emailBuckets);
  addBucketPairs(nameStreetBuckets);
  addBucketPairs(nameCityStateBuckets);
  addBucketPairs(nameCityBuckets);

  const pairEvaluations = new Map<string, DuplicateMatchEvaluation>();
  const possiblePairsRaw: Array<{ i: number; j: number; eval: DuplicateMatchEvaluation }> = [];

  for (const key of candidatePairs) {
    const [iStr, jStr] = key.split(':');
    const i = Number(iStr);
    const j = Number(jStr);
    const evaluation = evaluateLeadDuplicatePair(activeLeads[i], activeLeads[j]);
    if (evaluation.classification === 'confirmed') {
      union(i, j);
      pairEvaluations.set(key, evaluation);
    } else if (evaluation.classification === 'possible') {
      possiblePairsRaw.push({ i, j, eval: evaluation });
    }
  }

  // Group confirmed connected components
  const groupsMap = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const arr = groupsMap.get(root);
    if (arr) arr.push(i);
    else groupsMap.set(root, [i]);
  }

  const confirmedDuplicateGroups: DuplicateGroupReportItem[] = [];
  let totalDuplicateRecordsToRemove = 0;

  for (const memberIndices of groupsMap.values()) {
    if (memberIndices.length < 2) continue;
    const memberRecords = memberIndices.map((idx) => activeLeads[idx]);
    const { primary, duplicates, mergeUpdates } = choosePrimaryAndMergePayload(memberRecords);

    // Collect reasons & matchedFields for each duplicate vs primary (or group)
    const groupReasons = new Set<string>();
    const groupFields = new Set<string>();

    const annotatedDuplicates = duplicates.map((dup) => {
      const directEval = evaluateLeadDuplicatePair(dup.rawRecord, primary.rawRecord);
      let reason = directEval.reason;
      let fields = directEval.matchedFields;
      if (!reason) {
        // Transitive match through another member of this component
        for (const other of memberRecords) {
          if (other === dup.rawRecord) continue;
          const relEval = evaluateLeadDuplicatePair(dup.rawRecord, other);
          if (relEval.classification === 'confirmed') {
            reason = relEval.reason;
            fields = relEval.matchedFields;
            break;
          }
        }
      }
      if (reason) groupReasons.add(reason);
      fields.forEach((f) => groupFields.add(f));
      return {
        ...dup,
        matchReason: reason || 'Confirmed duplicate record',
        matchedFields: fields,
      };
    });

    totalDuplicateRecordsToRemove += annotatedDuplicates.length;
    confirmedDuplicateGroups.push({
      groupKey: `dup-group-${primary.id ?? primary.leadId}`,
      primaryLead: primary,
      duplicateLeads: annotatedDuplicates,
      matchReasons: Array.from(groupReasons),
      matchedFields: Array.from(groupFields),
      mergedFieldsPreview: mergeUpdates,
    });
  }

  // Only list possible pairs if they aren't already merged into the same confirmed component and aren't dismissed
  const possibleDuplicatesForReview: PossibleDuplicatePairItem[] = [];
  for (const item of possiblePairsRaw) {
    if (find(item.i) === find(item.j)) continue;
    const leadA = extractLeadDedupSnapshot(activeLeads[item.i]);
    const leadB = extractLeadDedupSnapshot(activeLeads[item.j]);
    const pairKey = canonicalPossiblePairKey(leadA.serialNo, leadB.serialNo);
    if (dismissedPairKeys && dismissedPairKeys.has(pairKey)) continue;
    const suggestedMapsUnlinkSide = inferSuggestedMapsUnlinkSide(leadA, leadB, item.eval.matchedFields);
    possibleDuplicatesForReview.push({
      pairKey,
      leadA,
      leadB,
      reason: item.eval.reason,
      matchedFields: item.eval.matchedFields,
      confidence: item.eval.confidence,
      conflictKind: item.eval.conflictKind,
      suggestedMapsUnlinkSide,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    totalLeadsScanned: n,
    confirmedDuplicateGroupCount: confirmedDuplicateGroups.length,
    confirmedDuplicateGroups,
    totalDuplicateRecordsToRemove,
    uniqueLeadsRetained: n - totalDuplicateRecordsToRemove,
    possibleDuplicatesCount: possibleDuplicatesForReview.length,
    possibleDuplicatesForReview,
  };
}

export function computeLeadDedupKeys(leadInput: any): {
  normalizedPhone: string | null;
  normalizedDomain: string | null;
  normalizedNameCity: string | null;
} {
  const snap = extractLeadDedupSnapshot(leadInput);
  const p = normalizePhoneForDedup(snap.phone || snap.phoneE164);
  const w = normalizeWebsiteForDedup(snap.website);
  const coreName = normalizeBusinessNameCore(snap.businessName);
  const loc = normalizeLocationForDedup({
    address: snap.address,
    city: snap.city,
    state: snap.state,
    postalCode: snap.postalCode,
  });

  return {
    normalizedPhone: p.valid && p.key ? p.key : null,
    normalizedDomain: w.valid && w.identityKey ? w.identityKey : null,
    normalizedNameCity: coreName && loc.cityKey ? `${coreName}|${loc.cityKey}` : null,
  };
}

export function computeNonDestructiveEnrichment(
  existingInput: any,
  incomingInput: any
): Record<string, any> {
  const { mergeUpdates } = choosePrimaryAndMergePayload([existingInput, incomingInput]);
  // choosePrimaryAndMergePayload might sort incoming ahead if incoming has higher score;
  // here we strictly treat existingInput as primary so we NEVER replace existing populated fields.
  const exist = extractLeadDedupSnapshot(existingInput);
  const inc = extractLeadDedupSnapshot(incomingInput);
  const updates: Record<string, any> = {};

  if (
    (!isMeaningfulValue(exist.contactName) ||
      exist.contactName.toLowerCase() === exist.businessName.toLowerCase()) &&
    isMeaningfulValue(inc.contactName) &&
    inc.contactName.toLowerCase() !== inc.businessName.toLowerCase()
  ) {
    updates.contactName = inc.contactName;
  }

  if (!normalizePhoneForDedup(exist.phone || exist.phoneE164).valid) {
    const incPhone = normalizePhoneForDedup(inc.phone || inc.phoneE164);
    if (incPhone.valid) {
      updates.phone = inc.phone || incPhone.e164;
      updates.phoneE164 = inc.phoneE164 || incPhone.e164;
    }
  }
  if (!normalizeEmailForDedup(exist.email) && normalizeEmailForDedup(inc.email)) {
    updates.email = inc.email;
  }
  if (!normalizeWebsiteForDedup(exist.website).valid && normalizeWebsiteForDedup(inc.website).valid) {
    updates.website = inc.website;
  }
  if (!isMeaningfulValue(exist.yelpUrl) && isMeaningfulValue(inc.yelpUrl)) {
    updates.yelpUrl = inc.yelpUrl;
  }
  if (!isMeaningfulValue(exist.googlePlaceId) && isMeaningfulValue(inc.googlePlaceId)) {
    updates.googlePlaceId = inc.googlePlaceId;
  }

  const existMaps = extractGoogleMapsIdentity(exist.googleMapsUrl, exist.googlePlaceId);
  const incMaps = extractGoogleMapsIdentity(inc.googleMapsUrl, inc.googlePlaceId);
  if (!existMaps.valid && (incMaps.valid || (!isMeaningfulValue(exist.googleMapsUrl) && isMeaningfulValue(inc.googleMapsUrl)))) {
    if (inc.googleMapsUrl) updates.googleMapsUrl = inc.googleMapsUrl;
  }

  const existLoc = normalizeLocationForDedup({
    address: exist.address,
    city: exist.city,
    state: exist.state,
    postalCode: exist.postalCode,
  });
  const incLoc = normalizeLocationForDedup({
    address: inc.address,
    city: inc.city,
    state: inc.state,
    postalCode: inc.postalCode,
  });
  if (!existLoc.hasStreetAddress && incLoc.hasStreetAddress && inc.address) {
    updates.address = inc.address;
  } else if (!isMeaningfulValue(exist.address) && isMeaningfulValue(inc.address)) {
    updates.address = inc.address;
  }
  if (!isMeaningfulValue(exist.city) && isMeaningfulValue(inc.city)) {
    updates.city = inc.city;
  }
  if (!isMeaningfulValue(exist.state) && isMeaningfulValue(inc.state)) {
    updates.stateRegion = inc.state;
  }
  if (!isMeaningfulValue(exist.postalCode) && isMeaningfulValue(inc.postalCode)) {
    updates.postalCode = inc.postalCode;
  }
  if (!isMeaningfulValue(exist.ccbLicenseNumber) && isMeaningfulValue(inc.ccbLicenseNumber)) {
    updates.ccbLicenseNumber = inc.ccbLicenseNumber;
  }
  if (isGenericCategoryFallback(exist.niche) && !isGenericCategoryFallback(inc.niche)) {
    updates.niche = inc.niche;
  }
  if (isGenericCategoryFallback(exist.industry) && !isGenericCategoryFallback(inc.industry)) {
    updates.industry = inc.industry;
  }
  if (isGenericCategoryFallback(exist.serviceCategory) && !isGenericCategoryFallback(inc.serviceCategory)) {
    updates.serviceCategory = inc.serviceCategory;
  }
  if (!isMeaningfulValue(exist.opportunityAngle) && isMeaningfulValue(inc.opportunityAngle)) {
    updates.opportunityAngle = inc.opportunityAngle;
  }
  if (!isMeaningfulValue(exist.recommendedService) && isMeaningfulValue(inc.recommendedService)) {
    updates.recommendedService = inc.recommendedService;
  }

  // Keep pipeline stage non-regressive if choosePrimaryAndMergePayload detected higher stage on incoming
  if (mergeUpdates.leadStatus && getPipelineStageRank(mergeUpdates.leadStatus) > getPipelineStageRank(exist.leadStatus)) {
    updates.leadStatus = mergeUpdates.leadStatus;
  }

  return updates;
}


/**
 * Hash index so preview/import dedupe is O(n+m), never O(n*m) fuzzy scans.
 *
 * KEY COMPLETENESS CONTRACT: every pair evaluateLeadDuplicatePair can
 * classify confirmed/possible must share at least one key here, otherwise
 * the indexed matcher (preview) silently disagrees with the pairwise
 * matcher (import) — that was the 262-row preview/import gap on
 * 22 Dec 2026. In particular:
 *  - similar (not just exact-core) name + same street is confirmed, so the
 *    street alone is a key (bucket = same building, evaluate filters);
 *  - exact name treats a leading "the" as equal, so name keys carry both
 *    the core name and its the-stripped variant;
 *  - exact name + same postal5 (one city blank) is possible, so name+postal
 *    is a key alongside name+city;
 *  - phone and phoneE164 are checked independently, so both are keys;
 *  - an explicit place id and a maps URL carrying that place id must meet,
 *    so placeId is a key alongside the maps profile key.
 */
export interface DedupIndex { byKey: Map<string, any[]>; }
export function dedupKeysForLead(input: any): string[] {
  const s = extractLeadDedupSnapshot(input); const keys = new Set<string>();
  for (const rawPhone of [s.phone, s.phoneE164]) {
    const phone = normalizePhoneForDedup(rawPhone);
    if (phone.valid && phone.key) keys.add(`phone:${phone.key}`);
  }
  const email = normalizeEmailForDedup(s.email); if (email) keys.add(`email:${email}`);
  const web = normalizeWebsiteForDedup(s.website); if (web.valid && web.identityKey) keys.add(`web:${web.identityKey}`);
  const maps = extractGoogleMapsIdentity(s.googleMapsUrl, s.googlePlaceId);
  if (maps.profileKey) keys.add(`maps:${maps.profileKey}`);
  if (maps.placeId) keys.add(`placeid:${maps.placeId}`);
  const yelp = normalizeYelpUrlForDedup(s.yelpUrl); if (yelp.valid && yelp.slugKey) keys.add(`yelp:${yelp.slugKey}`);
  if (s.leadId) keys.add(`leadid:${s.leadId.toLowerCase()}`);
  const lic = s.ccbLicenseNumber.replace(/[^a-z0-9]/gi,'').toUpperCase(); if (lic.length>=4) keys.add(`lic:${lic}`);
  const core = normalizeBusinessNameCore(s.businessName);
  const nameVariants = new Set<string>();
  if (core) { nameVariants.add(core); const trimmed = core.replace(/^the\s+/, ''); if (trimmed) nameVariants.add(trimmed); }
  const loc = normalizeLocationForDedup({address:s.address,city:s.city,state:s.state,postalCode:s.postalCode});
  for (const name of nameVariants) {
    if (loc.city) keys.add(`namecity:${name}|${loc.city}`);
    if (loc.postal5) keys.add(`namepostal:${name}|${loc.postal5}`);
    if (loc.hasStreetAddress) keys.add(`namestreet:${name}|${loc.street}`);
    if (email) keys.add(`nameemail:${name}|${email}`);
  }
  if (loc.hasStreetAddress && loc.street) keys.add(`street:${loc.street}`);
  return [...keys];
}
export function buildDedupIndex(leads: any[]): DedupIndex {
  const idx: DedupIndex = { byKey: new Map() };
  for (const l of leads || []) addToDedupIndex(idx, l);
  return idx;
}
export function addToDedupIndex(idx: DedupIndex, lead: any): void {
  if (!lead || lead.deletedAt) return;
  for (const k of dedupKeysForLead(lead)) {
    const arr = idx.byKey.get(k); if (arr) { if (!arr.includes(lead)) arr.push(lead); } else idx.byKey.set(k,[lead]);
  }
}
export function findDuplicateMatchesIndexed(candidateInput: any, idx: DedupIndex): DuplicateCheckSummary {
  const seen = new Set<any>(); const candidates: any[] = [];
  for (const k of dedupKeysForLead(candidateInput)) for (const l of idx.byKey.get(k) || []) if (!seen.has(l)) { seen.add(l); candidates.push(l); }
  return findDuplicateMatches(candidateInput, candidates);
}

export interface ImportDedupeRowResult {
  rowIndex: number;
  outcome: 'new' | 'confirmed' | 'possible' | 'fatal';
  /** Confirmed row that would enrich (merge into) the matched lead. */
  merged: boolean;
  match: DuplicateCandidateMatch | null;
  isIntraBatch: boolean;
}
export interface ImportDedupeSimulation {
  rows: ImportDedupeRowResult[];
  newRowIndices: number[];
  confirmedRowIndices: number[];
  possibleRowIndices: number[];
  fatalRowIndices: number[];
  mergedRowIndices: number[];
  confirmedCount: number;
  possibleCount: number;
  fatalCount: number;
  mergedCount: number;
  missingContactCount: number;
  missingWebsiteCount: number;
  sampleDuplicates: Array<{
    rowIndex: number; classification: 'confirmed' | 'possible'; serialNo: string;
    isIntraBatch: boolean; existingLead: any; matchReason: string;
    matchedFields: string[]; similarity: number;
  }>;
}

function resolveImportBizName(row: any): string {
  return String(
    row?.business_name || row?.Business_Name || row?.['Business Name'] ||
    row?.businessName || row?.company_name || row?.companyName ||
    row?.['Company Name'] || row?.name || ''
  ).trim();
}

/**
 * The one shared preview/import dedupe rule. Simulates batchImportDbLeads
 * row by row against the existing pool: new rows join the pool, confirmed
 * rows are skipped or merged (enrichment applied to the matched record and
 * re-indexed, exactly as import updates it), possible rows are skipped
 * unless their global index is in allowPossibleIndices, nameless rows are
 * fatal. Preview counts therefore predict import counts:
 *   new = created, merged = merged, confirmed+possible = skipped,
 *   fatal = errors, and the four sum to the file row count.
 * priorCandidates are earlier file rows (chunked preview): they are
 * simulated first, uncounted, to rebuild the exact pool state.
 */
export function simulateImportDedupe(
  candidates: any[],
  existing: any[],
  opts: { offset?: number; priorCandidates?: any[]; allowPossibleIndices?: Set<number> } = {}
): ImportDedupeSimulation {
  const offset = opts.offset || 0;
  // Clone pool records: simulated enrichment must never mutate caller rows.
  const pool: any[] = (existing || []).filter((l) => l && !l.deletedAt).map((l) => ({ ...l }));
  const idx = buildDedupIndex(pool);

  const classify = (candidate: any, rowIndex: number, counted: boolean, out?: ImportDedupeSimulation) => {
    if (!resolveImportBizName(candidate)) {
      if (counted && out) { out.fatalCount++; out.fatalRowIndices.push(rowIndex); out.rows.push({ rowIndex, outcome: 'fatal', merged: false, match: null, isIntraBatch: false }); }
      return;
    }
    if (counted && out) {
      const snap = extractLeadDedupSnapshot(candidate);
      if (!snap.phone && !snap.email) out.missingContactCount++;
      if (!snap.website) out.missingWebsiteCount++;
    }
    const dup = findDuplicateMatchesIndexed(candidate, idx);
    const record = (outcome: ImportDedupeRowResult['outcome'], merged: boolean, match: DuplicateCandidateMatch | null) => {
      if (!counted || !out) return;
      const isIntraBatch = Boolean(match && (match.existingLead.rawRecord as any)?._isSessionRow);
      out.rows.push({ rowIndex, outcome, merged, match, isIntraBatch });
      if (outcome === 'new') out.newRowIndices.push(rowIndex);
      if (outcome === 'confirmed') { out.confirmedCount++; out.confirmedRowIndices.push(rowIndex); if (merged) { out.mergedCount++; out.mergedRowIndices.push(rowIndex); } }
      if (outcome === 'possible') { out.possibleCount++; out.possibleRowIndices.push(rowIndex); }
      if (match && out.sampleDuplicates.length < 100) {
        out.sampleDuplicates.push({
          rowIndex, classification: match.classification as 'confirmed' | 'possible',
          serialNo: match.serialNo, isIntraBatch,
          existingLead: match.existingLead.rawRecord || match.existingLead,
          matchReason: match.reason, matchedFields: match.matchedFields, similarity: match.confidence,
        });
      }
    };
    if (dup.hasConfirmedDuplicate && dup.confirmedMatch) {
      const matched = dup.confirmedMatch.existingLead.rawRecord;
      const enrichment = matched ? computeNonDestructiveEnrichment(matched, candidate) : {};
      const merged = Boolean(matched && Object.keys(enrichment).length > 0);
      if (merged) { Object.assign(matched, enrichment); addToDedupIndex(idx, matched); }
      record('confirmed', merged, dup.confirmedMatch);
      return;
    }
    if (dup.hasPossibleDuplicate && dup.possibleMatches.length > 0 && !opts.allowPossibleIndices?.has(rowIndex)) {
      record('possible', false, dup.possibleMatches[0]);
      return;
    }
    const sessionRow = { ...candidate, _isSessionRow: true };
    pool.push(sessionRow);
    addToDedupIndex(idx, sessionRow);
    record('new', false, null);
  };

  (opts.priorCandidates || []).forEach((c, i) => classify(c, i, false));
  const out: ImportDedupeSimulation = {
    rows: [], newRowIndices: [], confirmedRowIndices: [], possibleRowIndices: [],
    fatalRowIndices: [], mergedRowIndices: [], confirmedCount: 0, possibleCount: 0,
    fatalCount: 0, mergedCount: 0, missingContactCount: 0, missingWebsiteCount: 0,
    sampleDuplicates: [],
  };
  (candidates || []).forEach((c, i) => classify(c, offset + i, true, out));
  return out;
}
