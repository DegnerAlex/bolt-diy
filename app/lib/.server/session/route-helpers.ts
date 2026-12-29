import { isSessionStoreEnabled } from './store';

/*
 * Shared route plumbing for /api/sessions/*: the SESSION_STORE gate and the
 * token check every session route repeats.
 */

export type SessionEnv = Partial<Record<string, unknown>> | undefined;

export function sessionEnv(context: { cloudflare?: { env?: unknown } }): SessionEnv {
  return context.cloudflare?.env as unknown as SessionEnv;
}

export function sessionRouteGate(env: SessionEnv): Response | undefined {
  if (!isSessionStoreEnabled(env)) {
    return new Response('Session store is disabled', { status: 503 });
  }

  /*
   * A deployment that sets SESSION_STORE=on without the D1 binding would
   * otherwise answer every session request with an opaque 500.
   */
  if (env && !env.SESSION_DB) {
    return new Response('The SESSION_DB binding is not configured', { status: 503 });
  }

  return undefined;
}

export function invalidTokenResponse(): Response {
  return Response.json({ error: true, message: 'Invalid chat token', statusCode: 400 }, { status: 400 });
}
