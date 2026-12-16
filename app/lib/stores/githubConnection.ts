import { atom, computed } from 'nanostores';
import { removeSecureCookie, setSecureCookie } from '~/lib/api/secure-cookies';
import { gitHubApiService } from '~/lib/services/githubApiService';
import { logStore } from './logs';
import type { GitHubConnectionState } from '~/types/GitHub';
import { calculateStatsSummary } from '~/utils/githubStats';

/*
 * The single GitHub connection store.
 *
 * This used to be two parallel stores (`./github.ts` and this file) that both
 * kept state in the same `github_connection` localStorage entry with
 * different initialization and persistence behavior, so they could drift
 * apart within a single session. Everything now lives here; `./github.ts`
 * only re-exports names for compatibility.
 *
 * Note: this store is about the GitHub *repository* connection (import,
 * deploy). The GitHub *Models* LLM provider keeps using the generic apiKeys
 * mechanism (`GITHUB_API_KEY`) and is intentionally separate.
 */

// Optional client-side token from the environment. VITE_ variables are
// embedded into the client bundle by design of this deployment setup.
const envToken = import.meta.env?.VITE_GITHUB_ACCESS_TOKEN;
const envTokenType = import.meta.env?.VITE_GITHUB_TOKEN_TYPE;

const githubConnectionAtom = atom<GitHubConnectionState>({
  user: null,
  token: envToken || '',
  metadata: {
    tokenType:
      envTokenType === 'classic' || envTokenType === 'fine-grained'
        ? (envTokenType as 'classic' | 'fine-grained')
        : 'classic',
  },
});

// Initialize connection from localStorage on startup
function initializeConnection() {
  try {
    const savedConnection = localStorage.getItem('github_connection');

    if (savedConnection) {
      const parsed = JSON.parse(savedConnection);

      // Migrate old format: move tokenType to metadata
      if (parsed.tokenType && !parsed.metadata) {
        parsed.metadata = {
          tokenType: parsed.tokenType,
        };
        delete parsed.tokenType;
      }

      // Ensure metadata.tokenType is set
      if (!parsed.metadata?.tokenType) {
        parsed.metadata = {
          ...parsed.metadata,
          tokenType: 'classic',
        };
      }

      // Only set if we have a valid user
      if (parsed.user) {
        githubConnectionAtom.set(parsed);
      }
    }
  } catch (error) {
    console.error('Error initializing GitHub connection:', error);
    localStorage.removeItem('github_connection');
  }
}

// Initialize on module load (client-side only)
if (typeof window !== 'undefined') {
  initializeConnection();
}

/**
 * Update the connection state and persist it to localStorage (kept from the
 * former `github.ts` store, so existing consumers keep working).
 */
export const updateGitHubConnection = (updates: Partial<GitHubConnectionState>) => {
  const currentState = githubConnectionAtom.get();
  const newState = { ...currentState, ...updates };
  githubConnectionAtom.set(newState);

  // Persist to localStorage
  if (typeof window !== 'undefined') {
    localStorage.setItem('github_connection', JSON.stringify(newState));
  }
};

// Computed store for checking if connected
export const isGitHubConnected = computed(githubConnectionAtom, (connection) => !!connection.user);

// Computed store for GitHub stats summary
export const githubStatsSummary = computed(githubConnectionAtom, (connection) => {
  if (!connection.stats) {
    return null;
  }

  return calculateStatsSummary(connection.stats);
});

// Connection status atoms (the two pairs track the same concerns and are
// always kept in sync by the flows below; both names are kept for
// compatibility with their original consumers)
export const isConnecting = atom(false);
export const isFetchingStats = atom(false);
export const isGitHubConnecting = atom(false);
export const isGitHubLoadingStats = atom(false);

