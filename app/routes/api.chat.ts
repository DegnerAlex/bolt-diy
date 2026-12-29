import { createUIMessageStreamResponse, generateId, isStepCount, toUIMessageStream, type UIMessage } from 'ai';
import type { ActionFunctionArgs } from 'react-router';
import { createChatUIMessageStream } from '~/lib/.server/api/chat-stream';
import { toApiErrorResponse, toMissingCredentialError, toSafeStreamErrorMessage } from '~/lib/.server/api/errors';
import { ValidationError } from '~/lib/.server/api/errors';
import { readJsonBody } from '~/lib/.server/api/read-body';
import {
  REQUEST_LIMITS,
  asDesignScheme,
  asFileMap,
  asMessages,
  chatRequestSchema,
  parseBody,
} from '~/lib/.server/api/schemas';
import { createAgentLoopTools } from '~/lib/.server/llm/agent-loop';
import { createAgentStreamRecovery } from '~/lib/.server/llm/agent-stream';
import { MAX_RESPONSE_SEGMENTS, MAX_TOKENS, type FileMap } from '~/lib/.server/llm/constants';
import { getRecentChatStart, shouldOptimizeRequestContext } from '~/lib/.server/llm/context-optimization';
import { createSummary } from '~/lib/.server/llm/create-summary';
import { repairBuildToolCall } from '~/lib/.server/llm/project-tool-input';
import { getWebResearchInstructions } from '~/lib/.server/llm/prompt-web-tools';
import { getFilePaths, selectContext } from '~/lib/.server/llm/select-context';
import { streamText, type StreamingOptions } from '~/lib/.server/llm/stream-text';
import { extractPropertiesFromMessage, parseOpenAILikePrices } from '~/lib/.server/llm/utils';
import { getSessionStore, isSessionStoreEnabled } from '~/lib/.server/session/store';
import { appendSessionSummary } from '~/lib/.server/session/summary';
import { getApiKeysFromCookie, getProviderSettingsFromCookie } from '~/lib/api/cookies';
import { getAgentLoopProgress } from '~/lib/common/agentLoop';
import { CONTINUE_PROMPT } from '~/lib/common/prompts/prompts';
import { getStarterBuildProgress } from '~/lib/common/starterBuild';
import { createMessage, getMessageText } from '~/lib/persistence/messageMigration';
import { getPluginToolDescriptions, getPluginTools } from '~/lib/plugins/adapters';
import { getProjectToolNames, projectToolDefinitions } from '~/lib/runtime/projectMcp.shared';
import { withSecurity } from '~/lib/security';
import { MCPService } from '~/lib/services/mcpService';
import { CONTEXT_FILE_LIMIT_BYTES, CONTEXT_TOTAL_LIMIT_CHARS } from '~/lib/session/manifest';
import { isValidChatToken } from '~/lib/session/tokens';
import type { ContextAnnotation, ProgressAnnotation, ToolCallAnnotation } from '~/types/context';
import type { IProviderSetting } from '~/types/model';
import { WORK_DIR } from '~/utils/constants';
import { createScopedLogger } from '~/utils/logger';

const logger = createScopedLogger('api.chat');

export const action = withSecurity(chatAction, {
  allowedMethods: ['POST'],
});

/**
 * Resolves the server session for a chat request (CHANGE_PLAN layer 2).
 *
 * Returns the stored file map (contents known to the session) and the running
 * summary when the session exists and has context; `undefined` makes the
 * request fall back to the legacy full-payload path. Session tokens are never
 * logged.
 *
 * `agentLoop` skips the inline context entirely: agent mode reads files
 * through its project tools, so inlining ~100k tokens of project text is
 * wasted latency — only the running summary comes from the store.
 */
