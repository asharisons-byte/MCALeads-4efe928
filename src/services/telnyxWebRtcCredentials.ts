import { createHash } from 'crypto';
import {
  DEPRECATED_TELNYX,
  getAuthoritativeConnectionId,
  getAuthoritativeFromNumber,
  getAuthoritativeSipUsername,
  getAuthoritativeWebRtcToken,
} from '../config/telnyxConfig.js';

export interface ResolveWebRtcCredentialsParams {
  apiKey?: string;
  preferredConnectionId?: string;
  preferredSipUsername?: string;
  callerNumber?: string;
  explicitLoginToken?: string;
  fetchImpl?: typeof fetch;
  userUid?: string;
}

export interface ResolvedWebRtcCredentials {
  ok: boolean;
  authMethod: 'login_token' | 'none';
  loginToken?: string;
  sipUsername: string;
  callerNumber: string;
  connectionId: string;
  tokenAvailable: boolean;
  autoResolved: boolean;
  diagnosticMessage?: string;
}

interface WebRtcCacheEntry {
  loginToken?: string;
  connectionId: string;
  sipUsername: string;
  autoResolved: boolean;
  tokenDisabledUntil?: number;
  expiresAt: number;
  lastDiagnostic?: string;
}

const TOKEN_CACHE_BUFFER_MS = 10 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const NEGATIVE_COOLDOWN_MS = 10 * 60 * 1000;

const webRtcCacheByKey = new Map<string, WebRtcCacheEntry>();

export function clearTelnyxWebRtcCredentialCache(): void {
  webRtcCacheByKey.clear();
}

function buildCacheKey(
  apiKey: string,
  preferredConnectionId: string,
  preferredSipUsername: string,
  userUid?: string
): string {
  return createHash('sha256')
    .update(`${apiKey}|${preferredConnectionId}|${preferredSipUsername}|${userUid || 'shared'}`)
    .digest('hex');
}

function parseJwtExpiryMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(base64, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // ignore malformed JWT payload
  }
  return null;
}

async function safeParseJson(res: Response): Promise<{ json: any; text: string }> {
  const text = await res.text().catch(() => '');
  if (!text) return { json: {}, text: '' };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: {}, text };
  }
}

function sanitizeDiagnostic(message: string): string {
  return message
    .replace(/KEY[a-zA-Z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 240);
}

function formatTelnyxErrorDetail(status: number, data: any): string {
  const first = Array.isArray(data?.errors) ? data.errors[0] : undefined;
  const detail = first?.detail || first?.title;
  if (detail) return sanitizeDiagnostic(`${detail} (HTTP ${status})`);
  return `Provider returned HTTP ${status}`;
}

async function mintTokenForConnectionId(
  apiKey: string,
  connectionId: string,
  fetchFn: typeof fetch
): Promise<
  | { ok: true; loginToken: string; connectionId: string }
  | { ok: false; status: number; detail: string; recoverableConnectionError: boolean }
> {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const credRes = await fetchFn('https://api.telnyx.com/v2/telephony_credentials', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      connection_id: connectionId,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }),
  });

  if (!credRes.ok) {
    const parsed = await safeParseJson(credRes);
    const detail = formatTelnyxErrorDetail(credRes.status, parsed.json);
    const recoverableConnectionError =
      credRes.status === 401 ||
      credRes.status === 403 ||
      credRes.status === 404 ||
      credRes.status === 422 ||
      /connection_id|not found|invalid/i.test(detail);
    return {
      ok: false,
      status: credRes.status,
      detail,
      recoverableConnectionError,
    };
  }

  const credParsed = await safeParseJson(credRes);
  const credId = credParsed.json?.data?.id;
  if (!credId) {
    return {
      ok: false,
      status: 502,
      detail: 'Telephony credential creation did not return an ID',
      recoverableConnectionError: false,
    };
  }

  const tokenRes = await fetchFn(
    `https://api.telnyx.com/v2/telephony_credentials/${encodeURIComponent(String(credId))}/token`,
    {
      method: 'POST',
      headers,
    }
  );

  if (!tokenRes.ok) {
    const parsed = await safeParseJson(tokenRes);
    return {
      ok: false,
      status: tokenRes.status,
      detail: formatTelnyxErrorDetail(tokenRes.status, parsed.json),
      recoverableConnectionError: false,
    };
  }

  const tokenText = (await tokenRes.text().catch(() => '')).replace(/^"|"$/g, '').trim();
  if (!tokenText) {
    return {
      ok: false,
      status: 502,
      detail: 'Telephony provider returned an empty login token',
      recoverableConnectionError: false,
    };
  }

  return {
    ok: true,
    loginToken: tokenText,
    connectionId,
  };
}

interface TelnyxCredentialConnection {
  id?: string;
  connection_name?: string;
  user_name?: string;
  active?: boolean;
}

