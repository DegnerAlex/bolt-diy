/*
 * Session-token primitives for the frontend access gate.
 *
 * This module is deliberately **isomorphic** (no env access, no `process.env`,
 * no imports of `.server` modules): `app/lib/security.ts` is pulled into the
 * client bundle by client components (CodeBlock, DiffView), and anything it
 * imports must be client-safe. The env-dependent policy lives in
 * `app/lib/.server/auth.ts`; this file only knows how to mint and verify a
 * token from a password that the caller already holds.
 *
 * Token scheme: a capability token — hex(HMAC-SHA256(key, 'bolt.diy.session.v1'))
 * where the key is SHA-256('bolt.diy.session.v1:<password>'). Holding the token
 * is equivalent to holding the password for the lifetime of the cookie, which
 * is exactly the trust model of this single shared-password gate.
 */

/** Name of the cookie that carries the session token. */
export const SESSION_COOKIE = 'bolt.session';

/** Versioned purpose string baked into the HMAC; bump to invalidate all sessions. */
const TOKEN_VERSION = 'bolt.diy.session.v1';

/** The message the HMAC key signs. */
const SESSION_TOKEN_PURPOSE = `${TOKEN_VERSION}.session`;

const encoder = new TextEncoder();

async function deriveKeyMaterial(password: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(`${TOKEN_VERSION}:${password}`));

  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return undefined;
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

/**
 * Constant-time comparison of two byte strings of equal length.
 * Returns false immediately for mismatched lengths (length is not secret).
 */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let diff = 0;

  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }

  return diff === 0;
}

/**
 * Mint a session token for the given password.
 */
export async function createSessionToken(password: string): Promise<string> {
  const key = await deriveKeyMaterial(password);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(SESSION_TOKEN_PURPOSE));

  return toHex(signature);
}

/**
 * Verify a session token against the expected password.
 */
export async function verifySessionToken(token: string, password: string): Promise<boolean> {
  if (!token || !password) {
    return false;
  }

  const candidate = fromHex(token);

  if (!candidate) {
    return false;
  }

  const expected = await createSessionToken(password);
  const expectedBytes = fromHex(expected);

  return Boolean(expectedBytes) && timingSafeEqual(candidate, expectedBytes as Uint8Array);
}

/**
 * Extract the session token from a request's Cookie header.
 */
export function getSessionTokenFromRequest(request: Request): string | undefined {
  const cookieHeader = request.headers.get('Cookie');

  if (!cookieHeader) {
    return undefined;
  }

  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');

    if (name === SESSION_COOKIE) {
      return decodeURIComponent(rest.join('='));
    }
  }

  return undefined;
}

/**
 * Serialize the Set-Cookie header for a valid session.
 *
 * `secure` is decided by the caller (see `isSecureRequest` in the server auth
 * module) because a proxy-terminated TLS connection only announces itself in
 * the `x-forwarded-proto` header, which only a Request can carry.
 */
export function createSessionCookieHeader(token: string, secure: boolean, maxAgeSeconds = 30 * 24 * 60 * 60): string {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

/**
 * Serialize the Set-Cookie header that expires the session.
 */
export function createLogoutCookieHeader(secure: boolean): string {
  return [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', ...(secure ? ['Secure'] : [])].join(
    '; ',
  );
}
