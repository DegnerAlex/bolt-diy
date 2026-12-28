import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { toApiErrorResponse } from '~/lib/.server/api/errors';
import { readJsonBody } from '~/lib/.server/api/read-body';
import { isValidChatToken } from '~/lib/.server/session/paths';
import { getSessionStore, isSessionStoreEnabled } from '~/lib/.server/session/store';
import { withSecurity } from '~/lib/security';

/**
 * Creates (or confirms) the server-side session for a chat. Idempotent: the
 * existing revision is returned when the token is already known.
 */
export const action = withSecurity(
  async ({ request, context }: ActionFunctionArgs) => {
    const env = context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined;

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    try {
      const body = await readJsonBody(request, { maxBytes: 4 * 1024 });
      const { chatToken } = z.looseObject({ chatToken: z.string() }).parse(body);

      if (!isValidChatToken(chatToken)) {
        return Response.json({ error: true, message: 'Invalid chat token', statusCode: 400 }, { status: 400 });
      }

      const revision = await getSessionStore(env).initSession(chatToken);

      return Response.json({ revision });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
  { allowedMethods: ['POST'] },
);