interface TelnyxExistingCredential {
  id?: string;
  connection_id?: string;
  sip_username?: string;
  expired?: boolean;
  expires_at?: string;
}

async function discoverCredentialConnectionsAndExisting(
  apiKey: string,
  preferredSipUsername: string,
  fetchFn: typeof fetch
): Promise<{
  connections: TelnyxCredentialConnection[];
  existingCredentials: TelnyxExistingCredential[];
}> {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  const [connRes, credRes] = await Promise.all([
    fetchFn('https://api.telnyx.com/v2/credential_connections?page[size]=25', { headers }).catch(
      () => null
    ),
    fetchFn('https://api.telnyx.com/v2/telephony_credentials?page[size]=25', { headers }).catch(
      () => null
    ),
  ]);

  let connections: TelnyxCredentialConnection[] = [];
  if (connRes && connRes.ok) {
    const parsed = await safeParseJson(connRes);
    if (Array.isArray(parsed.json?.data)) {
      connections = parsed.json.data.filter((c: any) => Boolean(c?.id));
    }
  }

  const scoreConnection = (c: TelnyxCredentialConnection): number => {
    let score = 0;
    const id = String(c.id || '');
    const name = String(c.connection_name || '').toLowerCase();
    const user = String(c.user_name || '').toLowerCase();
    if (!DEPRECATED_TELNYX.OLD_CONNECTIONS.includes(id as any)) score += 20;
    if (c.active !== false) score += 10;
    if (preferredSipUsername && user === preferredSipUsername.toLowerCase()) score += 50;
    if (name.includes('webrtc')) score += 15;
    if (name.includes('mca')) score += 5;
    return score;
  };

  connections.sort((a, b) => scoreConnection(b) - scoreConnection(a));

  const ownedConnectionIds = new Set(connections.map((c) => String(c.id)));
  let existingCredentials: TelnyxExistingCredential[] = [];
  if (credRes && credRes.ok) {
    const parsed = await safeParseJson(credRes);
    if (Array.isArray(parsed.json?.data)) {
      const now = Date.now();
      existingCredentials = parsed.json.data.filter((cred: any) => {
        if (!cred?.id || cred.expired) return false;
        if (
          ownedConnectionIds.size > 0 &&
          cred.connection_id &&
          !ownedConnectionIds.has(String(cred.connection_id))
        ) {
          return false;
        }
        if (cred.expires_at) {
          const exp = new Date(cred.expires_at).getTime();
          if (Number.isFinite(exp) && exp <= now + 5 * 60_000) return false;
        }
        return true;
      });
    }
  }

  return { connections, existingCredentials };
}

/**
 * Resolves a short-lived WebRTC JWT login_token for an authenticated CRM user.
 * Permanent SIP passwords are never resolved or returned.
 */
