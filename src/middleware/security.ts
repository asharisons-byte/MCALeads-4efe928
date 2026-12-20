import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Sprint 1 P0 (MCA-007): security headers + rate limiting.
 * No new dependencies: fixed-window in-memory limiter.
 * NOTE: on serverless (Vercel) counters are per-instance, so limits are
 * abuse dampers, not hard global quotas. A shared store (Redis/Upstash)
 * is the follow-up for hard cost caps.
 */

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://apis.google.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  "frame-src https://accounts.google.com https://*.firebaseapp.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

export const APP_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY.replace(
  "frame-ancestors 'self'",
  "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com"
);

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  const path = req.path || req.originalUrl || '';
  const isApiOrWebhook =
    path === '/api' ||
    path.startsWith('/api/') ||
    path === '/webhooks' ||
    path.startsWith('/webhooks/');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isApiOrWebhook) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=(), usb=()');
  res.setHeader(
    'Content-Security-Policy',
    isApiOrWebhook ? CONTENT_SECURITY_POLICY : APP_CONTENT_SECURITY_POLICY
  );
  res.removeHeader('X-Powered-By');
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '');
  if (proto === 'https' || process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  /** Bucket name included in the 429 body/logs. */
  name: string;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export function rateLimitKey(req: Request): string {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ') && auth.length > 16) {
    // Approximate per-user limiting before auth middleware runs,
    // without storing the token itself.
    const digest = crypto.createHash('sha256').update(auth).digest('hex').slice(0, 16);
    return `${ip}:${digest}`;
  }
  return ip;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = `${options.name}:${rateLimitKey(req)}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
      // Opportunistic cleanup so the map cannot grow unbounded.
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
      }
    }
    bucket.count += 1;
    res.setHeader('X-RateLimit-Limit', String(options.max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.max - bucket.count)));
    if (bucket.count > options.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'rate_limited',
          bucket: options.name,
          path: req.path,
          retryAfterSeconds,
        })
      );
      res.status(429).json({
        success: false,
        error: `Too many requests (${options.name}). Please retry in ${retryAfterSeconds} seconds.`,
        code: 'RATE_LIMITED',
        retryAfterSeconds,
      });
      return;
    }
    next();
  };
}

interface RouteLimit extends RateLimitOptions {
  test: (method: string, path: string) => boolean;
}

const ROUTE_LIMITS: RouteLimit[] = [
  {
    name: 'auth-invite',
    windowMs: 15 * 60 * 1000,
    max: 30,
    test: (_m, p) => p.startsWith('/api/users/invite') || p.startsWith('/api/db/users/invite'),
  },
  {
    name: 'onboarding-signup',
    windowMs: 15 * 60 * 1000,
    max: 20,
    test: (m, p) => m === 'POST' && p === '/api/onboarding/signup',
  },
  {
    name: 'sms-send',
    windowMs: 60 * 1000,
    max: 120,
    test: (m, p) => m === 'POST' && (p === '/api/sms/send' || /^\/api\/leads\/[^/]+\/sms$/.test(p)),
  },
  {
    name: 'ai-call-start',
    windowMs: 60 * 1000,
    max: 30,
    test: (m, p) => m === 'POST' && p === '/api/ai-calls/start',
  },
  {
    name: 'ai-endpoints',
    windowMs: 60 * 1000,
    max: 120,
    test: (m, p) =>
      m === 'POST' &&
      (p.startsWith('/api/ai/') || p.startsWith('/api/ai-workforce/') || p === '/api/sms/analyzer/run'),
  },
  {
    name: 'ai-cost-attribution-mutations',
    windowMs: 60 * 1000,
    max: 60,
    test: (m, p) =>
      m !== 'GET' &&
      (p.startsWith('/api/ai-cost/') || p.startsWith('/api/attribution/')),
  },
  {
    // Public API: coarse per-IP/Bearer damper in front of the
    // per-credential limiter in publicApiService.
    name: 'public-api',
    windowMs: 60 * 1000,
    max: 600,
    test: (_m, p) => p.startsWith('/api/v1/'),
  },
  {
    name: 'public-api-management-mutations',
    windowMs: 60 * 1000,
    max: 60,
    test: (m, p) =>
      m !== 'GET' &&
      (p.startsWith('/api/integrations/api/') || p.startsWith('/api/integrations/connectors/')),
  },
  {
    // Portal magic-link acceptance: brute-force damper (tokens are
    // 256-bit random + hashed at rest; this is defence in depth).
    name: 'portal-accept-invite',
    windowMs: 15 * 60 * 1000,
    max: 30,
    test: (m, p) => m === 'POST' && p === '/api/portal/accept-invite',
  },
  {
    name: 'portal-support-mutations',
    windowMs: 60 * 1000,
    max: 60,
    test: (m, p) =>
      m !== 'GET' &&
      (p.startsWith('/api/portal-admin/') ||
        p.startsWith('/api/portal/') ||
        p.startsWith('/api/support/')),
  },
  {
    // Sprint 7 batch B: MFA verify / SSO start brute-force damper
    // (route-level limiters also apply; this is defence in depth).
    name: 'security-mfa-sso',
    windowMs: 15 * 60 * 1000,
    max: 60,
    test: (m, p) =>
      m === 'POST' &&
      (p.startsWith('/api/security/mfa/') || p.startsWith('/api/security/sso/')),
  },
  {
    name: 'security-compliance-mutations',
    windowMs: 60 * 1000,
    max: 120,
    test: (m, p) =>
      m !== 'GET' && (p.startsWith('/api/security/') || p.startsWith('/api/compliance/')),
  },
  {
    name: 'import',
    windowMs: 10 * 60 * 1000,
    max: 30,
    test: (m, p) =>
      m === 'POST' &&
      (p.startsWith('/api/import/') || p === '/api/leads/batch-import' || p === '/api/leads/bulk'),
  },
];

const routeLimiters = ROUTE_LIMITS.map((limit) => ({ limit, handler: createRateLimiter(limit) }));

/** Applies the first matching route limit; unmatched routes pass through. */
export function routeRateLimits(req: Request, res: Response, next: NextFunction): void {
  const path = req.path || '';
  for (const { limit, handler } of routeLimiters) {
    if (limit.test(req.method, path)) {
      handler(req, res, next);
      return;
    }
  }
  next();
}
