/*
 * Constants shared between the isomorphic token helpers (`auth-token.ts`) and
 * the server-only policy module (`app/lib/.server/auth.ts`). Kept separate so
 * `auth-token.ts` stays free of any `.server` import.
 */

/** Name of the cookie that carries the session token. */
export const SESSION_COOKIE = 'bolt.session';

/** Versioned purpose string baked into the HMAC; bump to invalidate all sessions. */
export const TOKEN_VERSION = 'bolt.diy.session.v1';

/** The message the HMAC key signs; keep in sync with TOKEN_VERSION. */
export const SESSION_TOKEN_PURPOSE = `${TOKEN_VERSION}.session`;
