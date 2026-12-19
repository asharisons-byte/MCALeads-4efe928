/**
 * Minimal Stripe API client over fetch (Sprint 3, MCA-027).
 *
 * No Stripe SDK dependency and no card data ever touches this app:
 * checkout and the customer portal are Stripe-hosted pages, we only
 * create sessions and consume signed webhooks.
 *
 * Fail-closed configuration: without STRIPE_SECRET_KEY every billing
 * write reports unconfigured (503 at the route). Test-mode only by
 * default — a live key (sk_live_/rk_live_) is refused unless the
 * operator explicitly sets BILLING_ALLOW_LIVE_STRIPE=true, so a key
 * pasted into the wrong environment cannot start taking real money.
 */
import crypto from 'node:crypto';

export type StripeMode = 'test' | 'live' | 'unconfigured' | 'blocked-live-key';

export interface StripeConfig {
  secretKey: string | null;
  webhookSecret: string | null;
  mode: StripeMode;
  /** Human/machine readable reason when mode blocks API calls. */
  blockedReason: string | null;
}

export function getStripeConfig(env: NodeJS.ProcessEnv = process.env): StripeConfig {
  const secretKey = env.STRIPE_SECRET_KEY?.trim() || null;
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || null;
  if (!secretKey) {
    return { secretKey: null, webhookSecret, mode: 'unconfigured', blockedReason: 'STRIPE_SECRET_KEY is not configured' };
  }
  const isLive = /^(sk|rk)_live_/.test(secretKey);
  const isTest = /^(sk|rk)_test_/.test(secretKey);
  if (!isLive && !isTest) {
    return {
      secretKey: null,
      webhookSecret,
      mode: 'unconfigured',
      blockedReason: 'STRIPE_SECRET_KEY does not look like a Stripe secret/restricted key (sk_test_/sk_live_)',
    };
  }
  if (isLive && env.BILLING_ALLOW_LIVE_STRIPE?.trim().toLowerCase() !== 'true') {
    return {
      secretKey: null,
      webhookSecret,
      mode: 'blocked-live-key',
      blockedReason:
        'Live Stripe key refused: billing is test-mode only until BILLING_ALLOW_LIVE_STRIPE=true is set deliberately',
    };
  }
  return { secretKey, webhookSecret, mode: isLive ? 'live' : 'test', blockedReason: null };
}

export class StripeApiError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type FetchImpl = typeof fetch;

/** Stripe expects application/x-www-form-urlencoded with bracket nesting. */
export function encodeStripeForm(params: Record<string, unknown>, prefix = ''): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item && typeof item === 'object') {
          pairs.push(encodeStripeForm(item as Record<string, unknown>, `${name}[${i}]`));
        } else if (item !== undefined && item !== null) {
          pairs.push(`${encodeURIComponent(`${name}[${i}]`)}=${encodeURIComponent(String(item))}`);
        }
      });
    } else if (typeof value === 'object') {
      pairs.push(encodeStripeForm(value as Record<string, unknown>, name));
    } else {
      pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
    }
  }
  return pairs.filter(Boolean).join('&');
}

async function stripeRequest(
  config: StripeConfig,
  method: 'GET' | 'POST',
  path: string,
  params: Record<string, unknown> = {},
  opts: { fetchImpl?: FetchImpl; idempotencyKey?: string } = {}
): Promise<any> {
  if (!config.secretKey) {
    throw new StripeApiError(503, config.blockedReason || 'Stripe is not configured', 'STRIPE_NOT_CONFIGURED');
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.secretKey}`,
    'Stripe-Version': '2024-06-20',
  };
  let body: string | undefined;
  if (method === 'POST') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = encodeStripeForm(params);
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  }
  const res = await fetchImpl(`https://api.stripe.com${path}`, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const message = json?.error?.message || `Stripe API error (HTTP ${res.status})`;
    throw new StripeApiError(res.status, message, json?.error?.code || null);
  }
  return json;
}

