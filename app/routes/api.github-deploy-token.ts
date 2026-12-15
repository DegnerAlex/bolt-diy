import { getApiKeysFromCookie } from '~/lib/api/cookies';
import { withSecurity } from '~/lib/security';

/**
 * Returns the GitHub token available to the server (environment or the
 * apiKeys cookie) for client-side deploy flows.
 *
 * Deploying exports the project from the browser: the deployment dialog
 * creates the repository and pushes the files with a client-side GitHub
 * token. A connection auto-initialized from the server environment stores
 * `token: ''` in localStorage, so the client has to ask the server for the
 * token it already uses. bolt.diy is typically self-hosted single-user and
 * the token belongs to the deployment owner, same as /api/github-user.
 */
async function githubDeployTokenLoader({ request, context }: { request: Request; context: any }) {
  try {
    /*
     * This endpoint hands the server's GitHub token to the browser, which is
     * only acceptable for self-hosted, single-user deployments. It can be
     * turned off with GITHUB_DEPLOY_TOKEN_EXPORT=false.
     */
    if (process.env.GITHUB_DEPLOY_TOKEN_EXPORT === 'false') {
      return Response.json({ error: 'GitHub token export is disabled' }, { status: 403 });
    }

    const cookieHeader = request.headers.get('Cookie');
    const apiKeys = getApiKeysFromCookie(cookieHeader);

    const token =
      apiKeys.GITHUB_API_KEY ||
      apiKeys.VITE_GITHUB_ACCESS_TOKEN ||
      context?.cloudflare?.env?.GITHUB_TOKEN ||
      context?.cloudflare?.env?.VITE_GITHUB_ACCESS_TOKEN ||
      process.env.GITHUB_TOKEN ||
      process.env.VITE_GITHUB_ACCESS_TOKEN;

    if (!token) {
      return Response.json({ error: 'GitHub token not found' }, { status: 401 });
    }

    return Response.json({ token });
  } catch (error) {
    return Response.json(
      {
        error: 'Failed to resolve the GitHub deploy token',
        details: error instanceof Error ? error.message : String(error),
      },
      { status: 500 },
    );
  }
}

export const loader = withSecurity(githubDeployTokenLoader, {
  rateLimit: true,
  allowedMethods: ['GET'],
});