// Initialize connection via the server-side API (former `github.ts`)
export async function initializeGitHubConnection() {
  const currentState = githubConnectionAtom.get();

  // If we already have a connection, don't override it
  if (currentState.user) {
    return;
  }

  try {
    isConnecting.set(true);
    isGitHubConnecting.set(true);

    const response = await fetch('/api/github-user');

    if (!response.ok) {
      if (response.status === 401) {
        // No server-side token available, skip initialization
        return;
      }

      throw new Error(`Failed to connect to GitHub: ${response.statusText}`);
    }

    const userData = await response.json();

    // Update the connection state (no token stored client-side)
    const connectionData: Partial<GitHubConnectionState> = {
      user: userData as any,
      token: '', // Token stored server-side only
      metadata: {
        tokenType: 'classic',
      },
    };

    // Update the store (persists to localStorage)
    updateGitHubConnection(connectionData);

    // Fetch initial stats
    await fetchGitHubStatsViaAPI();

    logStore.logSystem('GitHub connection initialized successfully');
  } catch (error) {
    console.error('Error initializing GitHub connection:', error);
    logStore.logError('Failed to initialize GitHub connection', { error });
  } finally {
    isConnecting.set(false);
    isGitHubConnecting.set(false);
  }
}

/**
 * Token for client-side git operations (clone / push), in priority order:
 *
 * 1. the connection's own token (entered by the user in Settings);
 * 2. the server-side token (`VITE_GITHUB_ACCESS_TOKEN` et al.) via
 *    /api/github-deploy-token — needed when the connection was
 *    auto-initialized from the server environment, which stores
 *    `token: ''` client-side on purpose.
 *
 * Returns undefined when neither is available, so callers fall back to
 * public-repository (or saved-credentials) behavior.
 */
export async function resolveGithubToken(): Promise<string | undefined> {
  const connectionToken = githubConnectionAtom.get().token;

  if (connectionToken) {
    return connectionToken;
  }

  try {
    const response = await fetch('/api/github-deploy-token');

    if (!response.ok) {
      return undefined;
    }

    const data = (await response.json()) as { token?: string };

    return data.token || undefined;
  } catch (error) {
    console.error('Could not resolve the server-side GitHub token:', error);

    return undefined;
  }
}

