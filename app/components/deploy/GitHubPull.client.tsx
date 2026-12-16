import { useStore } from '@nanostores/react';
import { atom } from 'nanostores';
import { toast } from 'react-toastify';
// eslint-disable-next-line unicorn/prefer-node-protocol
import { Buffer } from 'buffer';

import { useGit } from '~/lib/hooks/useGit';
import { openDatabase, setSnapshot } from '~/lib/persistence/db';
import { getCachedSnapshot } from '~/lib/persistence/chatCache';
import { chatId as chatIdAtom, chatMetadata } from '~/lib/persistence/useChatHistory';import { resolveGithubToken } from '~/lib/stores/github';
import { workbenchStore } from '~/lib/stores/workbench';
import { webcontainer } from '~/lib/webcontainer';
import { path } from '~/utils/path';

/*
 * Pull-from-GitHub support for the Deploy menu.
 *
 * - `handleGitHubPull` re-syncs the current WebContainer with the repository
 *   the chat was imported from (metadata.gitUrl): the workdir is wiped and
 *   freshly cloned with the connection / env token, the workbench file map
 *   is rebuilt, and the chat snapshot is re-persisted so the updated files
 *   survive a reload.
 * - `checkUpstreamChanges` compares the repo's branch HEAD with the SHA
 *   recorded at the last pull/deploy and flips `upstreamChanged` — the badge
 *   shown on the Pull menu item (variant C of the sync UX).
 */

export const upstreamChanged = atom(false);

interface ParsedRepo {
  owner: string;
  repo: string;
}

function parseGithubRepo(url: string): ParsedRepo | undefined {
  if (!url.includes('github.com')) {
    return undefined;
  }

  try {
    const parts = new URL(url).pathname.replace(/\.git$/, '').split('/').filter(Boolean);

    if (parts.length >= 2) {
      return { owner: parts[0], repo: parts[1] };
    }
  } catch {
    // not a parseable URL
  }

  return undefined;
}

function syncShaKey({ owner, repo }: ParsedRepo, branch: string): string {
  return `bolt_github_sync:${owner}/${repo}:${branch}`;
}

/** The repo's default branch, used when the chat metadata has no branch. */
async function fetchDefaultBranch({ owner, repo }: ParsedRepo, token: string | undefined): Promise<string> {
  try {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: {
        Accept: 'application/vnd.github.v3+json',
        ...(token && { Authorization: `Bearer ${token}` }),
        'User-Agent': 'bolt.diy-app',
      },
    });

    if (response.ok) {
      const data = (await response.json()) as { default_branch?: string };

      if (data.default_branch) {
        return data.default_branch;
      }
    }
  } catch (error) {
    console.warn('Could not fetch the default branch:', error);
  }

  return 'main';
}