export interface CheckoutSessionResult {
  id: string;
  url: string;
  customerId: string | null;
  subscriptionId: string | null;
}

export async function createCheckoutSession(
  config: StripeConfig,
  params: {
    organizationId: number;
    planId: string;
    priceId: string;
    customerId?: string | null;
    customerEmail?: string | null;
    successUrl: string;
    cancelUrl: string;
    trialDays?: number;
    idempotencyKey?: string;
  },
  opts: { fetchImpl?: FetchImpl } = {}
): Promise<CheckoutSessionResult> {
  const metadata = {
    organization_id: String(params.organizationId),
    plan_id: params.planId,
    source: 'mca-leads-suite',
  };
  const session = await stripeRequest(
    config,
    'POST',
    '/v1/checkout/sessions',
    {
      mode: 'subscription',
      line_items: [{ price: params.priceId, quantity: 1 }],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      client_reference_id: String(params.organizationId),
      metadata,
      subscription_data: {
        metadata,
        ...(params.trialDays && params.trialDays > 0
          ? { trial_period_days: params.trialDays }
          : {}),
      },
      ...(params.customerId
        ? { customer: params.customerId }
        : params.customerEmail
          ? { customer_email: params.customerEmail }
          : {}),
    },
    { fetchImpl: opts.fetchImpl, idempotencyKey: params.idempotencyKey }
  );
  return {
    id: session.id,
    url: session.url,
    customerId: typeof session.customer === 'string' ? session.customer : null,
    subscriptionId: typeof session.subscription === 'string' ? session.subscription : null,
  };
}

export async function createPortalSession(
  config: StripeConfig,
  params: { customerId: string; returnUrl: string },
  opts: { fetchImpl?: FetchImpl } = {}
): Promise<{ id: string; url: string }> {
  const session = await stripeRequest(
    config,
    'POST',
    '/v1/billing_portal/sessions',
    { customer: params.customerId, return_url: params.returnUrl },
    { fetchImpl: opts.fetchImpl }
  );
  return { id: session.id, url: session.url };
}

export async function retrieveSubscription(
  config: StripeConfig,
  subscriptionId: string,
  opts: { fetchImpl?: FetchImpl } = {}
): Promise<any> {
  return stripeRequest(config, 'GET', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {}, opts);
}

// ---------- Webhook signature verification ----------

export interface StripeSignatureResult {
  valid: boolean;
  reason: string | null;
}

/**
 * Verify a Stripe-Signature header: HMAC-SHA256 over
 * `${timestamp}.${rawBody}` with the webhook signing secret, compared
 * timing-safely against every v1 signature in the header (Stripe sends
 * several during secret rotation). Timestamps outside the tolerance
 * window are rejected to bound replay.
 */
export function verifyStripeSignature(params: {
  rawBody: Buffer | string;
  signatureHeader: string | null | undefined;
  webhookSecret: string | null | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): StripeSignatureResult {
  const { rawBody, signatureHeader, webhookSecret } = params;
  if (!webhookSecret) return { valid: false, reason: 'STRIPE_WEBHOOK_SECRET is not configured' };
  if (!signatureHeader) return { valid: false, reason: 'Missing Stripe-Signature header' };

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = Number(value);
    else if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !Number.isFinite(timestamp)) {
    return { valid: false, reason: 'Stripe-Signature header has no valid timestamp' };
  }
  if (signatures.length === 0) {
    return { valid: false, reason: 'Stripe-Signature header has no v1 signature' };
  }
  const tolerance = params.toleranceSeconds ?? 300;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) {
    return { valid: false, reason: 'Stripe-Signature timestamp outside tolerance window' };
  }

  const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), payload]);
  const expected = crypto.createHmac('sha256', webhookSecret).update(signedPayload).digest();

  for (const signature of signatures) {
    let provided: Buffer;
    try {
      provided = Buffer.from(signature, 'hex');
    } catch {
      continue;
    }
    if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
      return { valid: true, reason: null };
    }
  }
  return { valid: false, reason: 'Stripe-Signature verification failed' };
}
