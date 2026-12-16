import { useStore } from '@nanostores/react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import { NetlifyDeploymentLink } from '~/components/chat/NetlifyDeploymentLink.client';
import { VercelDeploymentLink } from '~/components/chat/VercelDeploymentLink.client';
import { useGitHubDeploy } from '~/components/deploy/GitHubDeploy.client';
import { GitHubDeploymentDialog } from '~/components/deploy/GitHubDeploymentDialog';
import { useGitHubPull, upstreamChanged } from '~/components/deploy/GitHubPull.client';
import { useGitLabDeploy } from '~/components/deploy/GitLabDeploy.client';
import { GitLabDeploymentDialog } from '~/components/deploy/GitLabDeploymentDialog';
import { useNetlifyDeploy } from '~/components/deploy/NetlifyDeploy.client';
import { useVercelDeploy } from '~/components/deploy/VercelDeploy.client';
import { Dialog, DialogDescription, DialogRoot, DialogTitle, DialogButton } from '~/components/ui/Dialog';
import { chatMetadata } from '~/lib/persistence/useChatHistory';
import { isGitLabConnected } from '~/lib/stores/gitlabConnection';
import { useMCPStore } from '~/lib/stores/mcp';
import { netlifyConnection } from '~/lib/stores/netlify';
import { streamingState } from '~/lib/stores/streaming';
import { vercelConnection } from '~/lib/stores/vercel';
import { workbenchStore } from '~/lib/stores/workbench';
import { classNames } from '~/utils/classNames';

interface DeployButtonProps {
  onVercelDeploy?: () => Promise<void>;
  onNetlifyDeploy?: () => Promise<void>;
  onGitHubDeploy?: () => Promise<void>;
  onGitLabDeploy?: () => Promise<void>;
}

