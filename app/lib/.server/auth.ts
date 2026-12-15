/*
 * Application-level access gate ("close the public frontend").
 *
 * Model: a single shared password (`ACCESS_PASSWORD`). Anyone who knows it
 * receives an HttpOnly, HMAC-signed session cookie (see `app/lib/auth-token.ts`)
 * and every route — UI pages *and* API endpoints — is blocked without it.
 *
 * Opt-in by configuration so the current behavior stays the default:
 *
 * - `ACCESS_PASSWORD` unset  → gate is off (dev, Electron build, existing installs).
 * - `DISABLE_AUTH=true`      → gate is off even when a password is configured
 *                              (e.g. the packaged Electron build).
 *
 * Deployment notes:
 * - `react-router dev`: put the password in `.env.local` — dotenv loads it into
 *   the build and the `ssr-auth-define` transform (see `vite.config.ts`) bakes
 *   it into the server bundle.
 * - Docker (`vite preview` / workerd): the worker receives **no** runtime env
 *   bindings from the container — the `dockerstart` script
 *   (`scripts/docker-start.cjs`) bridges this by injecting
 *   `ACCESS_PASSWORD` / `DISABLE_AUTH` from the container env into the
 *   built `build/server/wrangler.json` before the server starts.
 * - Cloudflare Workers: `wrangler secret put ACCESS_PASSWORD` (runtime
 *   bindings take precedence over the baked value).
 */

import type { MiddlewareFunction } from 'react-router';

import {
  SESSION_COOKIE,
  createLogoutCookieHeader,
  createSessionCookieHeader,
  getSessionTokenFromRequest,
  verifySessionToken,
} from '~/lib/auth-token';

/**
 * Paths reachable without a session.
 *
 * - `/login` is the gate itself.
 * - `/api/health` backs the Docker HEALTHCHECK (`curl http://localhost:5173/`);
 *   it leaks no configuration, only a timestamp.
 */
const PUBLIC_PATHS = new Set(['/login', '/api/health']);

export { SESSION_COOKIE };

export interface AuthConfig {
  /** Whether the gate is active. */
  enabled: boolean;

  /** The configured password; only meaningful when `enabled`. */
  password?: string;
}

interface ReadEnv {
  (name: string): string | undefined;
}

function readCloudflareEnv(env: unknown): ReadEnv {
  return (name) =>
    env && typeof env === 'object' && name in env ? String((env as Record<string, unknown>)[name]) : undefined;
}

function readProcessEnv(): ReadEnv {
  return (name) => (typeof process !== 'undefined' ? process.env[name] : undefined);
}

/*
 * Build-time fallbacks injected by the `ssr-auth-define` transform in
 * `vite.config.ts` (ambient declarations in `types/access-gate.d.ts`).
 *
 * They exist only in the server bundle: the transform skips the client
 * environment, and builds that do not run the transform (e.g. the Electron
 * build) leave the identifiers undefined, which the `typeof` guards tolerate.
 */
function readBakedAuthValues(): { accessPassword?: string; disableAuth: boolean } {
  const values: { accessPassword?: string; disableAuth: boolean } = { disableAuth: false };

  if (typeof __BOLT_ACCESS_PASSWORD === 'string' && __BOLT_ACCESS_PASSWORD.length > 0) {
    values.accessPassword = __BOLT_ACCESS_PASSWORD;
  }

  if (typeof __BOLT_DISABLE_AUTH === 'string' && __BOLT_DISABLE_AUTH === 'true') {
    values.disableAuth = true;
  }

  return values;
}

function readEnvVar(env: unknown, name: string): string | undefined {
  return readCloudflareEnv(env)(name) ?? readProcessEnv()(name);
}

/**
 * Resolve the access-gate configuration for a request.
 *
 * The Cloudflare env bindings win per-variable over `process.env`; the
 * process fallback keeps dev (`react-router dev`) and the Electron build
 * working, where only `process.env` is populated.
 */
export function getAuthConfig(env: unknown): AuthConfig {
  const baked = readBakedAuthValues();

  if (readEnvVar(env, 'DISABLE_AUTH') === 'true' || baked.disableAuth) {
    return { enabled: false };
  }

  const password = readEnvVar(env, 'ACCESS_PASSWORD') ?? baked.accessPassword;

  return { enabled: Boolean(password), password: password || undefined };
}

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(stripDataRequestSuffix(pathname));
}

function isApiPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || pathname === '/api';
}