async function resolveChatSession(
  env: Partial<Record<string, unknown>> | undefined,
  sessionToken: unknown,
  agentLoop: boolean,
): Promise<{ files: FileMap; summary: string | undefined; token: string } | undefined> {
  if (!isSessionStoreEnabled(env) || !isValidChatToken(sessionToken)) {
    return undefined;
  }

  const token = sessionToken as string;

  try {
    const store = getSessionStore(env);
    const revision = await store.getRevision(token);

    if (revision === undefined) {
      return undefined;
    }

    if (agentLoop) {
      const summary = await store.getSummary(token);

      logger.debug(`Session context: inline skipped (agent mode reads files via tools), summary: ${Boolean(summary)}`);

      return { files: {}, summary, token };
    }

    const manifest = await store.getManifest(token);

    if (!manifest || manifest.entries.length === 0) {
      return undefined;
    }

    const files: FileMap = {};

    /*
     * The prompt cannot inline everything the session holds: binary files
     * (base64 images) are unreadable to a text model, and the combined size
     * must fit the model's context window — a 20 MB session otherwise fails
     * the provider call with context_length_exceeded. Small text files get
     * priority; everything else stays reachable through the project tools.
     * The SQL-side filter keeps base64 blobs out of the runtime entirely. The
     * budget mirrors the client's seed selection (`session/manifest.ts`) —
     * seeded sessions already carry exactly these contents.
     */
    const contents = await store.getFilesWithContent(token, CONTEXT_FILE_LIMIT_BYTES);

    const textFiles = [...contents.values()]
      .map((upsert) => ({ upsert, bytes: Buffer.byteLength(upsert.content, 'utf8') }))
      .sort((a, b) => a.bytes - b.bytes);

    let totalChars = 0;
    let included = 0;
    let skipped = 0;

    for (const item of textFiles) {
      if (totalChars + item.bytes > CONTEXT_TOTAL_LIMIT_CHARS) {
        skipped += 1;

        continue;
      }

      files[item.upsert.path] = { type: 'file', content: item.upsert.content, isBinary: false };
      totalChars += item.bytes;
      included += 1;
    }

    logger.debug(`Session context: ${included} files (${totalChars} chars) inlined, ${skipped} skipped by budget`);

    const summary = await store.getSummary(token);

    return { files, summary, token };
  } catch (error) {
    logger.warn('Session context unavailable; falling back to the legacy chat path', error);

    return undefined;
  }
}