export const DeployButton = ({
  onVercelDeploy,
  onNetlifyDeploy,
  onGitHubDeploy,
  onGitLabDeploy,
}: DeployButtonProps) => {
  const netlifyConn = useStore(netlifyConnection);
  const vercelConn = useStore(vercelConnection);
  const gitlabIsConnected = useStore(isGitLabConnected);

  /*
   * Only connectors switched on in Settings > Connections appear in the
   * deploy menu; with none enabled the Deploy button itself is disabled.
   */
  const connectorEnabled = useMCPStore((state) => state.settings.connectorEnabled);
  const isMcpInitialized = useMCPStore((state) => state.isInitialized);
  const initializeMcp = useMCPStore((state) => state.initialize);

  useEffect(() => {
    if (!isMcpInitialized) {
      void initializeMcp();
    }
  }, [initializeMcp, isMcpInitialized]);

  const anyDeployConnectorEnabled =
    connectorEnabled.github || connectorEnabled.gitlab || connectorEnabled.vercel || connectorEnabled.netlify;

  const [activePreviewIndex] = useState(0);
  const previews = useStore(workbenchStore.previews);
  const activePreview = previews[activePreviewIndex];
  const [isDeploying, setIsDeploying] = useState(false);
  const [deployingTo, setDeployingTo] = useState<'netlify' | 'vercel' | 'github' | 'gitlab' | null>(null);
  const isStreaming = useStore(streamingState);
  const { handleVercelDeploy } = useVercelDeploy();
  const { handleNetlifyDeploy } = useNetlifyDeploy();
  const { handleGitHubDeploy } = useGitHubDeploy();
  const { handleGitLabDeploy } = useGitLabDeploy();
  const [showGitHubDeploymentDialog, setShowGitHubDeploymentDialog] = useState(false);
  const [showGitLabDeploymentDialog, setShowGitLabDeploymentDialog] = useState(false);
  const [githubDeploymentFiles, setGithubDeploymentFiles] = useState<Record<string, string> | null>(null);
  const [gitlabDeploymentFiles, setGitlabDeploymentFiles] = useState<Record<string, string> | null>(null);
  const [githubProjectName, setGithubProjectName] = useState('');
  const [gitlabProjectName, setGitlabProjectName] = useState('');

  // The git origin of the current project (stored in the chat metadata when
  // the project was imported) — used to suggest the same repository on export.
  const metadata = useStore(chatMetadata);
  const defaultGithubRepo = useMemo(() => {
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
      // not a parseable URL — no suggestion
    }

    return undefined;
  }, [metadata?.gitUrl]);

  // Pull-from-GitHub (GitHub connector + a chat linked to a repository)
  const { handleGitHubPull, checkUpstreamChanges } = useGitHubPull();
  const upstreamHasChanges = useStore(upstreamChanged);
  const [showPullConfirm, setShowPullConfirm] = useState(false);
  const [isPulling, setIsPulling] = useState(false);

  const pullableRepo = defaultGithubRepo ? metadata?.gitUrl : undefined;
  const pullBranch = metadata?.gitBranch || 'default branch';

  useEffect(() => {
    if (connectorEnabled.github && pullableRepo) {
      void checkUpstreamChanges();
    }
  }, [checkUpstreamChanges, connectorEnabled.github, pullableRepo]);

  const handlePullConfirm = async () => {
    setIsPulling(true);

    try {
      const success = await handleGitHubPull();

      if (success) {
        setShowPullConfirm(false);
      }
    } finally {
      setIsPulling(false);
    }
  };

  const handleVercelDeployClick = async () => {
    setIsDeploying(true);
    setDeployingTo('vercel');

    try {
      if (onVercelDeploy) {
        await onVercelDeploy();
      } else {
        await handleVercelDeploy();
      }
    } finally {
      setIsDeploying(false);
      setDeployingTo(null);
    }
  };

  const handleNetlifyDeployClick = async () => {
    setIsDeploying(true);
    setDeployingTo('netlify');

    try {
      if (onNetlifyDeploy) {
        await onNetlifyDeploy();
      } else {
        await handleNetlifyDeploy();
      }
    } finally {
      setIsDeploying(false);
      setDeployingTo(null);
    }
  };

  const handleGitHubDeployClick = async () => {
    setIsDeploying(true);
    setDeployingTo('github');

    try {
      if (onGitHubDeploy) {
        await onGitHubDeploy();
      } else {
        const result = await handleGitHubDeploy();

        if (result && result.success && result.files) {
          setGithubDeploymentFiles(result.files);
          setGithubProjectName(result.projectName);
          setShowGitHubDeploymentDialog(true);
        }
      }
    } finally {
      setIsDeploying(false);
      setDeployingTo(null);
    }
  };

  const handleGitLabDeployClick = async () => {
    setIsDeploying(true);
    setDeployingTo('gitlab');

    try {
      if (onGitLabDeploy) {
        await onGitLabDeploy();
      } else {
        const result = await handleGitLabDeploy();

        if (result && result.success && result.files) {
          setGitlabDeploymentFiles(result.files);
          setGitlabProjectName(result.projectName);
          setShowGitLabDeploymentDialog(true);
        }
      }
    } finally {
      setIsDeploying(false);
      setDeployingTo(null);
    }
  };

  return (
    <>
      <div className="flex border border-bolt-elements-borderColor rounded-md overflow-hidden text-sm">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger
            disabled={isDeploying || !activePreview || isStreaming || !anyDeployConnectorEnabled}
            className="rounded-md items-center justify-center [&:is(:disabled,.disabled)]:cursor-not-allowed [&:is(:disabled,.disabled)]:opacity-60 px-3 py-1.5 text-xs bg-accent-500 text-white hover:text-bolt-elements-item-contentAccent [&:not(:disabled,.disabled)]:hover:bg-bolt-elements-button-primary-backgroundHover outline-accent-500 flex gap-1.7"
          >
            {isDeploying ? `Deploying to ${deployingTo}...` : 'Deploy'}
            <span className={classNames('i-ph:caret-down transition-transform')} />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content
            className={classNames(
              'z-[250]',
              'bg-bolt-elements-background-depth-2',
              'rounded-lg shadow-lg',
              'border border-bolt-elements-borderColor',
              'animate-in fade-in-0 zoom-in-95',
              'py-1',
            )}
            sideOffset={5}
            align="end"
          >
            {connectorEnabled.netlify && (
              <DropdownMenu.Item
                className={classNames(
                  'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2 rounded-md group relative',
                  {
                    'opacity-60 cursor-not-allowed': isDeploying || !activePreview || !netlifyConn.user,
                  },
                )}
                disabled={isDeploying || !activePreview || !netlifyConn.user}
                onClick={handleNetlifyDeployClick}
              >
                <img
                  className="w-5 h-5"
                  height="24"
                  width="24"
                  crossOrigin="anonymous"
                  src="https://cdn.simpleicons.org/netlify"
                />
                <span className="mx-auto">
                  {!netlifyConn.user ? 'No Netlify Account Connected' : 'Deploy to Netlify'}
                </span>
                {netlifyConn.user && <NetlifyDeploymentLink />}
              </DropdownMenu.Item>
            )}

            {connectorEnabled.vercel && (
              <DropdownMenu.Item
                className={classNames(
                  'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2 rounded-md group relative',
                  {
                    'opacity-60 cursor-not-allowed': isDeploying || !activePreview || !vercelConn.user,
                  },
                )}
                disabled={isDeploying || !activePreview || !vercelConn.user}
                onClick={handleVercelDeployClick}
              >
                <img
                  className="w-5 h-5 bg-black p-1 rounded"
                  height="24"
                  width="24"
                  crossOrigin="anonymous"
                  src="https://cdn.simpleicons.org/vercel/white"
                  alt="vercel"
                />
                <span className="mx-auto">
                  {!vercelConn.user ? 'No Vercel Account Connected' : 'Deploy to Vercel'}
                </span>
                {vercelConn.user && <VercelDeploymentLink />}
              </DropdownMenu.Item>
            )}

            {connectorEnabled.github && (
              <DropdownMenu.Item
                className={classNames(
                  'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2 rounded-md group relative',
                  {
                    'opacity-60 cursor-not-allowed': isDeploying || !activePreview,
                  },
                )}
                disabled={isDeploying || !activePreview}
                onClick={handleGitHubDeployClick}
              >
                <img
                  className="w-5 h-5"
                  height="24"
                  width="24"
                  crossOrigin="anonymous"
                  src="https://cdn.simpleicons.org/github"
                  alt="github"
                />
                <span className="mx-auto">Deploy to GitHub</span>
              </DropdownMenu.Item>
            )}

            {connectorEnabled.gitlab && (
              <DropdownMenu.Item
                className={classNames(
                  'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2 rounded-md group relative',
                  {
                    'opacity-60 cursor-not-allowed': isDeploying || !activePreview || !gitlabIsConnected,
                  },
                )}
                disabled={isDeploying || !activePreview || !gitlabIsConnected}
                onClick={handleGitLabDeployClick}
              >
                <img
                  className="w-5 h-5"
                  height="24"
                  width="24"
                  crossOrigin="anonymous"
                  src="https://cdn.simpleicons.org/gitlab"
                  alt="gitlab"
                />
                <span className="mx-auto">
                  {!gitlabIsConnected ? 'No GitLab Account Connected' : 'Deploy to GitLab'}
                </span>
              </DropdownMenu.Item>
            )}

            {connectorEnabled.github && pullableRepo && (
              <DropdownMenu.Item
                className={classNames(
                  'cursor-pointer flex items-center w-full px-4 py-2 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-item-backgroundActive gap-2 rounded-md group relative',
                )}
                onSelect={(event) => {
                  // Radix closes the menu on select; keep the confirm dialog open
                  event.preventDefault();
                  setShowPullConfirm(true);
                }}
              >
                <span className="relative flex w-5 items-center justify-center">
                  <img
                    className="w-5 h-5"
                    height="24"
                    width="24"
                    crossOrigin="anonymous"
                    src="https://cdn.simpleicons.org/github"
                    alt="github"
                  />
                  {upstreamHasChanges && (
                    <span
                      className="absolute -top-1 -right-1 h-2 w-2 rounded-full bg-red-500"
                      title="The repository has new commits"
                    />
                  )}
                </span>
                <span className="mx-auto">Pull from GitHub</span>
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </div>

      {/* GitHub Deployment Dialog */}
      {showGitHubDeploymentDialog && githubDeploymentFiles && (
        <GitHubDeploymentDialog
          isOpen={showGitHubDeploymentDialog}
          onClose={() => setShowGitHubDeploymentDialog(false)}
          projectName={githubProjectName}
          files={githubDeploymentFiles}
          defaultRepoFullName={defaultGithubRepo}
        />
      )}

      {/* GitLab Deployment Dialog */}
      {showGitLabDeploymentDialog && gitlabDeploymentFiles && (
        <GitLabDeploymentDialog
          isOpen={showGitLabDeploymentDialog}
          onClose={() => setShowGitLabDeploymentDialog(false)}
          projectName={gitlabProjectName}
          files={gitlabDeploymentFiles}
        />
      )}

      {/* Pull confirmation dialog */}
      <DialogRoot
        open={showPullConfirm}
        onOpenChange={(open) => {
          if (!open && !isPulling) {
            setShowPullConfirm(false);
          }
        }}
      >
        <Dialog className="max-w-[min(520px,calc(100vw-2rem))] p-6">
          <DialogTitle>Pull from GitHub</DialogTitle>
          <DialogDescription>
            This replaces all current workspace files with the repository content from{' '}
            <span className="font-medium">{pullableRepo?.split('/').slice(-1)[0]}</span> ({pullBranch}). The chat stays,
            dependencies are reinstalled automatically; changes you never pushed will be lost.
          </DialogDescription>
          <div className="mt-5 flex justify-end gap-2">
            <DialogButton type="secondary" onClick={() => setShowPullConfirm(false)} disabled={isPulling}>
              Cancel
            </DialogButton>
            <DialogButton type="primary" onClick={() => void handlePullConfirm()} disabled={isPulling}>
              {isPulling ? 'Pulling…' : 'Replace workspace'}
            </DialogButton>
          </div>
        </Dialog>
      </DialogRoot>
    </>
  );
};
