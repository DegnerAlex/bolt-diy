import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { toApiErrorResponse } from '~/lib/.server/api/errors';
import { readJsonBody } from '~/lib/.server/api/read-body';
import { invalidTokenResponse, sessionEnv, sessionRouteGate } from '~/lib/.server/session/route-helpers';
import { getSessionStore } from '~/lib/.server/session/store';
import { withSecurity } from '~/lib/security';
import { isValidChatToken } from '~/lib/session/tokens';

/**
 * Creates (or confirms) the server-side session for a chat. Idempotent: the
 * existing revision is returned when the token is already known.
 */
export const action = withSecurity(
  async ({ request, context }: ActionFunctionArgs) => {
    const env = sessionEnv(context);
    const gate = sessionRouteGate(env);

    if (gate) {
      return gate;
    }

    try {
      const body = await readJsonBody(request, { maxBytes: 4 * 1024 });
      const { chatToken } = z.looseObject({ chatToken: z.string() }).parse(body);

      if (!isValidChatToken(chatToken)) {
        return invalidTokenResponse();
      }

      const revision = await getSessionStore(env).initSession(chatToken);

      return Response.json({ revision });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
  { allowedMethods: ['POST'] },
);
