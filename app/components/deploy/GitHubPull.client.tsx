import { useStore } from '@nanostores/react';
import { atom } from 'nanostores';
import { useCallback } from 'react';
import { toast } from 'react-toastify';
// eslint-disable-next-line unicorn/prefer-node-protocol
import { Buffer } from 'buffer';

import { useGit } from '~/lib/hooks/useGit';
import type { ActionCallbackData } from '~/lib/runtime/message-parser';
import { openDatabase, setSnapshot } from '~/lib/persistence/db';
import { getCachedSnapshot } from '~/lib/persistence/chatCache';
import { chatId as chatIdAtom, chatMetadata } from '~/lib/persistence/useChatHistory';
import { resolveGithubToken } from '~/lib/stores/github';
import { workbenchStore } from '~/lib/stores/workbench';
import { webcontainer } from '~/lib/webcontainer';
import { path } from '~/utils/path';
import { buildImportFiles } from '~/utils/git-import';

/*
 * Pull-from-GitHub support for the Deploy menu.
 *
 * Pull keeps the CURRENT chat: the WebContainer workdir is wiped (except
 * local .env files) and freshly cloned with the connection/env token — the
 * same clone used by the repository import, filtered through the same
 * `buildImportFiles` pipeline — then `npm install` runs through the artifact
 * runner, the dev server starts again, and the chat snapshot is re-persisted,
 * so the pulled files survive a reload.
 *
 * The upstream-change badge (variant C) compares the branch HEAD with the SHA
 * recorded at the last sync.
 */

export const upstreamChanged = atom(false);

/**
 * The branch a pull is currently switching to (null = idle). Lives at the
 * module level ON PURPOSE: the wipe inside a pull kills the running preview
 * server, the header buttons unmount/remount, and component state would be
 * lost mid-switch — the button would re-enable with the old branch.
 */
