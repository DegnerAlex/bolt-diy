/*
 * Chat session tokens identify a server-side session without user accounts.
 * They are carried in URLs and JSON bodies, so the format is deliberately
 * restrictive: lowercase base58, no separators, no filesystem meaning — the
 * store is SQLite, so a token can never address anything outside its own row.
 */
const CHAT_TOKEN_PATTERN = /^[a-z0-9]{32,128}$/;

export function isValidChatToken(token: unknown): boolean {
  return typeof token === 'string' && CHAT_TOKEN_PATTERN.test(token);
}

const BASE58_ALPHABET = '123456789abcdefghijkmnopqrstuvwxyz';

/** Generates a 64-character base58 token (~372 bits of entropy). */
export function generateChatToken(): string {
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);

  let token = '';

  for (const byte of bytes) {
    token += BASE58_ALPHABET[byte % BASE58_ALPHABET.length];
  }

  return token;
}

/** Session file paths are absolute workdir paths; anything else is rejected. */
const MAX_SESSION_PATH_CHARS = 1024;

export function isValidSessionPath(path: unknown): boolean {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_SESSION_PATH_CHARS) {
    return false;
  }

  const segments = path.split('/').slice(1);

  if (segments.every((segment) => segment === '')) {
    return false; // bare '/'
  }

  return !segments.includes('..');
}