async function fetchUpstreamHead(
  { owner, repo }: ParsedRepo,
  branch: string,
  token: string | undefined,
): Promise<string | undefined> {
  try {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits/${branch}`, {
      headers: {
        Accept: 'application/vnd.github.v3+json',
        ...(token && { Authorization: `Bearer ${token}` }),
        'User-Agent': 'bolt.diy-app',
      },
    });

    if (!response.ok) {
      return undefined;
    }

    return ((await response.json()) as { sha?: string }).sha;
  } catch (error) {
    console.warn('Could not fetch the upstream GitHub HEAD:', error);

    return undefined;
  }
}

export function useGitHubPull() {
  const metadata = useStore(chatMetadata);
  const { gitClone } = useGit();

  const parseCurrentRepo = () => {
    const url = metadata?.gitUrl;

    if (!url) {
      return undefined;
    }

    const parsed = parseGithubRepo(url);

    if (!parsed) {
      return undefined;
    }

    return { ...parsed, url, branch: metadata?.gitBranch || undefined };
  };

  /** Variant C: compare the branch HEAD with the SHA recorded at the last sync. */
  const checkUpstreamChanges = async () => {
    const current = parseCurrentRepo();

    if (!current) {
      upstreamChanged.set(false);

      return;
    }

    const recordedSha = localStorage.getItem(syncShaKey(current, current.branch ?? 'default'));

    if (!recordedSha) {
      // Never synced from this deployment — nothing to compare against
      upstreamChanged.set(false);

      return;
    }

    const token = await resolveGithubToken();
    const branch = current.branch || (await fetchDefaultBranch(current, token));
    const headSha = await fetchUpstreamHead(current, branch, token);

    if (headSha) {
      upstreamChanged.set(headSha !== recordedSha);
    }
  };

  /** Variant A: replace the workspace with a fresh clone of the repo. */
  const handleGitHubPull = async () => {
    const current = parseCurrentRepo();

    if (!current) {
      toast.error('This chat is not linked to a GitHub repository');

      return false;
    }

    const token = await resolveGithubToken();

    if (!token) {
      toast.error('Could not resolve a GitHub token for pulling');

      return false;
    }

    try {
      const container = await webcontainer;

      /*
       * The clone reuses the same workdir, which must be cleared of tracked
       * content. WebContainer fs paths are relative to the workdir — '/' is
       * the workspace root here.
       *
       * `node_modules` is preserved: a running dev server loses its modules
       * the moment they are deleted ("Failed to resolve import
       * react/jsx-dev-runtime"), and reinstalling after every pull would be
       * unacceptable. Local `.env*` files survive too — they are deployment
       * configuration the repository does not track.
       */
      /*
       * Dependency manifests are compared after the clone: when they changed,
       * the preserved node_modules may be out of sync with the new lockfile.
       */
      const readRootFile = (file: string) =>
        container.fs.readFile(file, 'utf-8').catch(() => undefined);
      const previousPackageJson = await readRootFile('package.json');
      const previousLockfile = await readRootFile('package-lock.json');

      const preserve = new Set(['node_modules', '.env', '.env.local']);
      const entries = await container.fs.readdir('/');

      for (const entry of entries) {
        if (preserve.has(entry)) {
          continue;
        }

        await container.fs.rm(entry, { recursive: true, force: true });
      }

      const { workdir, data } = await gitClone(current.url, { token, branch: current.branch });

      const branch = current.branch || (await fetchDefaultBranch(current, token));

      // Rebuild the workbench file map from the fresh clone
      const filesMap: Record<string, { type: 'folder' } | { type: 'file'; content: string; isBinary: boolean }> = {};

      for (const [relativePath, file] of Object.entries(data)) {
        const fullPath = path.join(workdir, relativePath);

        const parts = fullPath.split('/');

        for (let index = 2; index < parts.length - 1; index++) {
          const folderPath = parts.slice(0, index + 1).join('/');

          if (!filesMap[folderPath]) {
            filesMap[folderPath] = { type: 'folder' };
          }
        }

        if (file.data instanceof Uint8Array) {
          filesMap[fullPath] = {
            type: 'file',
            content: Buffer.from(file.data).toString('base64'),
            isBinary: true,
          };
        } else {
          filesMap[fullPath] = { type: 'file', content: file.data, isBinary: false };
        }
      }

      workbenchStore.files.set(filesMap);

      // Re-persist the chat snapshot so the pulled files survive a reload
      const chatRecordId = chatIdAtom.get();

      if (chatRecordId) {
        try {
          const db = await openDatabase();
          const existing = db ? await getCachedSnapshot(db, chatRecordId) : undefined;

          if (db) {
            await setSnapshot(db, chatRecordId, {
              chatIndex: existing?.chatIndex ?? chatRecordId,
              files: filesMap,
              preserveMessagesOnRestore: existing?.preserveMessagesOnRestore,
            });
          }
        } catch (error) {
          console.warn('Could not update the chat snapshot after pull:', error);
        }
      }

      // Record the sync SHA so upstream-change detection has a baseline
      const headSha = await fetchUpstreamHead(current, branch, token);

      if (headSha) {
        localStorage.setItem(syncShaKey(current, branch), headSha);
      }

      upstreamChanged.set(false);

      toast.success(`Workspace updated from ${current.owner}/${current.repo} (${branch})`);

      const dependenciesChanged =
        previousPackageJson !== data['package.json']?.data || previousLockfile !== data['package-lock.json']?.data;

      if (dependenciesChanged) {
        toast.info('Dependencies may have changed — run `npm install` in the terminal and restart the dev server.', {
          autoClose: 10000,
        });
      }

      return true;
    } catch (error) {
      console.error('GitHub pull error:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to pull from GitHub');

      return false;
    }
  };

  return { handleGitHubPull, checkUpstreamChanges, parseCurrentRepo };
}