async function chatAction({ context, request }: ActionFunctionArgs) {
  /*
   * Validation happens before any provider work, not inside the try block below.
   * `request.json<T>()` only asserts a TypeScript type — at runtime a crafted
   * body with `maxLLMSteps: 100000` or an unbounded `files` map sailed straight
   * into streamText. This reads the body under a byte budget, then checks it
   * against a schema, so malformed input costs one parse and no model calls.
   */
  const rawBody = await readJsonBody(request, { maxBytes: REQUEST_LIMITS.MAX_CHAT_BODY_BYTES });

  let body;

  try {
    body = parseBody(chatRequestSchema, rawBody, 'chat');
  } catch (error) {
    if (error instanceof ValidationError) {
      logger.error(`Chat request rejected: ${JSON.stringify(error.issues)}`);
    }

    return toApiErrorResponse(error);
  }

  let { contextOptimization } = body;

  const { promptId, supabase, chatMode, agentMode, maxLLMSteps, webSearchEnabled = true, connectorEnabled } = body;

  const messages = asMessages(body.messages);
  const starterBuild = chatMode === 'build' ? getStarterBuildProgress(messages) : getStarterBuildProgress([]);
  const agentLoopEnabled = chatMode === 'build' && (agentMode || starterBuild.status !== 'inactive');
  const agentProgress = getAgentLoopProgress(messages, agentLoopEnabled);

  let files = asFileMap(body.files);

  const designScheme = asDesignScheme(body.designScheme);

  /*
   * Session branch (CHANGE_PLAN layer 2): when the chat has a server session,
   * the file context and the running summary come from the store — the client
   * sends no project files at all and only a short recent history. An empty or
   * unreachable session silently falls back to the legacy path.
   */
  const session = await resolveChatSession(
    context.cloudflare?.env as unknown as Partial<Record<string, unknown>> | undefined,
    body.sessionToken,
    agentLoopEnabled,
  );

  if (session) {
    files = session.files;
  }

  const cookieHeader = request.headers.get('Cookie');
  const apiKeys = getApiKeysFromCookie(cookieHeader);
  const providerSettings: Record<string, IProviderSetting> = getProviderSettingsFromCookie(cookieHeader);

  /*
   * SwitchableStream is no longer used: its .switches counter was the only
   * thing read and it never advanced, which left the MAX_RESPONSE_SEGMENTS guard
   * dead. Continuation segments are now counted explicitly below.
   */

  const cumulativeUsage = {
    completionTokens: 0,
    promptTokens: 0,
    totalTokens: 0,
  };

  try {
    const mcpService = MCPService.getInstance();
    const totalMessageContent = messages.reduce((acc, message) => acc + getMessageText(message), '');
    logger.debug(`Total message length: ${totalMessageContent.split(' ').length}, words`);

    /*
     * Counts model responses, including the initial response. This used to read SwitchableStream.switches,
     * which is only incremented by switchSource() and is never called, so the
     * MAX_RESPONSE_SEGMENTS guard was dead and a model that kept returning
     * finishReason 'length' could recurse without bound.
     */
    let responseSegments = 1;

    const uiStream = createChatUIMessageStream(messages, {
      async execute({ writer }) {
        let progressCounter = 1;

        const writeProgress = (
          label: ProgressAnnotation['label'],
          status: ProgressAnnotation['status'],
          message: string,
        ) => {
          writer.write({
            type: 'data-progress',
            data: { type: 'progress', label, status, order: progressCounter++, message } satisfies ProgressAnnotation,
          });
        };

        const disabledTools = Object.entries(body.toolEnabled ?? {})
          .filter(([, enabled]) => !enabled)
          .map(([toolName]) => toolName);

        const filePaths = getFilePaths(files || {});

        let filteredFiles: FileMap | undefined = undefined;
        let summary: string | undefined = undefined;

        const isInitialTemplateRequest = messages.some(
          (message) =>
            message.role === 'assistant' &&
            /<boltArtifact\b[^>]*\bid=["']imported-files["']/i.test(getMessageText(message)),
        );

        const processedMessages =
          chatMode === 'build'
            ? await mcpService.processToolInvocations(messages, writer, {
                browserUseCloudEnabled: connectorEnabled?.browserUseCloud === true,
                disabledTools,
              })
            : messages;

        const messageSliceId = getRecentChatStart(processedMessages);

        if (session) {
          /*
           * The store already holds the curated file set and the running
           * summary; the expensive select-context/summary passes are skipped.
           * Forcing contextOptimization wires the summary into the system
           * prompt through the regular context-optimization path.
           */
          filteredFiles = session.files;
          summary = session.summary;
          contextOptimization = true;
        } else if (
          shouldOptimizeRequestContext({
            enabled: contextOptimization,
            agentLoopEnabled,
            isInitialTemplateRequest,
            hasFiles: filePaths.length > 0,
          })
        ) {
          logger.debug('Generating Chat Summary');
          writeProgress('summary', 'in-progress', 'Analysing Request');

          // Create a summary of the chat
          console.log(`Messages count: ${processedMessages.length}`);

          summary = await createSummary({
            messages: [...processedMessages],
            env: context.cloudflare?.env,
            apiKeys,
            providerSettings,
            promptId,
            contextOptimization,
            onFinish(resp) {
              if (resp.usage) {
                logger.debug('createSummary token usage', JSON.stringify(resp.usage));
                cumulativeUsage.completionTokens += (resp.usage as any)?.outputTokens || 0;
                cumulativeUsage.promptTokens += (resp.usage as any)?.inputTokens || 0;
                cumulativeUsage.totalTokens += resp.usage.totalTokens || 0;
              }
            },
          });
          writeProgress('summary', 'complete', 'Analysis Complete');

          writer.write({
            type: 'data-chatSummary',
            data: { summary, chatId: processedMessages.slice(-1)?.[0]?.id } as ContextAnnotation,
          });

          // Update context buffer
          logger.debug('Updating Context Buffer');
          writeProgress('context', 'in-progress', 'Determining Files to Read');

          // Select context files
          console.log(`Messages count: ${processedMessages.length}`);
          filteredFiles = await selectContext({
            messages: [...processedMessages],
            env: context.cloudflare?.env,
            apiKeys,
            files: files ?? {},
            providerSettings,
            promptId,
            contextOptimization,
            summary,
            onFinish(resp) {
              if (resp.usage) {
                logger.debug('selectContext token usage', JSON.stringify(resp.usage));
                cumulativeUsage.completionTokens += (resp.usage as any)?.outputTokens || 0;
                cumulativeUsage.promptTokens += (resp.usage as any)?.inputTokens || 0;
                cumulativeUsage.totalTokens += resp.usage.totalTokens || 0;
              }
            },
          });

          if (filteredFiles) {
            logger.debug(`files in context : ${JSON.stringify(Object.keys(filteredFiles))}`);
          }

          writer.write({
            type: 'data-codeContext',
            data: {
              files: Object.keys(filteredFiles).map((key) => {
                let path = key;

                if (path.startsWith(WORK_DIR)) {
                  path = path.replace(WORK_DIR, '');
                }

                return path;
              }),
            } as ContextAnnotation,
          });

          writeProgress('context', 'complete', 'Code Files Selected');

          // logger.debug('Code Files Selected');
        }

        const mcpTools =
          chatMode === 'build'
            ? mcpService.getToolsWithoutExecute({
                disabledServers: connectorEnabled?.browserUseCloud === true ? [] : ['browser-use-cloud'],
                disabledTools,
              })
            : {};

        const enabledPlugins = chatMode === 'build' ? (body.plugins ?? []) : [];

        const pluginTools = getPluginTools(enabledPlugins, disabledTools);

        const browserUseToolNames = Object.keys(mcpTools).filter(
          (toolName) => mcpService.getToolServerName(toolName) === 'browser-use-cloud',
        );

        const projectTools =
          chatMode === 'build'
            ? Object.fromEntries(
                getProjectToolNames(webSearchEnabled).map((name) => [name, projectToolDefinitions[name]]),
              )
            : {};

        const agentLoop = createAgentLoopTools(
          processedMessages,
          agentLoopEnabled,
          starterBuild.status !== 'inactive',
          [...Object.keys(mcpTools), ...Object.keys(projectTools), ...Object.keys(pluginTools)],
        );

        const agentTools = agentProgress.status !== 'inactive' ? agentLoop.tools : {};

        const pluginAndProjectToolNames = [
          ...Object.keys(projectTools),
          ...Object.keys(pluginTools),
          ...Object.keys(agentTools),
        ];

        const collisions = pluginAndProjectToolNames.filter(
          (name, index) => name in mcpTools || pluginAndProjectToolNames.indexOf(name) !== index,
        );

        if (collisions.length > 0) {
          throw new Error(`Built-in MCP tool name conflict: ${collisions.join(', ')}`);
        }

        const tools = { ...mcpTools, ...projectTools, ...pluginTools, ...agentTools };
        const pluginToolDescriptions = getPluginToolDescriptions(enabledPlugins);
        const hasTools = Object.keys(tools).length > 0;
        const recoveringAgent = agentProgress.status === 'pending';

        const notifyRetry = (reason: 'tool-call' | 'provider') => {
          writeProgress(
            'response',
            'in-progress',
            reason === 'tool-call'
              ? 'The model missed a required tool call. Retrying the current step; completed work is preserved.'
              : 'Provider response stalled. Retrying the current step; completed work is preserved.',
          );
        };

        const recovery = createAgentStreamRecovery(notifyRetry);

        const mapStreamError = (error: unknown) =>
          toSafeStreamErrorMessage(recoveringAgent ? recovery.getError(error) : error);

        const options: Omit<StreamingOptions, 'messages'> = {
          supabaseConnection: supabase,
          system: getWebResearchInstructions({
            browserUseToolNames,
            webToolNames: Object.keys(projectTools).filter(
              (toolName) => toolName === 'web_search' || toolName === 'web_fetch',
            ),
          }),

          ...(hasTools
            ? { tools, ...(agentProgress.status !== 'inactive' ? { prepareStep: agentLoop.prepareStep } : {}) }
            : {}),
          ...(chatMode === 'build' ? { repairToolCall: repairBuildToolCall } : {}),

          /*
           * isStepCount(undefined) can never be true, and supplying it replaces
           * v7's own default of isStepCount(1), so the step cap would be dead.
           */
          /*
           * Agent mode can take several inspect/edit/check cycles, but keeps a
           * hard per-request ceiling even if the user's general step setting is higher.
           */
          stopWhen: isStepCount(agentLoopEnabled ? Math.min(maxLLMSteps ?? 12, 12) : (maxLLMSteps ?? 1)),
          timeout: recoveringAgent ? { stepMs: 660_000, totalMs: 900_000 } : { chunkMs: 45_000 },
          ...(recoveringAgent
            ? { streamRetries: 0, onError: recovery.onError, onToolCallRetry: () => notifyRetry('tool-call') }
            : {}),

          abortSignal: request.signal,
          telemetry: { functionId: 'bolt-chat' },
          onStepEnd: ({ toolCalls, finishReason }) => {
            if (finishReason !== 'error') {
              recovery.stepSucceeded();
            }

            toolCalls.forEach((toolCall) => {
              mcpService.processToolCall(toolCall, writer);

              const toolName = toolCall.toolName;

              if (toolName in projectTools) {
                writer.write({
                  type: 'data-toolCall',
                  data: {
                    type: 'toolCall',
                    toolCallId: toolCall.toolCallId,
                    serverName: toolName.startsWith('web_') ? 'Web MCP' : 'Project MCP',
                    toolName,
                    toolDescription:
                      projectToolDefinitions[toolName as keyof typeof projectToolDefinitions].description,
                  } satisfies ToolCallAnnotation,
                });
              } else if (toolName in agentTools) {
                writer.write({
                  type: 'data-toolCall',
                  data: {
                    type: 'toolCall',
                    toolCallId: toolCall.toolCallId,
                    serverName: 'Agent',
                    toolName,
                    toolDescription: String(agentLoop.tools[toolName as keyof typeof agentLoop.tools].description),
                  } satisfies ToolCallAnnotation,
                });
              } else if (toolName in pluginToolDescriptions) {
                const pluginTool = pluginToolDescriptions[toolName];
                writer.write({
                  type: 'data-toolCall',
                  data: {
                    type: 'toolCall',
                    toolCallId: toolCall.toolCallId,
                    serverName: pluginTool.pluginId,
                    toolName,
                    toolDescription: pluginTool.description,
                  } satisfies ToolCallAnnotation,
                });
              }
            });
          },
          onEnd: async ({ text: content, finishReason, usage }) => {
            logger.debug('usage', JSON.stringify(usage));

            if (usage) {
              cumulativeUsage.completionTokens += usage.outputTokens || 0;
              cumulativeUsage.promptTokens += usage.inputTokens || 0;
              cumulativeUsage.totalTokens += usage.totalTokens || 0;
            }

            if (finishReason === 'error') {
              return;
            }

            if (session && finishReason === 'stop' && content) {
              /*
               * Append the finished exchange to the running summary (CHANGE_PLAN
               * phase 3). The next request then builds its prompt from the store
               * without the full history.
               */
              try {
                const lastUserText = getMessageText(
                  [...processedMessages].reverse().find((message) => message.role === 'user') ?? {
                    role: 'user',
                    parts: [],
                  },
                );

                await appendSessionSummary(
                  getSessionStore(context.cloudflare?.env as unknown as Partial<Record<string, unknown>>),
                  session.token,
                  lastUserText,
                  content,
                );
              } catch (error) {
                logger.warn('Session summary update failed', error);
              }
            }

            if (finishReason !== 'length') {
              /*
               * Model identity for the client-side cost estimate: the same
               * markers the server routing used (last user message headers).
               */
              const lastUserMessage = processedMessages.filter((x) => x.role === 'user').slice(-1)[0];

              const { model: usageModel, provider: usageProvider } = lastUserMessage
                ? extractPropertiesFromMessage(lastUserMessage)
                : { model: undefined as string | undefined, provider: undefined as string | undefined };

              /*
               * Custom OpenAILike models missing from the pricing catalogs get
               * their prices from OPENAI_LIKE_API_PRICES=model:input/output.
               */
              const pricing =
                usageProvider === 'OpenAILike'
                  ? parseOpenAILikePrices(context.cloudflare?.env?.OPENAI_LIKE_API_PRICES)[usageModel ?? '']
                  : undefined;

              writer.write({
                type: 'data-usage',
                data: {
                  completionTokens: cumulativeUsage.completionTokens,
                  promptTokens: cumulativeUsage.promptTokens,
                  totalTokens: cumulativeUsage.totalTokens,
                  model: usageModel,
                  provider: usageProvider,
                  ...(pricing && { pricing }),
                },
              });
              writeProgress('response', 'complete', 'Response Generated');
              await new Promise((resolve) => setTimeout(resolve, 0));

              return;
            }

            if (responseSegments >= MAX_RESPONSE_SEGMENTS) {
              throw Error('Cannot continue message: Maximum segments reached');
            }

            responseSegments += 1;

            const switchesLeft = MAX_RESPONSE_SEGMENTS - responseSegments;

            logger.info(`Reached max token limit (${MAX_TOKENS}): Continuing message (${switchesLeft} switches left)`);

            const lastUserMessage = processedMessages.filter((x) => x.role == 'user').slice(-1)[0];
            const { model, provider } = extractPropertiesFromMessage(lastUserMessage);
            processedMessages.push(createMessage({ id: generateId(), role: 'assistant', text: content }) as UIMessage);
            processedMessages.push(
              createMessage({
                id: generateId(),
                role: 'user',
                text: `[Model: ${model}]\n\n[Provider: ${provider}]\n\n${CONTINUE_PROMPT}`,
              }) as UIMessage,
            );

            const result = await streamText({
              messages: [...processedMessages],
              env: context.cloudflare?.env,
              options,
              apiKeys,
              files,
              providerSettings,
              promptId,
              contextOptimization,
              contextFiles: filteredFiles,
              chatMode,
              agentMode,
              designScheme,
              summary,
              messageSliceId,
            });

            writer.merge(
              toUIMessageStream({
                stream: result.stream,
                sendStart: false,
                sendFinish: false,
                onError: mapStreamError,
              }),
            );

            return;
          },
        };

        writeProgress('response', 'in-progress', 'Generating Response');

        const result = await streamText({
          messages: [...processedMessages],
          env: context.cloudflare?.env,
          options,
          apiKeys,
          files,
          providerSettings,
          promptId,
          contextOptimization,
          contextFiles: filteredFiles,
          chatMode,
          agentMode,
          designScheme,
          summary,
          messageSliceId,
        });

        writer.merge(
          toUIMessageStream({
            stream: result.stream,
            sendStart: false,
            sendFinish: true,

            /*
             * This is the hook that actually decides what the client sees. The
             * model's errors are turned into chunks by *this* `toUIMessageStream`,
             * and its own default is `() => 'An error occurred.'`. Passing the
             * mapper only to the outer `createUIMessageStream` (or to `streamText`)
             * left every failure showing the generic string.
             */
            onError: mapStreamError,
          }),
        );
      },

      /*
       * Staleness detection used to be torn down by the tail of the parallel
       * fullStream loop. With a single consumer, onEnd is the reliable signal
       * that every merged stream has drained.
       */
      onEnd: () => {
        // no-op: stream is managed by merged consumer
      },
      onError: (error: any) => {
        return toSafeStreamErrorMessage(error);
      },
    });

    /*
     * createUIMessageStreamResponse sets the whole SSE header set, including
     * `x-vercel-ai-ui-message-stream: v1`, and pipes the chunk stream through
     * JsonToSseTransformStream. The v4 hand-rolled headers are gone; note that
     * `Text-Encoding: chunked` is meaningless on the Fetch API and was dropped.
     */
    return createUIMessageStreamResponse({
      stream: uiStream,
      keepAliveMs: 15_000,
    });
  } catch (error: unknown) {
    logger.error('Chat route error');

    /*
     * Same credential check as before, but as a typed error so the status,
     * retryability and provider survive into the response body. The client reads
     * those fields to pick its alert type, so they are part of the contract.
     */
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes('API key')) {
      return toApiErrorResponse(toMissingCredentialError('unknown', message));
    }

    return toApiErrorResponse(error);
  }
}
