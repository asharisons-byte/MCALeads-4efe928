// Shared Yelp URL validation, normalization, and alias resolution helpers

export const YELP_URL_PLACEHOLDER = 'https://www.yelp.com/biz/business-name-city';

export const YELP_URL_VALIDATION_ERROR =
  'Please enter a valid HTTPS Yelp business URL (e.g. https://www.yelp.com/biz/business-name-city).';

const EMPTY_YELP_TOKENS = new Set([
  '',
  'not provided',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  '-',
  '—',
]);

// Matches regional & canonical Yelp domains without allowing lookalike subdomains like yelp.evil.com
const YELP_HOSTNAME_REGEX =
  /^(?:[a-z0-9-]+\.)?yelp\.(?:com|ca|co\.uk|com\.au|de|fr|es|it|nl|jp|be|at|ch|ie|nz|sg|se|no|dk|fi|pt|pl|cz|tr|tw|hk|mx|br|ar|cl)$/i;

// Must be a Yelp business profile path (/biz/<slug>)
const YELP_BIZ_PATH_REGEX = /^\/biz\/[^/?#]+/i;

export const YELP_URL_ALIAS_KEYS = [
  'yelp_url',
  'yelpUrl',
  'Yelp URL',
  'Yelp_URL',
  'Yelp Url',
  'yelp url',
  'Yelp',
  'yelp',
] as const;

export function isEmptyYelpValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const trimmed = String(value).trim();
  return EMPTY_YELP_TOKENS.has(trimmed.toLowerCase());
}

export function isValidYelpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    if (!YELP_HOSTNAME_REGEX.test(hostname)) return false;
    if (!YELP_BIZ_PATH_REGEX.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

export interface YelpUrlValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

export function validateYelpUrl(value: unknown): YelpUrlValidationResult {
  if (isEmptyYelpValue(value)) {
    return { valid: true, normalized: undefined };
  }

  const trimmed = String(value).trim();
  if (!isValidYelpUrl(trimmed)) {
    return { valid: false, error: YELP_URL_VALIDATION_ERROR };
  }

  return { valid: true, normalized: trimmed };
}

export function hasYelpUrlField(obj: Record<string, any> | null | undefined): boolean {
  if (!obj || typeof obj !== 'object') return false;
  return YELP_URL_ALIAS_KEYS.some((key) => Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined);
}

export function resolveYelpUrlAlias(obj: Record<string, any> | null | undefined): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of YELP_URL_ALIAS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      return obj[key];
    }
  }
  return undefined;
}

/**
 * Rewrites yelp.com (and subdomains such as www.yelp.com / m.yelp.com)
 * to https://www.yelp.co.uk/ so links open smoothly where yelp.com is blocked.
 */
export function toAccessibleYelpHref(url: string): string {
  const trimmed = String(url || '').trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === 'yelp.com' || host.endsWith('.yelp.com')) {
      parsed.protocol = 'https:';
      parsed.hostname = 'www.yelp.co.uk';
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}
