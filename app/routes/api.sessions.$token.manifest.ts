import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { toApiErrorResponse } from '~/lib/.server/api/errors';
import { readJsonBody } from '~/lib/.server/api/read-body';
import { isValidChatToken, isValidSessionPath } from '~/lib/.server/session/paths';
import { getSessionStore, isSessionStoreEnabled, type ManifestEntry } from '~/lib/.server/session/store';
import { withSecurity } from '~/lib/security';

/*
 * Manifest exchange for one chat session.
 *
 * GET returns the server's manifest (paths + hashes + sizes, no contents) —
 * the resync/reconciliation source.
 *
 * POST replaces the session's manifest state: entries whose hash already
 * matches keep any stored content, new hashes become manifest-only rows, and
 * paths no longer listed are removed. This is the "lazy baseline" entry point:
 * a full project can be declared without uploading any contents.
 */

const MAX_MANIFEST_ENTRIES = 6000;

const manifestBodySchema = z.object({
  entries: z
    .array(
      z.looseObject({
        path: z.string(),
        hash: z.string().regex(/^[0-9a-f]{40}$/),
        size: z.number().int().min(1),
        isBinary: z.boolean(),
      }),
    )
    .max(MAX_MANIFEST_ENTRIES),
});

function parseToken(params: { token?: string }): { token: string } | { response: Response } {
  const { token } = params;

  if (!isValidChatToken(token)) {
    return {
      response: Response.json({ error: true, message: 'Invalid chat token', statusCode: 400 }, { status: 400 }),
    };
  }

  return { token: token! };
}

function envFrom(context: { cloudflare?: { env?: unknown } }): Partial<Record<string, unknown>> | undefined {
  return context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined;
}

export const loader = withSecurity(
  async ({ params, context }: LoaderFunctionArgs) => {
    const env = envFrom(context);

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    const parsed = parseToken(params);

    if ('response' in parsed) {
      return parsed.response;
    }

    const manifest = await getSessionStore(env).getManifest(parsed.token);

    if (!manifest) {
      return Response.json({ error: true, message: 'Session not found', statusCode: 404 }, { status: 404 });
    }

    return Response.json(manifest);
  },
  { allowedMethods: ['GET'] },
);

export const action = withSecurity(
  async ({ params, request, context }: ActionFunctionArgs) => {
    const env = envFrom(context);

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    const parsed = parseToken(params);

    if ('response' in parsed) {
      return parsed.response;
    }

    try {
      const body = await readJsonBody(request, { maxBytes: 4 * 1024 * 1024 });
      const { entries } = manifestBodySchema.parse(body);

      if (!entries.every((entry) => isValidSessionPath(entry.path))) {
        return Response.json({ error: true, message: 'Invalid file path', statusCode: 400 }, { status: 400 });
      }

      const outcome = await getSessionStore(env).putManifest(parsed.token!, entries as ManifestEntry[]);

      if (outcome.status === 'no-session') {
        return Response.json({ error: true, message: 'Session not found', statusCode: 404 }, { status: 404 });
      }

      return Response.json({ revision: outcome.revision });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
  { allowedMethods: ['POST'] },
);