export const pullInProgress = atom<string | null>(null);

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

  const gitUrl = metadata?.gitUrl;
  const gitBranch = metadata?.gitBranch;

  const parseCurrentRepo = useCallback(() => {
    const url = gitUrl;

    if (!url) {
      return undefined;
    }

    const parsed = parseGithubRepo(url);

    if (!parsed) {
      return undefined;
    }

    return { ...parsed, url, branch: gitBranch || undefined };
  }, [gitUrl, gitBranch]);

  /** Variant C: compare the branch HEAD with the SHA recorded at the last sync. */
  const checkUpstreamChanges = useCallback(async () => {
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
  }, [parseCurrentRepo]);

  /** Runs a shell command through the same artifact machinery the deploy build uses. */
  const runScript = async (script: string) => {
    const actionData: ActionCallbackData = {
      messageId: 'github pull',
      artifactId: 'pull-github-project',
      actionId: 'pull-' + Date.now(),
      action: {
        type: 'build' as const,
        content: script,

        // `npm install` is infrastructure, not an application build: without
        // this flag the runner fires the deploy-alert chain and the user is
        // offered Build/Deploy buttons for an install.
        silent: true,
      },
    };

    const artifact = ensurePullArtifact();
    artifact.runner.addAction(actionData);
    await artifact.runner.runAction(actionData);

    return artifact.runner.buildOutput;
  };

  /**
   * Starts the dev server as a non-blocking `start` action — the same way
   * the model starts it after the project setup.
   */
  const startDevServer = async (command: string) => {
    const artifact = ensurePullArtifact();

    const actionData: ActionCallbackData = {
      messageId: 'github pull',
      artifactId: 'pull-github-project',
      actionId: 'pull-start-' + Date.now(),
      action: {
        type: 'start' as const,
        content: command,
      },
    };

    artifact.runner.addAction(actionData);
    await artifact.runner.runAction(actionData);
  };

  const ensurePullArtifact = () => {
    const deploymentId = 'pull-github-project';
    const existing = workbenchStore.artifacts.get()[deploymentId];

    if (!existing) {
      workbenchStore.addArtifact({
        id: deploymentId,
        messageId: deploymentId,
        title: 'GitHub Pull',
        type: 'standalone',
      });
    }

    /*
     * Use the pull artifact's own runner: attaching install/start actions to
     * the first (import) artifact would leave its setup state stuck at
     * "Project Setup Failed" after a failed first install attempt.
     */
    return workbenchStore.artifacts.get()[deploymentId];
  };

  /**
   * Variant A + C: replace the workspace with a fresh clone, in the current
   * chat. `branchOverride` switches the chat to another branch: the wipe +
   * clone target it and the chat metadata is updated, so subsequent
   * deploys/pulls target the same branch.
   */
  const handleGitHubPull = async (branchOverride?: string) => {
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
      const branch = branchOverride || current.branch || (await fetchDefaultBranch(current, token));

      pullInProgress.set(branch);

      const container = await webcontainer;

      /*
       * Local `.env*` files are deployment configuration the repository
       * does not track — read them BEFORE the reset (the reset wipes the
       * whole workdir) and restore them after the clone.
       */
      const preservedEnv: Record<string, string> = {};

      for (const name of ['.env', '.env.local']) {
        try {
          const content = await container.fs.readFile(name, 'utf-8');

          if (content) {
            preservedEnv[name] = content;
          }
        } catch {
          // no such local env file
        }
      }

      /*
       * Stop the old branch cleanly: the running dev server would keep a
       * stale module graph, hold the port and crash on the wiped files
       * (vite import-analysis errors). `resetWorkbench` is the same proven
       * machinery a chat switch uses: it aborts the running actions, stops
       * the bolt shell command and empties the container.
       */
      await workbenchStore.resetWorkbench();

      const { workdir, data } = await gitClone(current.url, { token, branch });

      // The local deployment configuration wins over a tracked .env
      for (const [name, content] of Object.entries(preservedEnv)) {
        await container.fs.writeFile(name, content).catch(() => {});
      }

      /*
       * Rebuild the workbench file map exactly like the repository import:
       * `buildImportFiles` filters .git internals / node_modules / caches and
       * splits text files from base64 binaries. Feeding raw clone output
       * (including .git objects) into the store broke the file tree.
       */
      const { files: importedFiles } = buildImportFiles(data, { importBinaries: true });

      const filesMap: Record<string, { type: 'folder' } | { type: 'file'; content: string; isBinary: boolean }> = {};

      for (const file of importedFiles) {
        const fullPath = path.join(workdir, file.path);

        const parts = fullPath.split('/');

        for (let index = 2; index < parts.length - 1; index++) {
          const folderPath = parts.slice(0, index + 1).join('/');

          if (!filesMap[folderPath]) {
            filesMap[folderPath] = { type: 'folder' };
          }
        }

        filesMap[fullPath] = { type: 'file', content: file.content, isBinary: file.binary };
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

      // The chat now tracks the pulled branch: deploys and further pulls target it
      // eslint-disable-next-line no-console
      console.log('[pull] metadata set to branch:', branch, new Error().stack?.split('\n').slice(1, 3).join(' | '));
      chatMetadata.set({ ...metadata, gitUrl: current.url, gitBranch: branch });

      /*
       * Surface the pull in the chat the same way a fresh repository import
       * looks: the chat receives the artifact message with the pulled files
       * and the detected setup commands.
       */
      window.dispatchEvent(
        new CustomEvent('bolt:pull-complete', {
          detail: { repoUrl: current.url, branch, workdir, files: importedFiles },
        }),
      );

      /*
       * The subsequent scripts, mirroring the repository import flow:
       * reinstall the dependencies (node_modules was wiped with the
       * workspace) and start the dev server again.
       */
      const packageJsonEntry = importedFiles.find((file) => file.path === 'package.json');
      let devScript: string | undefined;

      if (packageJsonEntry) {
        toast.info('Reinstalling dependencies (npm install)…', { autoClose: 5000 });

        /*
         * Heavy dependency trees occasionally fail inside the WebContainer
         * with transient fs errors (npm error EIO mid-install). Each retry
         * reuses the warm npm cache, so attempts get progressively faster;
         * the legacy-peer-deps pass covers ERESOLVE conflicts (pnpm/yarn
         * project origins).
         */
        const installAttempts = [
          'npm install --no-audit --no-fund',
          'npm install --no-audit --no-fund --legacy-peer-deps',
          'npm install --no-audit --no-fund --legacy-peer-deps',
        ];

        let buildOutput: { exitCode: number; output: string } | undefined;

        for (const command of installAttempts) {
          buildOutput = await runScript(command);

          if (buildOutput?.exitCode === 0) {
            break;
          }

          // Let the container fs settle before the next attempt
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }

        if (buildOutput && buildOutput.exitCode !== 0) {
          const outputTail = buildOutput.output ? `: ${buildOutput.output.slice(-500)}` : ' (no output)';

          toast.warning(`Pulled, but \`npm install\` failed${outputTail}`, {
            autoClose: 15000,
          });
        } else {
          try {
            const scripts = (JSON.parse(packageJsonEntry.content) as { scripts?: Record<string, string> }).scripts ?? {};

            // The KEY is the script name for `npm run <name>`: "dev" first,
            // "start" as the fallback (the VALUE, e.g. "vite", is what the
            // script runs — not what npm should be invoked with).
            devScript = scripts.dev !== undefined ? 'dev' : scripts.start !== undefined ? 'start' : undefined;
          } catch {
            // unparsable package.json — nothing to start
          }
        }
      }

      if (devScript) {
        await startDevServer(`npm run ${devScript}`);
      }

      toast.success(`Workspace updated from ${current.owner}/${current.repo} (${branch})`);

      return true;
    } catch (error) {
      console.error('GitHub pull error:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to pull from GitHub');

      return false;
    } finally {
      pullInProgress.set(null);
    }
  };

  return { handleGitHubPull, checkUpstreamChanges, parseCurrentRepo };
}
