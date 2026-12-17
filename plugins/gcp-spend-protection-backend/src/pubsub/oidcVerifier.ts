/**
 * OIDC verification of Pub/Sub push requests (ADR 0002). Follows
 * https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions (read 2026-12-06): validate the
 * signature (Google Auth library `verifyIdToken`, which also checks expiry and the audience), then that `email` is
 * the push subscription's service account with `email_verified` true, and that `iss` is Google's.
 */
import { OAuth2Client } from 'google-auth-library';

export interface TokenPayload {
  aud?: string | string[];
  email?: string;
  email_verified?: boolean;
  iss?: string;
}

/** The part of `OAuth2Client` the verifier uses (injected in tests). */
export interface IdTokenClient {
  verifyIdToken(options: {
    idToken: string;
    audience: string;
  }): Promise<{ getPayload(): TokenPayload | undefined }>;
}

export type VerifyResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'missing_token'
        | 'invalid_token'
        | 'wrong_audience'
        | 'wrong_email'
        | 'email_not_verified'
        | 'wrong_issuer';
    };

export type PushVerifier = (
  authorizationHeader: string | undefined,
) => Promise<VerifyResult>;

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export function createOidcVerifier(options: {
  audience: string;
  serviceAccountEmail: string;
  client?: IdTokenClient;
}): PushVerifier {
  const client: IdTokenClient = options.client ?? new OAuth2Client();
  const expectedEmail = options.serviceAccountEmail.trim().toLowerCase();
  return async header => {
    const match = /^Bearer\s+(\S+)$/.exec(header ?? '');
    if (!match) return { ok: false, reason: 'missing_token' };
    let payload: TokenPayload | undefined;
    try {
      const ticket = await client.verifyIdToken({
        idToken: match[1],
        audience: options.audience,
      });
      payload = ticket.getPayload();
    } catch {
      // The library's message may quote token content: never logged nor returned.
      return { ok: false, reason: 'invalid_token' };
    }
    if (!payload) return { ok: false, reason: 'invalid_token' };
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(options.audience))
      return { ok: false, reason: 'wrong_audience' };
    if (!payload.iss || !ISSUERS.has(payload.iss))
      return { ok: false, reason: 'wrong_issuer' };
    if ((payload.email ?? '').toLowerCase() !== expectedEmail)
      return { ok: false, reason: 'wrong_email' };
    if (payload.email_verified !== true)
      return { ok: false, reason: 'email_not_verified' };
    return { ok: true };
  };
}
