import { generateId, type UIMessage } from 'ai';
import { useStore } from '@nanostores/react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { ClientOnly } from 'remix-utils/client-only';
import { BaseChat } from '~/components/chat/BaseChat';
import { Chat } from '~/components/chat/Chat.client';
import { LoadingOverlay } from '~/components/ui/LoadingOverlay';
import { useGit } from '~/lib/hooks/useGit';
import { useChatHistory } from '~/lib/persistence';
import { createMessage } from '~/lib/persistence/messageMigration';
import { githubConnection, resolveGithubToken } from '~/lib/stores/github';
import { gitImportSettings } from '~/lib/stores/gitImportSettings';
import { createCommandsMessage, detectProjectCommands, escapeBoltTags } from '~/utils/projectCommands';
import { buildImportFiles } from '~/utils/git-import';


export function GitUrlImport() {
  const [searchParams] = useSearchParams();
  const { ready: historyReady, importChat } = useChatHistory();
  const { ready: gitReady, gitClone } = useGit();
  const githubConnectionState = useStore(githubConnection);
  const importSettings = useStore(gitImportSettings);
  const [imported, setImported] = useState(false);
  const [loading, setLoading] = useState(true);

  const importRepo = async (repoUrl?: string) => {
    if (!gitReady && !historyReady) {
      return;
    }

    if (repoUrl) {
      try {
        // The GitHub connection token (Settings > Connections) or the
        // server-side env token (VITE_GITHUB_ACCESS_TOKEN) authenticates
        // private repositories without an interactive prompt.
        const connectionToken = githubConnectionState?.token;
        const token = connectionToken || (await resolveGithubToken());

        const { workdir, data } = await gitClone(repoUrl, { token: token || undefined });

        if (importChat) {
          const { files: fileContents } = buildImportFiles(data, {
            importBinaries: importSettings.importBinaries,
            limitsEnabled: importSettings.limitsEnabled,
            maxFileSize: importSettings.maxFileSize,
            maxTotalSize: importSettings.maxTotalSize,
          });

          const commands = await detectProjectCommands(fileContents);
          const commandsMessage = createCommandsMessage(commands);

          const filesMessage = createMessage({
            role: 'assistant',
            id: generateId(),
            text: `Cloning the repo ${repoUrl} into ${workdir}
<boltArtifact id="imported-files" title="Git Cloned Files"  type="bundled">
${fileContents
  .map(
    (file) =>
      `<boltAction type="file" filePath="${file.path}"${file.binary ? ' binary="base64"' : ''}>
${file.binary ? file.content : escapeBoltTags(file.content)}
</boltAction>`,
  )
  .join('\n')}
</boltArtifact>`,
          }) as UIMessage;

          const messages: UIMessage[] = [filesMessage];

          if (commandsMessage) {
            messages.push(
              createMessage({
                role: 'user',
                id: generateId(),
                text: 'Setup the codebase and Start the application',
              }) as UIMessage,
            );
            messages.push(commandsMessage);
          }

          await importChat(`Git Project:${repoUrl.split('/').slice(-1)[0]}`, messages, { gitUrl: repoUrl });
        }
      } catch (error) {
        console.error('Error during import:', error);
        toast.error('Failed to import repository');
        setLoading(false);
        window.location.href = '/';

        return;
      }
    }
  };

  useEffect(() => {
    if (!historyReady || !gitReady || imported) {
      return;
    }

    const url = searchParams.get('url');

    if (!url) {
      window.location.href = '/';
      return;
    }

    importRepo(url).catch((error) => {
      console.error('Error importing repo:', error);
      toast.error('Failed to import repository');
      setLoading(false);
      window.location.href = '/';
    });
    setImported(true);
  }, [searchParams, historyReady, gitReady, imported]);

  return (
    <ClientOnly fallback={<BaseChat />}>
      {() => (
        <>
          <Chat />
          {loading && <LoadingOverlay message="Please wait while we clone the repository..." />}
        </>
      )}
    </ClientOnly>
  );
}
