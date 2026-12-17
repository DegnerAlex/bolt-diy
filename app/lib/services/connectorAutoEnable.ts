import { activateConnector } from './connectorActivation';
import { initializeGitHubConnection } from '~/lib/stores/githubConnection';
import { useMCPStore } from '~/lib/stores/mcp';

/*
 * Auto-enable connectors that are configured via server-side environment
 * variables. Mirrors the provider auto-enable behavior in
 * `app/lib/stores/settings.ts`: the first load turns the connector on and
 * records it as auto-enabled, and later manual "off" switches are never
 * overridden.
 *
 * The browser cannot see runtime env (VITE_* variables reach the client
 * bundle only when baked at build time), so availability is detected
 * server-side via /api/connectors-config.
 */

const AUTO_ENABLED_KEY = 'bolt_connectors_env_enabled';
const isBrowser = typeof window !== 'undefined';

function previouslyAutoEnabled(): string[] {
  try {
    return JSON.parse(localStorage.getItem(AUTO_ENABLED_KEY) || '[]') as string[];
  } catch {
    return [];
  }
}

type AutoEnableResult = 'done' | 'retry';

export async function autoEnableEnvConnectors(): Promise<AutoEnableResult> {
  if (!isBrowser) {
    return 'done';
  }

  let response: Response;

  try {
    response = await fetch('/api/connectors-config');
  } catch (error) {
    console.error('Error fetching connector env config:', error);

    return 'retry';
  }

  // 401 = not logged in yet (the request runs behind the auth gate)
  if (response.status === 401) {
    return 'retry';
  }

  if (!response.ok) {
    return 'retry';
  }

  const data = (await response.json()) as { github?: { configured?: boolean } };

  if (!data.github?.configured) {
    return 'done';
  }

  const wasAutoEnabled = previouslyAutoEnabled();
  const { settings, setConnectorEnabled } = useMCPStore.getState();

  if (!settings.connectorEnabled.github) {
    // Respect a manual "off" recorded after a previous auto-enable.
    if (wasAutoEnabled.includes('github')) {
      return 'done';
    }

    // Server-side credential path: activates with the env token
    // (`ensureServerCredential('/api/github-user')`).
    await activateConnector('github');
    setConnectorEnabled('github', true);

    /*
     * Initialize the connection right away (fetch the user from the
     * server-side token): ChatBox auto-disables connectors whose
     * connection is unavailable — without the user loaded, the flag
     * would be flipped off right after this enable.
     */
    await initializeGitHubConnection();
  }

  if (!wasAutoEnabled.includes('github')) {
    localStorage.setItem(AUTO_ENABLED_KEY, JSON.stringify([...wasAutoEnabled, 'github']));
  }

  return 'done';
}

/*
 * The first attempt may run on the login page, before the session cookie
 * exists (401), and after logging in React Router navigates client-side —
 * no module reload, no second run. A short retry loop bridges that gap:
 * once a request succeeds (or the connector was enabled / manually turned
 * off), the loop stops for good.
 */
function scheduleAutoEnable(attemptsLeft: number) {
  setTimeout(() => {
    void (async () => {
      const result = await autoEnableEnvConnectors();

      if (result === 'retry' && attemptsLeft > 1) {
        scheduleAutoEnable(attemptsLeft - 1);
      }
    })();
  }, 2500);
}

/**
 * Schedule the auto-enable loop. Called explicitly from `app/root.tsx` —
 * a side-effect-only import of this module is tree-shaken away in the
 * production bundle (`sideEffects: false` in package.json), which silently
 * disabled the whole feature there.
 */
export function initConnectorAutoEnable() {
  if (!isBrowser) {
    return;
  }

  scheduleAutoEnable(5);
}
