import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { toApiErrorResponse } from '~/lib/.server/api/errors';
import { readJsonBody } from '~/lib/.server/api/read-body';
import { isValidChatToken, isValidSessionPath } from '~/lib/.server/session/paths';
import { getSessionStore, isSessionStoreEnabled } from '~/lib/.server/session/store';
import { withSecurity } from '~/lib/security';

/*
 * Revision-guarded delta sync for one chat session: content upserts and path
 * deletions. A batch whose baseRevision does not match the store's revision is
 * refused with 409 `{ error: 'resync', revision }`; the client then reconciles
 * against GET /manifest and re-sends only the divergence.
 *
 * Large individual files are not sent here — they use the point PUT route; the
 * limits below bound the batch, not the total session size.
 */

const MAX_BATCH_UPSERTS = 200;
const MAX_BATCH_DELETES = 200;
const MAX_BATCH_FILE_BYTES = 2 * 1024 * 1024;

const syncBodySchema = z.object({
  baseRevision: z.number().int().min(0),
  upserted: z
    .array(
      z.looseObject({
        path: z.string(),
        content: z.string().min(1),
        isBinary: z.boolean().default(false),
      }),
    )
    .max(MAX_BATCH_UPSERTS),
  deleted: z.array(z.string()).max(MAX_BATCH_DELETES),
});

export const action = withSecurity(
  async ({ params, request, context }: ActionFunctionArgs) => {
    const env = context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined;

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    const { token } = params;

    if (!isValidChatToken(token)) {
      return Response.json({ error: true, message: 'Invalid chat token', statusCode: 400 }, { status: 400 });
    }

    try {
      const body = await readJsonBody(request, { maxBytes: 16 * 1024 * 1024 });
      const delta = syncBodySchema.parse(body);

      if (
        !delta.upserted.every(
          (upsert) =>
            isValidSessionPath(upsert.path) &&
            (upsert.isBinary
              ? upsert.content.length <= Math.ceil((MAX_BATCH_FILE_BYTES * 4) / 3)
              : Buffer.byteLength(upsert.content, 'utf8') <= MAX_BATCH_FILE_BYTES),
        ) ||
        !delta.deleted.every((path) => isValidSessionPath(path))
      ) {
        return Response.json({ error: true, message: 'Invalid sync payload', statusCode: 400 }, { status: 400 });
      }

      const outcome = await getSessionStore(env).applyDelta(token!, delta.baseRevision, {
        upserted: delta.upserted.map((upsert) => ({
          path: upsert.path,
          content: upsert.content,
          isBinary: upsert.isBinary,
        })),
        deleted: delta.deleted,
      });

      if (outcome.status === 'no-session') {
        return Response.json({ error: true, message: 'Session not found', statusCode: 404 }, { status: 404 });
      }

      if (outcome.status === 'resync') {
        return Response.json({ error: 'resync', revision: outcome.revision }, { status: 409 });
      }

      return Response.json({ revision: outcome.revision });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
  { allowedMethods: ['POST'] },
);
