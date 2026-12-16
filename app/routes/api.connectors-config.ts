import { withSecurity } from '~/lib/security';

interface GitHubEnvConfig {
  configured: boolean;
  tokenType: 'classic' | 'fine-grained' | undefined;
}

function isPlaceholder(value: string | undefined): boolean {
  // Filter out the documented .env.example placeholders
  // ("your_github_personal_access_token_here" et al.)
  return !value || value.includes('your_') || value.includes('_here');
}

/**
 * Reports which connectors are configured via server-side environment
 * variables. The browser cannot see runtime env (VITE_* values are only
 * baked at build time), so the client asks this endpoint to decide whether
 * a connector can be auto-enabled without user input (see
 * `app/lib/services/connectorAutoEnable.ts`).
 */
export async function connectorsConfigLoader({ context }: { context: any }) {
  // Cloudflare bindings win per-variable over process.env (same precedence
  // as every other server route).
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(context?.cloudflare?.env ?? {}),
  };

  const githubToken = env.VITE_GITHUB_ACCESS_TOKEN;
  const githubConfigured = !isPlaceholder(githubToken) && githubToken!.length > 10;
  const tokenType = env.VITE_GITHUB_TOKEN_TYPE === 'fine-grained' ? 'fine-grained' : 'classic';

  const github: GitHubEnvConfig = {
    configured: githubConfigured,
    tokenType: githubConfigured ? tokenType : undefined,
  };

  return Response.json({ github });
}

export const loader = withSecurity(connectorsConfigLoader, {
  rateLimit: true,
  allowedMethods: ['GET'],
});
