import { useStore } from '@nanostores/react';
import { generateId, type UIMessage } from 'ai';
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
import { gitImportSettings } from '~/lib/stores/gitImportSettings';
import { githubConnection, resolveGithubToken } from '~/lib/stores/github';
import { buildImportFiles, buildImportedFileMap, createCloneSummaryText } from '~/utils/git-import';
import { createCommandsMessage, detectProjectCommands } from '~/utils/projectCommands';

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
        /*
         * The GitHub connection token (Settings > Connections) or the
         * server-side env token (VITE_GITHUB_ACCESS_TOKEN) authenticates
         * private repositories without an interactive prompt.
         */
        const connectionToken = githubConnectionState?.token;
        const token = connectionToken || (await resolveGithubToken());

        const { workdir, data } = await gitClone(repoUrl, { token: token || undefined });

        if (importChat) {
          const { files: fileContents, skipped: skippedFiles } = buildImportFiles(data, {
            importBinaries: importSettings.importBinaries,
            limitsEnabled: importSettings.limitsEnabled,
            maxFileSize: importSettings.maxFileSize,
            maxTotalSize: importSettings.maxTotalSize,
          });

          const commands = await detectProjectCommands(
            fileContents.filter((file) => !file.binary).map(({ path, content }) => ({ path, content })),
          );

          const commandsMessage = createCommandsMessage(commands);

          /*
           * The clone already wrote the files into the container filesystem;
           * embedding them into the message would duplicate the whole project
           * in the chat history (a large repository would push every chat
           * request over the body limit). The file map is persisted as the
           * chat's snapshot instead.
           */
          const filesMessage = createMessage({
            role: 'assistant',
            id: generateId(),
            text: createCloneSummaryText(repoUrl, workdir, skippedFiles),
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

          await importChat(
            `Git Project:${repoUrl.split('/').slice(-1)[0]}`,
            messages,
            { gitUrl: repoUrl },
            buildImportedFileMap(fileContents, workdir),
          );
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
