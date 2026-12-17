import { useStore } from '@nanostores/react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';

import { Dialog, DialogButton, DialogDescription, DialogRoot, DialogTitle } from '~/components/ui/Dialog';
import { useGitHubPull, pullInProgress, upstreamChanged } from '~/components/deploy/GitHubPull.client';
import { githubDeploymentService } from '~/components/deploy/services/githubDeploymentService';
import { chatMetadata } from '~/lib/persistence/useChatHistory';
import { resolveGithubToken } from '~/lib/stores/github';
import { isGitHubConnected } from '~/lib/stores/githubConnection';
import { useMCPStore } from '~/lib/stores/mcp';
import { streamingState } from '~/lib/stores/streaming';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';
import { classNames } from '~/utils/classNames';

interface BranchInfo {
  name: string;
  sha: string;
  protected: boolean;
  isDefault: boolean;
}

/**
 * The GitHub menu button (left of Deploy): branch switching (with a pull),
 * new-branch creation from the current workspace content, and a shortcut to
 * the linked repository on github.com. Only rendered when the GitHub
 * connector is enabled and connected, and the chat is linked to a repository.
 */
export const GithubMenuButton = () => {
  const connectorEnabled = useMCPStore((state) => state.settings.connectorEnabled.github);
  const githubConnected = useStore(isGitHubConnected);
  const metadata = useStore(chatMetadata);
  const files = useStore(workbenchStore.files);
  const isStreaming = useStore(streamingState);

  const { handleGitHubPull, checkUpstreamChanges } = useGitHubPull();
  const upstreamHasChanges = useStore(upstreamChanged);

  /*
   * Module-level state: a pull kills the running preview (its files are
   * wiped), the header buttons unmount/remount, and component state would
   * drop the spinner mid-switch.
   */
  const switchingTo = useStore(pullInProgress);
  const [menuOpen, setMenuOpen] = useState(false);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [showBranchConfirm, setShowBranchConfirm] = useState(false);
  const [pendingBranch, setPendingBranch] = useState<string | null>(null);
  const [showNewBranchDialog, setShowNewBranchDialog] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [creating, setCreating] = useState(false);

  const repoFullName = useMemo(() => {
    const url = metadata?.gitUrl;

    if (!url || !url.includes('github.com')) {
      return undefined;
    }

    try {
      const parts = new URL(url).pathname.replace(/\.git$/, '').split('/').filter(Boolean);

      if (parts.length >= 2) {
        return `${parts[0]}/${parts[1]}`;
      }
    } catch {
      // not a parseable URL
    }

    return undefined;
  }, [metadata?.gitUrl]);

  useEffect(() => {
    if (connectorEnabled && repoFullName) {
      void checkUpstreamChanges();
    }
  }, [checkUpstreamChanges, connectorEnabled, repoFullName]);

  const visible = Boolean(connectorEnabled && githubConnected && repoFullName && !isStreaming);

  const loadBranches = useCallback(async () => {
    if (!repoFullName) {
      return;
    }

    const [owner, repo] = repoFullName.split('/');

    setLoadingBranches(true);

    try {
      const response = await fetch(`/api/github-branches?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = (await response.json()) as { branches?: BranchInfo[] };
      setBranches(data.branches ?? []);
    } catch (error) {
      console.error('Could not load branches:', error);
      toast.error('Could not load the branch list');
    } finally {
      setLoadingBranches(false);
    }
  }, [repoFullName]);

  useEffect(() => {
    if (menuOpen) {
      void loadBranches();
    }
  }, [menuOpen, loadBranches]);

  const handleSwitchBranch = async (branch: string) => {
    // Clicking the ACTIVE branch pulls its latest updates — but only makes
    // sense when the upstream actually moved (the red badge). Re-pulling
    // identical content would wipe the workspace and reinstall dependencies
    // for nothing.
    if (branch === currentBranch) {
      setMenuOpen(false);

      if (upstreamHasChanges) {
        setPendingBranch(branch);
        setShowBranchConfirm(true);
      } else {
        toast.info(`Already on ${branch} — no new commits to pull`);
      }

      return;
    }

    // Switching branches replaces the workspace — confirm first, the same
    // way the pull does, because unpushed changes will be lost.
    setPendingBranch(branch);
    setShowBranchConfirm(true);
    setMenuOpen(false);
  };

  const confirmBranchSwitch = async () => {
    if (!pendingBranch) {
      return;
    }

    setShowBranchConfirm(false);

    // handleGitHubPull owns the busy state (pullInProgress) — set at start,
    // cleared when the whole wipe/clone/install/start chain finishes.
    await handleGitHubPull(pendingBranch);

    setPendingBranch(null);
  };

  const handleCreateBranch = async () => {
    const name = newBranchName.trim().replace(/\s+/g, '-');

    if (!name || !repoFullName) {
      return;
    }

    setCreating(true);

    const createAndPush = async (token: string) => {
      // The new branch points at the remote HEAD, then the CURRENT workspace
      // content is committed to it — nothing locally is lost.
      try {
        await githubDeploymentService.createBranch(repoFullName, name, token);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        // Already exists — the push below still updates it with the
        // workspace content, so this is not an error.
        if (!/already exists|422/i.test(message)) {
          throw error;
        }
      }

      const workspaceFiles: Record<string, string> = {};

      for (const [filePath, dirent] of Object.entries(files)) {
        if (dirent?.type === 'file') {
          workspaceFiles[filePath.replace(`${WORK_DIR}/`, '')] = dirent.content;
        }
      }

      await githubDeploymentService.pushFiles(
        `https://github.com/${repoFullName}`,
        workspaceFiles,
        token,
        undefined,
        name,
      );
    };

    try {
      const token = await resolveGithubToken();

      if (!token) {
        toast.error('Could not resolve a GitHub token');

        return;
      }

      try {
        await createAndPush(token);
      } catch (error) {
        if (/secondary rate limit/i.test(error instanceof Error ? error.message : String(error))) {
          toast.info('GitHub secondary rate limit — retrying in 30 seconds…', { autoClose: 30000 });
          await new Promise((resolve) => setTimeout(resolve, 30_000));

          await createAndPush(token);
        } else {
          throw error;
        }
      }

      // The chat now tracks the new branch
      if (repoFullName) {
        chatMetadata.set({ ...metadata, gitUrl: `https://github.com/${repoFullName}`, gitBranch: name });
      }

      toast.success(`Branch "${name}" created with the current workspace content`);
      setShowNewBranchDialog(false);
      setNewBranchName('');
      void loadBranches();
    } catch (error) {
      console.error('Branch creation failed:', error);
      toast.error(error instanceof Error ? error.message : 'Could not create the branch');
    } finally {
      setCreating(false);
    }
  };

  const handleOpenOnGithub = () => {
    if (repoFullName) {
      window.open(`https://github.com/${repoFullName}`, '_blank', 'noopener');
    }

    setMenuOpen(false);
  };

  if (!visible) {
    return null;
  }

  const currentBranch = metadata?.gitBranch || branches.find((b) => b.isDefault)?.name;

  return (
    <>
      <div className="flex border border-bolt-elements-borderColor rounded-md overflow-hidden text-sm">
        <DropdownMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenu.Trigger
            disabled={Boolean(switchingTo)}
            className="rounded-md items-center justify-center px-3 py-1.5 text-xs bg-bolt-elements-background-depth-1 text-bolt-elements-textPrimary hover:text-bolt-elements-item-contentAccent [&:is(:disabled,.disabled)]:cursor-not-allowed [&:is(:disabled,.disabled)]:opacity-60 flex gap-1.7"
            title={upstreamHasChanges ? 'GitHub — the repository has new commits' : 'GitHub'}
          >
            <span className="relative flex items-center">
              {switchingTo ? (
                <span className="i-ph:circle-notch animate-spin text-base" />
              ) : (
                <img className="w-4 h-4" height="16" width="16" crossOrigin="anonymous" src="https://cdn.simpleicons.org/github" alt="github" />
              )}
              {!switchingTo && upstreamHasChanges && (
                <span className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-red-500" />
              )}
            </span>
            <span className="max-w-[120px] truncate">{switchingTo ?? currentBranch}</span>
            {!switchingTo && <span className={classNames('i-ph:caret-down transition-transform')} />}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content
            className={classNames(
              'z-[250]',
              'bg-bolt-elements-background-depth-2',
              'rounded-lg shadow-lg',
              'border border-bolt-elements-borderColor',
              'animate-in fade-in-0 zoom-in-95',
              'py-1 min-w-[220px]',
            )}
            sideOffset={5}
            align="end"
          >
            <DropdownMenu.Item
              className="px-4 py-2 text-xs text-bolt-elements-textTertiary cursor-default"
              onSelect={(event) => event.preventDefault()}
            >
              {loadingBranches ? 'Loading branches…' : 'Branches'}
            </DropdownMenu.Item>

            {!loadingBranches &&
              branches.map((branch) => (
                <DropdownMenu.Item
                  key={branch.name}
                  className={classNames(
                    'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2',
                  )}
                  onSelect={() => void handleSwitchBranch(branch.name)}
                >
                  <span className={classNames('i-ph:git-branch text-base', {
                    'text-bolt-elements-item-contentAccent': branch.name === currentBranch,
                    'text-bolt-elements-textTertiary': branch.name !== currentBranch,
                  })} />
                  <span className="flex-1 truncate">{branch.name}</span>
                  {branch.name === currentBranch && upstreamHasChanges && (
                    <span
                      className="h-2 w-2 rounded-full bg-red-500"
                      title="New commits available — click to pull"
                    />
                  )}
                  {branch.isDefault && <span className="text-[10px] text-bolt-elements-textTertiary">default</span>}
                  {switchingTo === branch.name && <span className="text-xs text-bolt-elements-textTertiary">switching…</span>}
                </DropdownMenu.Item>
              ))}

            <DropdownMenu.Separator className="h-px bg-bolt-elements-borderColor my-1" />

            <DropdownMenu.Item
              className="cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2"
              onSelect={(event) => {
                event.preventDefault();
                setShowNewBranchDialog(true);
                setMenuOpen(false);
              }}
            >
              <span className="i-ph:plus text-base" />
              <span className="flex-1">New branch from current content</span>
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2"
              onSelect={handleOpenOnGithub}
            >
              <span className="i-ph:arrow-square-out text-base" />
              <span className="flex-1">Open on GitHub</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </div>

      <DialogRoot
        open={showNewBranchDialog}
        onOpenChange={(open) => {
          if (!open && !creating) {
            setShowNewBranchDialog(false);
            setNewBranchName('');
          }
        }}
      >
        <Dialog className="max-w-[min(480px,calc(100vw-2rem))] p-6">
          <DialogTitle>New branch</DialogTitle>
          <DialogDescription>
            Creates a branch on GitHub and commits the current workspace content to it. The workspace keeps its state
            and the chat switches to the new branch.
          </DialogDescription>
          <label className="mt-4 block text-sm font-medium text-bolt-elements-textPrimary" htmlFor="new-branch-name">
            Branch name
          </label>
          <input
            id="new-branch-name"
            autoFocus
            value={newBranchName}
            onChange={(event) => setNewBranchName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && newBranchName.trim() && !creating) {
                void handleCreateBranch();
              }
            }}
            placeholder="feature/my-branch"
            className="mt-2 w-full rounded-md border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 px-3 py-2 text-sm text-bolt-elements-textPrimary outline-none focus:border-bolt-elements-borderColorActive"
          />
          <div className="mt-5 flex justify-end gap-2">
            <DialogButton
              type="secondary"
              onClick={() => {
                setShowNewBranchDialog(false);
                setNewBranchName('');
              }}
              disabled={creating}
            >
              Cancel
            </DialogButton>
            <DialogButton
              type="primary"
              onClick={() => void handleCreateBranch()}
              disabled={creating || !newBranchName.trim()}
            >
              {creating ? 'Creating…' : 'Create branch'}
            </DialogButton>
          </div>
        </Dialog>
      </DialogRoot>

      {/* Branch-switch confirmation: same overwrite warning the pull had */}
      <DialogRoot
        open={showBranchConfirm}
        onOpenChange={(open) => {
          if (!open && !switchingTo) {
            setShowBranchConfirm(false);
            setPendingBranch(null);
          }
        }}
      >
        <Dialog className="max-w-[min(520px,calc(100vw-2rem))] p-6">
          <DialogTitle>
            {pendingBranch === currentBranch ? `Pull updates for ${pendingBranch}` : `Switch to ${pendingBranch}`}
          </DialogTitle>
          <DialogDescription>
            This replaces all current workspace files with the repository content from{' '}
            <span className="font-medium">{pendingBranch}</span>. Dependencies are reinstalled automatically; changes
            you never pushed will be lost.
          </DialogDescription>
          <div className="mt-5 flex justify-end gap-2">
            <DialogButton
              type="secondary"
              onClick={() => {
                setShowBranchConfirm(false);
                setPendingBranch(null);
              }}
              disabled={Boolean(switchingTo)}
            >
              Cancel
            </DialogButton>
            <DialogButton type="primary" onClick={() => void confirmBranchSwitch()} disabled={Boolean(switchingTo)}>
              {switchingTo ? 'Switching…' : 'Replace workspace'}
            </DialogButton>
          </div>
        </Dialog>
      </DialogRoot>
    </>
  );
};
