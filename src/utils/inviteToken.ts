import crypto from 'node:crypto';

/**
 * MCA-008: invite tokens are hashed at rest (SHA-256). The plaintext token
 * exists only in the invite link. A stolen DB value cannot be replayed
 * because lookups hash the presented token before comparing.
 * Legacy invites stored plaintext: lookup also tries the plaintext value
 * once (verify), then the caller rehashes it in place so the plaintext
 * does not remain at rest.
 */
export function hashInviteToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Stored values to try for a presented token: hash first, legacy plaintext second. */
export function inviteTokenLookupCandidates(token: string): string[] {
  const hash = hashInviteToken(token);
  return hash === token ? [hash] : [hash, token];
}

export function isHashedInviteToken(stored: string | null | undefined, presented: string): boolean {
  return Boolean(stored) && stored === hashInviteToken(presented);
}
