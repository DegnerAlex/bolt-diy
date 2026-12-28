import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { hashBytes } from '~/lib/.server/session/d1Store';
import { isValidChatToken, isValidSessionPath } from '~/lib/.server/session/paths';
import { getSessionStore, isSessionStoreEnabled } from '~/lib/.server/session/store';
import { withSecurity } from '~/lib/security';

/*
 * Point transfer of a single session file, both directions.
 *
 * PUT streams one file's bytes straight into a transactional SQLite upsert —
 * this is the path for files too large for a sync batch (the plan's >512 KB
 * rule). Binary marking travels in the `x-bolt-binary` header so the body
 * stays raw bytes in both directions instead of base64 in JSON (+33%).
 *
 * GET returns the stored bytes; a manifest-only row (hash known, content not
 * stored) answers 409 so the client knows it must upload the content.
 */

const MAX_FILE_BYTES = 64 * 1024 * 1024;

function parsePathParams(params: { token?: string; '*'?: string }) {
  const path = params['*'] ? `/${params['*']}` : '';

  if (!isValidChatToken(params.token) || !isValidSessionPath(path)) {
    return undefined;
  }

  return { token: params.token!, path };
}

export const loader = withSecurity(
  async ({ params, context }: LoaderFunctionArgs) => {
    const env = context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined;

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    const parsed = parsePathParams(params);

    if (!parsed) {
      return new Response('Invalid session path', { status: 400 });
    }

    const file = await getSessionStore(env).getFile(parsed.token, parsed.path);

    if (!file) {
      return new Response('File content not stored', { status: 404 });
    }

    const bytes = file.isBinary ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': file.isBinary ? 'application/octet-stream' : 'text/plain; charset=utf-8',
        'Content-Length': String(bytes.byteLength),
        'X-Content-Hash': file.hash,
      },
    });
  },
  { allowedMethods: ['GET'] },
);

export const action = withSecurity(
  async ({ params, request, context }: ActionFunctionArgs) => {
    const env = context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined;

    if (!isSessionStoreEnabled(env)) {
      return new Response('Session store is disabled', { status: 503 });
    }

    const parsed = parsePathParams(params);

    if (!parsed) {
      return new Response('Invalid session path', { status: 400 });
    }

    const declaredLength = Number(request.headers.get('content-length'));

    if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_BYTES) {
      return new Response('File too large', { status: 413 });
    }

    const bytes = Buffer.from(await request.arrayBuffer());

    if (bytes.byteLength === 0) {
      return new Response('Empty file content', { status: 400 });
    }

    if (bytes.byteLength > MAX_FILE_BYTES) {
      return new Response('File too large', { status: 413 });
    }

    const isBinary = request.headers.get('x-bolt-binary') === '1';
    const content = isBinary ? bytes.toString('base64') : bytes.toString('utf8');

    const outcome = await getSessionStore(env).putFile(parsed.token, {
      path: parsed.path,
      content,
      isBinary,
    });

    if (outcome.status === 'no-session') {
      return Response.json({ error: true, message: 'Session not found', statusCode: 404 }, { status: 404 });
    }

    return Response.json({ revision: outcome.revision, hash: hashBytes(bytes) });
  },
  { allowedMethods: ['PUT'] },
);
