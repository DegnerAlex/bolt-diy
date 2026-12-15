import { describe, expect, it } from 'vitest';

import {
  createLogoutCookie,
  createSessionCookie,
  getAuthConfig,
  isPublicPath,
  isRequestAuthenticated,
  isSecureRequest,
  safeRedirectTarget,
  authMiddleware,
} from './auth';

const PASSWORD = 'correct horse battery staple';

function envWith(values: Record<string, string>) {
  return { ACCESS_PASSWORD: PASSWORD, ...values };
}

function requestWithCookie(cookie: string, url = 'http://localhost:5173/'): Request {
  return new Request(url, { headers: { Cookie: cookie } });
}

describe('getAuthConfig', () => {
  it('is disabled when no password is configured anywhere', () => {
    expect(getAuthConfig(undefined)).toEqual({ enabled: false });
  });

  it('is enabled by a password in the Cloudflare env bindings', () => {
    expect(getAuthConfig({ ACCESS_PASSWORD: PASSWORD })).toEqual({ enabled: true, password: PASSWORD });
  });

  it('is disabled by DISABLE_AUTH even when a password is configured', () => {
    expect(getAuthConfig(envWith({ DISABLE_AUTH: 'true' }))).toEqual({ enabled: false });
  });

  it('ignores non-true DISABLE_AUTH values', () => {
    expect(getAuthConfig(envWith({ DISABLE_AUTH: 'false' })).enabled).toBe(true);
  });
});

describe('session tokens', () => {
  it('round-trips: a minted token verifies against the same password', async () => {
    const { createSessionToken } = await import('~/lib/auth-token');
    const token = await createSessionToken(PASSWORD);

    await expect(isRequestAuthenticated(requestWithCookie(`bolt.session=${token}`), envWith({}))).resolves.toBe(true);
  });

  it('rejects tokens minted from a different password', async () => {
    const { createSessionToken } = await import('~/lib/auth-token');
    const token = await createSessionToken('wrong password');

    await expect(isRequestAuthenticated(requestWithCookie(`bolt.session=${token}`), envWith({}))).resolves.toBe(false);
  });

  it('rejects requests without a session cookie', async () => {
    await expect(isRequestAuthenticated(new Request('http://localhost/'), envWith({}))).resolves.toBe(false);
  });

  it('rejects non-hex cookie values', async () => {
    await expect(isRequestAuthenticated(requestWithCookie('bolt.session=zzz'), envWith({}))).resolves.toBe(false);
  });
});

describe('isPublicPath', () => {
  it('allows the login page and the Docker healthcheck through', () => {
    expect(isPublicPath('/login')).toBe(true);
    expect(isPublicPath('/api/health')).toBe(true);
  });

  it('allows single-fetch data requests of public paths through', () => {
    expect(isPublicPath('/login.data')).toBe(true);
    expect(isPublicPath('/api/health.data')).toBe(true);
  });

  it('blocks everything else', () => {
    expect(isPublicPath('/')).toBe(false);
    expect(isPublicPath('/api/chat')).toBe(false);
    expect(isPublicPath('/api/healthz')).toBe(false);
    expect(isPublicPath('/chat.data')).toBe(false);
  });
});

describe('middleware', () => {
  const next = () => Promise.resolve(new Response('route'));

  function run(request: Request, env: unknown = undefined): Promise<Response> {
    const args = { request, context: { cloudflare: { env } } } as unknown as Parameters<typeof authMiddleware>[0];

    return authMiddleware(args, next) as Promise<Response>;
  }

  it('passes public paths through without touching the env', async () => {
    const response = await run(new Request('http://localhost/api/health'));

    await expect(response.text()).resolves.toBe('route');
  });

  it('passes everything through when the gate is off', async () => {
    const response = await run(new Request('http://localhost/api/chat'));

    await expect(response.text()).resolves.toBe('route');
  });

  it('answers 401 for unauthorized API requests when the gate is on', async () => {
    const response = await run(new Request('http://localhost/api/export-api-keys'), envWith({}));

    expect(response.status).toBe(401);
  });

  it('redirects unauthorized document requests to /login with a return path', async () => {
    const response = await run(new Request('http://localhost/?x=1'), envWith({}));

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('http://localhost/login?redirectTo=%2F%3Fx%3D1');
  });

  it('lets authenticated requests through when the gate is on', async () => {
    const { createSessionToken } = await import('~/lib/auth-token');
    const token = await createSessionToken(PASSWORD);
    const response = await run(requestWithCookie(`bolt.session=${token}`, 'http://localhost/'), envWith({}));

    await expect(response.text()).resolves.toBe('route');
  });

  it('answers 401 for data requests of protected routes', async () => {
    const response = await run(new Request('http://localhost/chat.data'), envWith({}));

    expect(response.status).toBe(401);
  });
});

describe('safeRedirectTarget', () => {
  it('accepts in-app paths', () => {
    expect(safeRedirectTarget('/chat/abc')).toBe('/chat/abc');
  });

  it('keeps query strings but strips .data suffixes', () => {
    expect(safeRedirectTarget('/chat/abc?x=1')).toBe('/chat/abc?x=1');
    expect(safeRedirectTarget('/login.data')).toBe('/login');
    expect(safeRedirectTarget('/chat.data?x=1')).toBe('/chat?x=1');
  });

  it('falls back for absolute and protocol-relative URLs', () => {
    expect(safeRedirectTarget('https://evil.example')).toBe('/');
    expect(safeRedirectTarget('//evil.example')).toBe('/');
    expect(safeRedirectTarget('/\\evil.example')).toBe('/');
    expect(safeRedirectTarget(null)).toBe('/');
  });

  it('falls back for oversized targets', () => {
    expect(safeRedirectTarget(`/${'x'.repeat(300)}`)).toBe('/');
  });
});

describe('cookies', () => {
  it('marks the session cookie Secure only for HTTPS requests', async () => {
    const { createSessionToken } = await import('~/lib/auth-token');
    const token = await createSessionToken(PASSWORD);

    expect(createSessionCookie(token, new Request('https://app.example'))).toContain('Secure');
    expect(createSessionCookie(token, new Request('http://app.example'))).not.toContain('Secure');
    expect(
      createSessionCookie(
        token,
        new Request('http://app.example', { headers: { 'x-forwarded-proto': 'https, http' } }),
      ),
    ).toContain('Secure');
  });

  it('expires the session on logout', () => {
    expect(createLogoutCookie(new Request('https://app.example'))).toContain('Max-Age=0');
  });
});

describe('isSecureRequest', () => {
  it('detects proxied TLS via x-forwarded-proto', () => {
    expect(isSecureRequest(new Request('http://app.example'))).toBe(false);
    expect(isSecureRequest(new Request('http://app.example', { headers: { 'x-forwarded-proto': 'https' } }))).toBe(
      true,
    );
  });
});
