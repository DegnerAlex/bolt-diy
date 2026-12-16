/*
 * Compatibility re-exports.
 *
 * The canonical GitHub connection store lives in `./githubConnection` — the
 * two stores used to be duplicated and drifted apart (both wrote the same
 * `github_connection` localStorage entry with different behavior). All names
 * below keep their original semantics, so existing consumers need no changes.
 */
export {
  githubConnection,
  githubConnectionAtom,
  isGitHubConnected,
  isGitHubConnecting,
  isGitHubLoadingStats,
  githubStatsSummary,
  githubConnectionStore,
  isConnecting,
  isFetchingStats,
  initializeGitHubConnection,
  updateGitHubConnection,
  fetchGitHubStatsViaAPI,
  resolveGithubToken,
} from './githubConnection';
