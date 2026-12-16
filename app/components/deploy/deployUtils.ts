import { getApiKeysFromCookie } from '~/lib/api/cookies';
import { getLocalStorage, setLocalStorage } from '~/lib/persistence/localStorage';

const MAX_BUILD_OUTPUT_CHARS = 4000;

/**
 * Binary asset extensions that must not be read as text on deploy: the
 * WebContainer fs would produce empty/corrupted strings, and the GitHub/GitLab
 * blob APIs accept base64-encoded binaries.
 */
const BINARY_DEPLOY_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|mp4|webm|mp3|wav|ogg|pdf|zip|gz|woff2?|ttf|otf|eot)$/i;

/** Whether a deploy file path holds binary content (pushed as base64). */
export function isBinaryDeployPath(path: string): boolean {
  return BINARY_DEPLOY_EXTENSIONS.test(path);
}

export function formatBuildFailureOutput(output?: string) {
  const trimmed = output?.trim();

  if (!trimmed) {
    return 'Build failed with no output captured.';
  }

  if (trimmed.length <= MAX_BUILD_OUTPUT_CHARS) {
    return trimmed;
  }

  return `Build output (truncated):\n${trimmed.slice(-MAX_BUILD_OUTPUT_CHARS)}`;
}

/**
 * Resolves the deploy connection for GitHub/GitLab.
 *
 * The connection exists in two shapes: a client-side token saved by
 * Settings > Connections (token in localStorage), or a server-side
 * connection auto-initialized from the GITHUB_API_KEY/GITLAB_API_KEY cookie
 * (localStorage keeps `token: ''`, the token lives in the apiKeys cookie).
 * The deploy flow runs client-side (repo creation + file push), so the
 * cookie token is used as a fallback and written back into the connection,
 * keeping every consumer of `github_connection` consistent.
 */
export function resolveDeployConnection(provider: 'github' | 'gitlab') {
  const key = `${provider}_connection`;
  const connection = getLocalStorage(key);

  if (connection?.token) {
    return connection;
  }

  const apiKeys = getApiKeysFromCookie(document.cookie);
  const token =
    provider === 'github'
      ? apiKeys.GITHUB_API_KEY || apiKeys.VITE_GITHUB_ACCESS_TOKEN
      : apiKeys.GITLAB_API_KEY || apiKeys.VITE_GITLAB_ACCESS_TOKEN;

  if (!token) {
    return connection ?? null;
  }

  const updated = { ...(connection ?? { metadata: { tokenType: 'classic' } }), token };
  setLocalStorage(key, updated);

  return updated;
}

/**
 * Async variant of {@link resolveDeployConnection} that also asks the server
 * for a token when the connection was auto-initialized from the server
 * environment (localStorage keeps `token: ''` and the apiKeys cookie has no
 * entry). See `/api/github-deploy-token`.
 */
export async function ensureDeployConnection(provider: 'github' | 'gitlab') {
  const resolved = resolveDeployConnection(provider);

  if (resolved?.token || provider !== 'github') {
    return resolved;
  }

  try {
    const response = await fetch('/api/github-deploy-token');

    if (!response.ok) {
      return resolved;
    }

    const data = (await response.json()) as { token?: string };

    if (!data.token) {
      return resolved;
    }

    const updated = {
      ...(resolved ?? { metadata: { tokenType: 'classic' } }),
      token: data.token,
    };
    setLocalStorage(`${provider}_connection`, updated);

    return updated;
  } catch {
    return resolved;
  }
}