export async function resolveTelnyxWebRtcCredentials(
  params: ResolveWebRtcCredentialsParams
): Promise<ResolvedWebRtcCredentials> {
  const fetchFn = params.fetchImpl || fetch;
  const preferredConnectionId = params.preferredConnectionId || getAuthoritativeConnectionId();
  const preferredSipUsername = params.preferredSipUsername || getAuthoritativeSipUsername();
  const callerNumber = params.callerNumber || getAuthoritativeFromNumber();
  const explicitLoginToken = params.explicitLoginToken ?? getAuthoritativeWebRtcToken();

  if (explicitLoginToken) {
    return {
      ok: true,
      authMethod: 'login_token',
      loginToken: explicitLoginToken,
      sipUsername: preferredSipUsername,
      callerNumber,
      connectionId: preferredConnectionId,
      tokenAvailable: true,
      autoResolved: false,
    };
  }

  const apiKey = params.apiKey?.trim();
  let loginToken: string | undefined;
  let activeConnectionId = preferredConnectionId;
  let activeSipUsername = preferredSipUsername;
  let autoResolved = false;
  let diagnosticMessage: string | undefined;

  if (apiKey) {
    const cacheKey = buildCacheKey(
      apiKey,
      preferredConnectionId,
      preferredSipUsername,
      params.userUid
    );
    const now = Date.now();
    const cached = webRtcCacheByKey.get(cacheKey);

    if (cached && cached.loginToken && now < cached.expiresAt - TOKEN_CACHE_BUFFER_MS) {
      return {
        ok: true,
        authMethod: 'login_token',
        loginToken: cached.loginToken,
        sipUsername: cached.sipUsername,
        callerNumber,
        connectionId: cached.connectionId,
        tokenAvailable: true,
        autoResolved: cached.autoResolved,
      };
    }

    if (cached && cached.tokenDisabledUntil && now < cached.tokenDisabledUntil) {
      diagnosticMessage = cached.lastDiagnostic;
    } else {
      try {
        const primaryAttempt = await mintTokenForConnectionId(
          apiKey,
          preferredConnectionId,
          fetchFn
        );

        if (primaryAttempt.ok) {
          loginToken = primaryAttempt.loginToken;
          const jwtExp = parseJwtExpiryMs(loginToken);
          webRtcCacheByKey.set(cacheKey, {
            loginToken,
            connectionId: preferredConnectionId,
            sipUsername: preferredSipUsername,
            autoResolved: false,
            expiresAt: jwtExp || now + DEFAULT_TOKEN_TTL_MS,
          });
        } else {
          const primaryFailure = primaryAttempt as Extract<typeof primaryAttempt, { ok: false }>;
          if (primaryFailure.recoverableConnectionError) {
            const discovered = await discoverCredentialConnectionsAndExisting(
              apiKey,
              preferredSipUsername,
              fetchFn
            );

            for (const conn of discovered.connections) {
              const candidateId = String(conn.id || '').trim();
              if (!candidateId || candidateId === preferredConnectionId) continue;

              const attempt = await mintTokenForConnectionId(apiKey, candidateId, fetchFn);
              if (attempt.ok) {
                loginToken = attempt.loginToken;
                activeConnectionId = candidateId;
                activeSipUsername = conn.user_name?.trim() || preferredSipUsername;
                autoResolved = true;
                const jwtExp = parseJwtExpiryMs(loginToken);
                webRtcCacheByKey.set(cacheKey, {
                  loginToken,
                  connectionId: activeConnectionId,
                  sipUsername: activeSipUsername,
                  autoResolved: true,
                  expiresAt: jwtExp || now + DEFAULT_TOKEN_TTL_MS,
                });
                console.log(
                  `[TOKEN] Auto-resolved WebRTC credential connection ${activeConnectionId} for user=${params.userUid || 'unknown'}`
                );
                break;
              }
            }

            if (!loginToken && discovered.existingCredentials.length > 0) {
              for (const existing of discovered.existingCredentials) {
                if (!existing.id) continue;
                const tokenRes = await fetchFn(
                  `https://api.telnyx.com/v2/telephony_credentials/${encodeURIComponent(String(existing.id))}/token`,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${apiKey}`,
                      'Content-Type': 'application/json',
                    },
                  }
                ).catch(() => null);

                if (tokenRes && tokenRes.ok) {
                  const tokenText = (await tokenRes.text().catch(() => ''))
                    .replace(/^"|"$/g, '')
                    .trim();
                  if (tokenText) {
                    loginToken = tokenText;
                    activeConnectionId = existing.connection_id?.trim() || preferredConnectionId;
                    activeSipUsername = existing.sip_username?.trim() || preferredSipUsername;
                    autoResolved = activeConnectionId !== preferredConnectionId;
                    const jwtExp = parseJwtExpiryMs(loginToken);
                    webRtcCacheByKey.set(cacheKey, {
                      loginToken,
                      connectionId: activeConnectionId,
                      sipUsername: activeSipUsername,
                      autoResolved,
                      expiresAt: jwtExp || now + DEFAULT_TOKEN_TTL_MS,
                    });
                    break;
                  }
                }
              }
            }

            if (!loginToken) {
              diagnosticMessage =
                discovered.connections.length > 0
                  ? 'WebRTC login token could not be issued for the configured connection.'
                  : 'No active credential connections are available for this telephony account.';

              webRtcCacheByKey.set(cacheKey, {
                connectionId: preferredConnectionId,
                sipUsername: preferredSipUsername,
                autoResolved: false,
                tokenDisabledUntil: now + NEGATIVE_COOLDOWN_MS,
                expiresAt: now + NEGATIVE_COOLDOWN_MS,
                lastDiagnostic: diagnosticMessage,
              });

              console.warn(`[TOKEN] ${diagnosticMessage} (${primaryFailure.detail})`);
            }
          } else {
            diagnosticMessage = `Dynamic WebRTC token request failed (${primaryFailure.detail}).`;
            webRtcCacheByKey.set(cacheKey, {
              connectionId: preferredConnectionId,
              sipUsername: preferredSipUsername,
              autoResolved: false,
              tokenDisabledUntil: now + 60_000,
              expiresAt: now + 60_000,
              lastDiagnostic: diagnosticMessage,
            });
            console.warn(`[TOKEN] ${diagnosticMessage}`);
          }
        }
      } catch {
        diagnosticMessage = 'Dynamic WebRTC token request encountered a network error.';
        console.warn(`[TOKEN] ${diagnosticMessage}`);
      }
    }
  } else {
    diagnosticMessage = 'Telephony API credentials are not configured on the server.';
  }

  const authMethod: 'login_token' | 'none' = loginToken ? 'login_token' : 'none';

  return {
    ok: authMethod === 'login_token',
    authMethod,
    loginToken,
    sipUsername: activeSipUsername,
    callerNumber,
    connectionId: activeConnectionId,
    tokenAvailable: Boolean(loginToken),
    autoResolved,
    diagnosticMessage,
  };
}