// Fetch GitHub stats via server-side API (former `github.ts`)
export async function fetchGitHubStatsViaAPI() {  try {
    isFetchingStats.set(true);

    const response = await fetch('/api/github-user', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'get_repos' }),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch repositories: ${response.status}`);
    }

    const data = (await response.json()) as { repos: any[] };
    const repos = data.repos || [];

    const currentState = githubConnectionAtom.get();
    updateGitHubConnection({
      ...currentState,
      stats: {
        repos,
        recentActivity: [],
        languages: {},
        totalGists: 0,
        publicRepos: repos.filter((r: any) => !r.private).length,
        privateRepos: repos.filter((r: any) => r.private).length,
        stars: repos.reduce((sum: number, r: any) => sum + (r.stargazers_count || 0), 0),
        forks: repos.reduce((sum: number, r: any) => sum + (r.forks_count || 0), 0),
        totalStars: repos.reduce((sum: number, r: any) => sum + (r.stargazers_count || 0), 0),
        totalForks: repos.reduce((sum: number, r: any) => sum + (r.forks_count || 0), 0),
        followers: 0,
        publicGists: 0,
        privateGists: 0,
        lastUpdated: new Date().toISOString(),
        organizations: [],
        totalBranches: 0,
        totalContributors: 0,
        totalIssues: 0,
        totalPullRequests: 0,
        mostUsedLanguages: [],
      },
    });

    logStore.logSystem('GitHub stats fetched successfully');
  } catch (error) {
    console.error('GitHub API Error:', error);
    logStore.logError('Failed to fetch GitHub stats', { error });
  } finally {
    isFetchingStats.set(false);
  }
}

// GitHub connection store methods
export const githubConnectionStore = {
  // Get current connection
  get: () => githubConnectionAtom.get(),

  // Connect to GitHub
  async connect(token: string, tokenType: 'classic' | 'fine-grained' = 'classic'): Promise<void> {
    if (isGitHubConnecting.get()) {
      throw new Error('Connection already in progress');
    }

    isGitHubConnecting.set(true);
    isConnecting.set(true);

    try {
      // Fetch user data
      const { user, rateLimit } = await gitHubApiService.fetchUser(token, tokenType);

      // Create connection object
      const connection: GitHubConnectionState = {
        user,
        token,
        metadata: {
          tokenType,
          rateLimit,
        },
      };

      // Set cookies for client-side access
      setSecureCookie('githubUsername', user.login);
      setSecureCookie('githubToken', token);
      setSecureCookie('git:github.com', JSON.stringify({ username: token, password: 'x-oauth-basic' }));

      // Update the store (persists to localStorage)
      updateGitHubConnection(connection);

      logStore.logInfo('Connected to GitHub', {
        type: 'system',
        message: `Connected to GitHub as ${user.login}`,
      });

      // Fetch stats in background
      this.fetchStats().catch((error) => {
        console.error('Failed to fetch initial GitHub stats:', error);
      });
    } catch (error) {
      console.error('Failed to connect to GitHub:', error);
      logStore.logError(`GitHub authentication failed: ${error instanceof Error ? error.message : 'Unknown error'}`, {
        type: 'system',
        message: 'GitHub authentication failed',
      });
      throw error;
    } finally {
      isGitHubConnecting.set(false);
      isConnecting.set(false);
    }
  },

  // Disconnect from GitHub
  disconnect(): void {
    // Clear atom and localStorage
    updateGitHubConnection({
      user: null,
      token: '',
      metadata: {
        tokenType: 'classic',
      },
    });
    localStorage.removeItem('github_connection');

    // Clear cookies
    removeSecureCookie('githubUsername');
    removeSecureCookie('githubToken');
    removeSecureCookie('git:github.com');

    // Clear API service cache
    gitHubApiService.clearCache();

    logStore.logInfo('Disconnected from GitHub', {
      type: 'system',
      message: 'Disconnected from GitHub',
    });
  },

  // Fetch GitHub stats
  async fetchStats(): Promise<void> {
    const connection = githubConnectionAtom.get();

    if (!connection.user || !connection.token) {
      throw new Error('Not connected to GitHub');
    }

    if (isGitHubLoadingStats.get()) {
      return; // Already loading
    }

    isGitHubLoadingStats.set(true);
    isFetchingStats.set(true);

    try {
      const stats = await gitHubApiService.fetchStats(connection.token, connection.metadata?.tokenType || 'classic');

      // Update connection with stats
      updateGitHubConnection({ stats });

      logStore.logInfo('GitHub stats refreshed', {
        type: 'system',
        message: 'Successfully refreshed GitHub statistics',
      });
    } catch (error) {
      console.error('Failed to fetch GitHub stats:', error);

      // If the error is due to expired token, disconnect
      if (error instanceof Error && error.message.includes('401')) {
        logStore.logError('GitHub token has expired', {
          type: 'system',
          message: 'GitHub token has expired. Please reconnect your account.',
        });
        this.disconnect();
      }

      throw error;
    } finally {
      isGitHubLoadingStats.set(false);
      isFetchingStats.set(false);
    }
  },

  // Update token type
  updateTokenType(tokenType: 'classic' | 'fine-grained'): void {
    updateGitHubConnection({
      metadata: {
        ...githubConnectionAtom.get().metadata,
        tokenType,
      },
    });
  },

  // Clear stats cache
  clearCache(): void {
    const connection = githubConnectionAtom.get();

    if (connection.token) {
      gitHubApiService.clearUserCache(connection.token);
    }
  },

  // Subscribe to connection changes
  subscribe: githubConnectionAtom.subscribe.bind(githubConnectionAtom),
};

// Export the atom for direct access
export { githubConnectionAtom };

/** Alias kept for the former `github.ts` consumers. */
export const githubConnection = githubConnectionAtom;
