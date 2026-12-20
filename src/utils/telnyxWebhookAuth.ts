import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEFAULT_MAX_SKEW_SEC = 300; // 5-minute replay tolerance

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export interface TelnyxWebhookVerifyResult {
  valid: boolean;
  reason?: string;
  statusCode?: number;
}

/**
 * Parses a Telnyx Ed25519 public key from either:
 * - Standard 44-char base64 string (32-byte raw Ed25519 key from Telnyx Portal)
 * - 64-char hex string
 * - PEM SPKI string ("-----BEGIN PUBLIC KEY-----...")
 */
export function parseTelnyxPublicKey(rawKey?: string | null): crypto.KeyObject | null {
  const trimmed = String(rawKey || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!trimmed) return null;

  try {
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      const keyObj = crypto.createPublicKey({ key: trimmed, format: 'pem', type: 'spki' });
      return keyObj.asymmetricKeyType === 'ed25519' ? keyObj : null;
    }

    let rawBytes: Buffer;
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      rawBytes = Buffer.from(trimmed, 'hex');
    } else {
      rawBytes = Buffer.from(trimmed, 'base64');
    }

    if (rawBytes.length !== 32) {
      return null;
    }

    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]);
    return crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

export function getConfiguredTelnyxPublicKey(): string {
  return String(
    process.env.TELNYX_PUBLIC_KEY || process.env.TELNYX_WEBHOOK_PUBLIC_KEY || ''
  ).trim();
}

export function verifyTelnyxWebhookSignature(params: {
  rawBody: Buffer | string;
  signatureHeader?: string | string[] | null;
  timestampHeader?: string | string[] | null;
  publicKey?: string | null;
  nowSec?: number;
  maxSkewSec?: number;
}): TelnyxWebhookVerifyResult {
  const configuredKey = params.publicKey ?? getConfiguredTelnyxPublicKey();
  if (!configuredKey) {
    return {
      valid: false,
      statusCode: 503,
      reason: 'Telnyx webhook public key is not configured (TELNYX_PUBLIC_KEY)',
    };
  }

  const keyObj = parseTelnyxPublicKey(configuredKey);
  if (!keyObj) {
    return {
      valid: false,
      statusCode: 503,
      reason: 'Configured TELNYX_PUBLIC_KEY is malformed',
    };
  }

  const sigRaw = Array.isArray(params.signatureHeader)
    ? params.signatureHeader[0]
    : params.signatureHeader;
  const tsRaw = Array.isArray(params.timestampHeader)
    ? params.timestampHeader[0]
    : params.timestampHeader;

  const signature = String(sigRaw || '').trim();
  const timestamp = String(tsRaw || '').trim();
  if (!signature || !timestamp) {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Missing Telnyx Ed25519 signature or timestamp headers',
    };
  }

  if (!/^\d+$/.test(timestamp)) {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Invalid Telnyx webhook timestamp header',
    };
  }

  const tsSec = Number(timestamp);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSec ?? DEFAULT_MAX_SKEW_SEC;
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkew) {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Telnyx webhook timestamp outside replay tolerance window',
    };
  }

  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(signature, 'base64');
  } catch {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Malformed Telnyx Ed25519 signature encoding',
    };
  }

  if (sigBuf.length !== 64) {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Invalid Telnyx Ed25519 signature length',
    };
  }

  const bodyBuf = Buffer.isBuffer(params.rawBody)
    ? params.rawBody
    : Buffer.from(String(params.rawBody ?? ''), 'utf8');
  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}|`, 'utf8'),
    bodyBuf,
  ]);

  try {
    const verified = crypto.verify(null, signedPayload, keyObj, sigBuf);
    if (!verified) {
      return {
        valid: false,
        statusCode: 401,
        reason: 'Telnyx Ed25519 signature verification failed',
      };
    }
    return { valid: true };
  } catch {
    return {
      valid: false,
      statusCode: 401,
      reason: 'Telnyx Ed25519 signature verification failed',
    };
  }
}

export function requireTelnyxWebhookSignature(
  req: RawBodyRequest,
  res: Response,
  next: NextFunction
): void {
  const rawBody =
    req.rawBody && Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : typeof req.body === 'string'
      ? Buffer.from(req.body, 'utf8')
      : Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

  const result = verifyTelnyxWebhookSignature({
    rawBody,
    signatureHeader: req.headers['telnyx-signature-ed25519'],
    timestampHeader: req.headers['telnyx-timestamp'],
  });

  if (!result.valid) {
    // Inbound SMS/voice silently vanishing is undiagnosable without
    // this: Telnyx retries then drops, user sees nothing in system.
    console.warn(
      `[Telnyx Webhook] rejected ${req.method} ${req.path} status=${result.statusCode || 401} reason=${result.reason}`
    );
    res.status(result.statusCode || 401).json({
      error: result.statusCode === 503 ? 'Webhook verification not configured' : 'Unauthorized webhook signature',
      details: result.reason,
    });
    return;
  }

  next();
}

/**
 * Helper for automated tests to sign synthetic Telnyx webhooks with a generated Ed25519 keypair.
 */
export function generateTelnyxWebhookTestKeyPair(): {
  publicKeyBase64: string;
  privateKey: crypto.KeyObject;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const rawPublic = spkiDer.subarray(spkiDer.length - 32);
  return {
    publicKeyBase64: rawPublic.toString('base64'),
    privateKey,
  };
}

export function signTelnyxWebhookForTest(
  rawBody: string | Buffer,
  privateKey: crypto.KeyObject,
  timestampSec: number = Math.floor(Date.now() / 1000)
): { 'telnyx-signature-ed25519': string; 'telnyx-timestamp': string } {
  const ts = String(timestampSec);
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const signedPayload = Buffer.concat([Buffer.from(`${ts}|`, 'utf8'), bodyBuf]);
  const sig = crypto.sign(null, signedPayload, privateKey).toString('base64');
  return {
    'telnyx-signature-ed25519': sig,
    'telnyx-timestamp': ts,
  };
}
