import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTelnyxWebRtcCredentialCache,
  resolveTelnyxWebRtcCredentials,
} from '../src/services/telnyxWebRtcCredentials.js';

function makeFakeJwt(expOffsetSeconds = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSeconds })
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('resolveTelnyxWebRtcCredentials caches minted JWT login_token on primary connection', async () => {
  clearTelnyxWebRtcCredentialCache();
  const jwt = makeFakeJwt(7200);
  let fetchCalls = 0;

  const mockFetch: typeof fetch = async (input) => {
    fetchCalls += 1;
    const url = String(input);
    if (url.endsWith('/v2/telephony_credentials')) {
      return new Response(JSON.stringify({ data: { id: 'cred_123' } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/v2/telephony_credentials/cred_123/token')) {
      return new Response(jwt, { status: 201 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const first = await resolveTelnyxWebRtcCredentials({
    apiKey: 'KEY_PRIMARY_OK',
    preferredConnectionId: '3083124305622468466',
    preferredSipUsername: 'mcasip',
    callerNumber: '+18333130053',
    explicitLoginToken: undefined,
    fetchImpl: mockFetch,
  });

  assert.equal(first.ok, true);
  assert.equal(first.authMethod, 'login_token');
  assert.equal(first.loginToken, jwt);
  assert.equal(first.tokenAvailable, true);
  assert.equal(first.autoResolved, false);
  assert.equal(fetchCalls, 2);

  // Second call should hit cache with 0 network calls
  const second = await resolveTelnyxWebRtcCredentials({
    apiKey: 'KEY_PRIMARY_OK',
    preferredConnectionId: '3083124305622468466',
    preferredSipUsername: 'mcasip',
    callerNumber: '+18333130053',
    explicitLoginToken: undefined,
    fetchImpl: mockFetch,
  });

  assert.equal(second.loginToken, jwt);
  assert.equal(fetchCalls, 2);
});

test('resolveTelnyxWebRtcCredentials recovers from HTTP 422 Invalid connection_id via credential_connections discovery', async () => {
  clearTelnyxWebRtcCredentialCache();
  const jwt = makeFakeJwt(7200);
  const visited: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    visited.push(`${init?.method || 'GET'} ${url}`);

    if (url.endsWith('/v2/telephony_credentials') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      if (body.connection_id === '3083124305622468466') {
        return new Response(
          JSON.stringify({
            errors: [
              {
                code: 'XXXXXXX',
                title: 'Invalid value for connection_id',
                source: { pointer: '/connection_id' },
                detail: 'The requested connection_id is not a valid credential connection',
              },
            ],
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.connection_id === '9999000011112222') {
        return new Response(JSON.stringify({ data: { id: 'cred_discovered' } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (url.includes('/v2/credential_connections')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: '9999000011112222',
              connection_name: 'MCA Webrtc',
              user_name: 'mcasip',
              active: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/v2/telephony_credentials?')) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/v2/telephony_credentials/cred_discovered/token')) {
      return new Response(jwt, { status: 201 });
    }

    return new Response('{}', { status: 404 });
  };

  const result = await resolveTelnyxWebRtcCredentials({
    apiKey: 'KEY_AUTO_DISCOVER',
    preferredConnectionId: '3083124305622468466',
    preferredSipUsername: 'mcasip',
    callerNumber: '+18333130053',
    explicitLoginToken: undefined,
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.authMethod, 'login_token');
  assert.equal(result.loginToken, jwt);
  assert.equal(result.connectionId, '9999000011112222');
  assert.equal(result.sipUsername, 'mcasip');
  assert.equal(result.autoResolved, true);
  assert.equal(result.tokenAvailable, true);
  assert.ok(visited.some((v) => v.includes('/v2/credential_connections')));
});

test('resolveTelnyxWebRtcCredentials never exposes plaintext SIP credentials and caches 422 cooldown', async () => {
  clearTelnyxWebRtcCredentialCache();
  let fetchCalls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    fetchCalls += 1;
    const url = String(input);
    if (url.endsWith('/v2/telephony_credentials') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          errors: [
            {
              code: 'XXXXXXX',
              title: 'Invalid value for connection_id',
              detail: 'The requested connection_id is invalid',
            },
          ],
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const first = await resolveTelnyxWebRtcCredentials({
    apiKey: 'KEY_NO_CRED_CONNS',
    preferredConnectionId: '3083124305622468466',
    preferredSipUsername: 'mcasip',
    callerNumber: '+18333130053',
    explicitLoginToken: undefined,
    fetchImpl: mockFetch,
    userUid: 'uid-cooldown-test',
  });

  assert.equal(first.ok, false);
  assert.equal(first.authMethod, 'none');
  assert.equal(first.tokenAvailable, false);
  assert.equal('sipPassword' in first, false);
  assert.equal(fetchCalls, 3);

  // Subsequent call within cooldown uses cached negative result without hitting Telnyx 422 again
  const second = await resolveTelnyxWebRtcCredentials({
    apiKey: 'KEY_NO_CRED_CONNS',
    preferredConnectionId: '3083124305622468466',
    preferredSipUsername: 'mcasip',
    callerNumber: '+18333130053',
    explicitLoginToken: undefined,
    fetchImpl: mockFetch,
    userUid: 'uid-cooldown-test',
  });

  assert.equal(second.ok, false);
  assert.equal(second.authMethod, 'none');
  assert.equal('sipPassword' in second, false);
  assert.equal(fetchCalls, 3);
});