/**
 * Single-fetch data requests address routes as `<route>.data`
 * (e.g. `/login.data` for the login page).
 */
export function stripDataRequestSuffix(pathname: string): string {
  return pathname.endsWith('.data') ? pathname.slice(0, -'.data'.length) : pathname;
}

function isDataRequest(pathname: string): boolean {
  return pathname.endsWith('.data');
}

/**
 * Bound the redirectTo parameter: an unauthenticated visitor whose request
 * already carries a huge query (e.g. from a previous redirect loop) must not
 * have that size carried into the login URL.
 */
const MAX_REDIRECT_LENGTH = 256;

function capRedirectTarget(target: string): string {
  return target.length <= MAX_REDIRECT_LENGTH ? target : '/';
}

/**
 * Requests served over TLS, including when TLS terminates at a reverse proxy.
 */
export function isSecureRequest(request: Request): boolean {
  if (new URL(request.url).protocol === 'https:') {
    return true;
  }

  return request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() === 'https';
}

/**
 * Whether the request already carries a valid session cookie.
 */
export async function isRequestAuthenticated(request: Request, env: unknown): Promise<boolean> {
  const { enabled, password } = getAuthConfig(env);

  if (!enabled || !password) {
    return false;
  }

  const token = getSessionTokenFromRequest(request);

  return Boolean(token) && verifySessionToken(token as string, password);
}

/**
 * Only in-app redirect targets are honored after login, and only small ones —
 * a bloated redirectTo (see the middleware redirect-loop comment) is dropped.
 */
const MAX_SAFE_REDIRECT_LENGTH = 256;

export function safeRedirectTarget(raw: FormDataEntryValue | string | null | undefined, fallback = '/'): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SAFE_REDIRECT_LENGTH) {
    return fallback;
  }

  // Reject protocol-relative ('//evil.example') and backslash schemes ('/\evil').
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return fallback;
  }

  /*
   * Single-fetch data URLs must never be followed as navigation targets, so a
   * `.data` suffix on the path part is dropped. The query part is preserved.
   */
  const queryIndex = raw.indexOf('?');
  const pathPart = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const queryPart = queryIndex >= 0 ? raw.slice(queryIndex) : '';
  const target = stripDataRequestSuffix(pathPart) + queryPart;

  return target.length > 0 ? target : fallback;
}

/**
 * Set-Cookie header minting a new session for a request's security context.
 */
export function createSessionCookie(token: string, request: Request): string {
  return createSessionCookieHeader(token, isSecureRequest(request));
}

/**
 * Set-Cookie header expiring the session for a request's security context.
 */
export function createLogoutCookie(request: Request): string {
  return createLogoutCookieHeader(isSecureRequest(request));
}

/**
 * Root middleware: runs for every matched route, before loaders and actions.
 *
 * - Public paths pass through untouched, including their single-fetch data
 *   requests (`/login.data`).
 * - When the gate is off, behavior is identical to the pre-gate app.
 * - API paths and data requests of protected routes get a plain 401 instead
 *   of a redirect, so fetch-based clients and the Docker healthcheck see a
 *   machine-readable response.
 * - Document requests are redirected to `/login?redirectTo=...`.
 */
export const authMiddleware: MiddlewareFunction<Response> = async ({ request, context }, next) => {
  const url = new URL(request.url);
  const basePath = stripDataRequestSuffix(url.pathname);

  if (isPublicPath(basePath)) {
    return next();
  }

  /*
   * `context.cloudflare` is typed as always present by the load-context
   * augmentation, but middleware also runs where it is absent (tests, plain
   * Node runtimes) — hence the optional chain.
   */
  const env = context.cloudflare?.env;
  const { enabled } = getAuthConfig(env);

  if (!enabled || (await isRequestAuthenticated(request, env))) {
    return next();
  }

  /*
   * Data requests (`<route>.data`) are answered with 401 like API paths:
   * redirecting them would be followed by React Router's fetcher, and the
   * previous behavior — redirecting with the data URL itself as redirectTo —
   * produced a self-perpetuating redirect loop whose target grew (and was
   * re-encoded) on every round trip until request headers overflowed (431).
   */
  if (isApiPath(basePath) || isDataRequest(url.pathname)) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const loginUrl = new URL('/login', url);

  loginUrl.searchParams.set('redirectTo', capRedirectTarget(`${basePath}${url.search}`));

  return new Response(null, { status: 302, headers: { Location: loginUrl.toString() } });
};
