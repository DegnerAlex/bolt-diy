import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import { getCatalogModels } from '~/lib/.server/llm/models-catalog';
import { BaseProvider } from '~/lib/modules/llm/base-provider';
import { PROVIDER_METADATA } from '~/lib/modules/llm/provider-metadata';
import type { ModelInfo } from '~/lib/modules/llm/types';
import type { IProviderSetting } from '~/types/model';
import { logger } from '~/utils/logger';

interface OpenAIModelsResponse {
  data: Array<{ id: string }>;
}

/**
 * OpenCode Go — OpenCode's hosted inference gateway (OpenAI-compatible).
 *
 * Model resolution, in priority order (same chain as DigitalOcean):
 * 1. models.dev catalog (id `opencode-go`) — models, context/completion
 *    limits and prices, refreshed daily;
 * 2. the gateway's own OpenAI-compatible /models endpoint;
 * 3. OPENCODE_API_MODELS offline fallback (`model:limit;model:limit`).
 *
 * The key is `OPENCODE_API_KEY` (the models.dev convention for this
 * provider); the base URL defaults to the Go gateway but can be overridden.
 */
export default class OpenCodeGoProvider extends BaseProvider {
  constructor() {
    super(PROVIDER_METADATA.OpenCodeGo);
  }

  private _resolveApiKey(
    apiKeys?: Record<string, string>,
    settings?: IProviderSetting,
    serverEnv: Record<string, string> = {},
  ) {
    const raw = apiKeys?.[this.name] || serverEnv.OPENCODE_API_KEY || process?.env?.OPENCODE_API_KEY;

    /*
     * Deployment dashboards routinely carry wrapping quotes or stray spaces
     * (copied from .env examples). The gateway reads the Authorization header
     * verbatim, so `Bearer "sk-…"` fails as an invalid credential even with a
     * valid key value.
     */
    return raw?.replace(/^["']+|["']+$/g, '').trim();
  }

  async getDynamicModels(
    apiKeys?: Record<string, string>,
    settings?: IProviderSetting,
    serverEnv: Record<string, string> = {},
  ): Promise<ModelInfo[]> {
    /*
     * OPENCODE_API_MODELS is an explicit owner configuration: its models come
     * FIRST (the first listed one becomes the default pick), and the catalog
     * / endpoint models are appended after it, deduped.
     */
    const modelsEnv = serverEnv.OPENCODE_API_MODELS || settings?.OPENCODE_API_MODELS;
    const envModels = modelsEnv ? this._parseModelsFromEnv(modelsEnv) : [];

    if (envModels.length > 0) {
      const envNames = new Set(envModels.map((model) => model.name));

      /*
       * Owner-listed models must survive any discovery failure: the remote
       * sources are best-effort extras appended after them.
       */
      let extraModels: ModelInfo[] = [];

      try {
        extraModels = (await this._discoverRemoteModels(apiKeys, settings, serverEnv)).filter(
          (model) => !envNames.has(model.name),
        );
      } catch (error) {
        logger.warn(`${this.name}: remote model discovery failed, using env models only`, error);
      }

      return [...envModels, ...extraModels];
    }

    return this._discoverRemoteModels(apiKeys, settings, serverEnv);
  }

  /** models.dev catalog first, then the gateway's own /models endpoint. */
  private async _discoverRemoteModels(
    apiKeys?: Record<string, string>,
    settings?: IProviderSetting,
    serverEnv: Record<string, string> = {},
  ): Promise<ModelInfo[]> {
    let catalogModels: ModelInfo[] | undefined;

    try {
      catalogModels = await getCatalogModels('opencode-go', this.name);
    } catch (error) {
      // A catalog failure must not break the /models fallback below.
      logger.warn(`${this.name}: models.dev catalog lookup failed`, error);
    }

    if (catalogModels?.length) {
      return catalogModels;
    }

    const baseUrl =
      serverEnv.OPENCODE_API_BASE_URL ||
      settings?.OPENCODE_API_BASE_URL ||
      process?.env?.OPENCODE_API_BASE_URL ||
      this.config.baseUrl;

    const apiKey = this._resolveApiKey(apiKeys, settings, serverEnv);

    if (!baseUrl || !apiKey) {
      return [];
    }

    try {
      const response = await fetch(`${baseUrl}/models`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: this.createTimeoutSignal(),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const res = (await response.json()) as OpenAIModelsResponse;

      return res.data
        .filter((model) => typeof model?.id === 'string' && !model.id.startsWith('all-'))
        .map((model) => ({
          name: model.id,
          label: model.id,
          provider: this.name,
          maxTokenAllowed: 8000,
        }));
    } catch (error) {
      logger.info(`${this.name}: Could not fetch /models endpoint, checking fallback env`, error);

      return [];
    }
  }

  /**
   * Parse OPENCODE_API_MODELS — `model:limit;model:limit` where limit is the
   * completion budget in tokens.
   */
  private _parseModelsFromEnv(modelsEnv: string): ModelInfo[] {
    if (!modelsEnv) {
      return [];
    }

    try {
      const models: ModelInfo[] = [];

      for (const entry of modelsEnv.split(';')) {
        const trimmedEntry = entry.trim();

        if (!trimmedEntry) {
          continue;
        }

        const [modelPath, limitStr] = trimmedEntry.split(':');

        if (!modelPath) {
          continue;
        }

        const limit = limitStr ? parseInt(limitStr.trim(), 10) : 8000;
        const modelName = modelPath.trim();

        if (!Number.isFinite(limit) || limit <= 0) {
          continue;
        }

        models.push({
          name: modelName,
          label: modelName,
          provider: this.name,
          maxTokenAllowed: limit,
          maxCompletionTokens: limit,
        });
      }

      logger.info(`${this.name}: Parsed ${models.length} models from env`);

      return models;
    } catch (error) {
      logger.error(`${this.name}: Error parsing OPENCODE_API_MODELS:`, error);
      return [];
    }
  }

  getModelInstance(options: {
    model: string;
    serverEnv: Env;
    apiKeys?: Record<string, string>;
    providerSettings?: Record<string, IProviderSetting>;
  }): LanguageModel {
    const { model, serverEnv, apiKeys, providerSettings } = options;
    const envRecord = this.convertEnvToRecord(serverEnv);
    const apiKey = this._resolveApiKey(apiKeys, providerSettings?.[this.name], envRecord);

    const baseUrl =
      envRecord.OPENCODE_API_BASE_URL ||
      providerSettings?.[this.name]?.OPENCODE_API_BASE_URL ||
      process?.env?.OPENCODE_API_BASE_URL ||
      this.config.baseUrl;

    if (!baseUrl || !apiKey) {
      throw new Error(`Missing configuration for ${this.name} provider`);
    }

    /*
     * The Go gateway rejects chat requests without a session id (HTTP 400
     * "MissingSessionID") and asks clients to identify themselves with their
     * own user agent. It expects a *stable* `x-opencode-session` per
     * conversation; the model instance is created once per chat request, so a
     * fresh UUID keeps the id stable for the whole turn (routing + prompt
     * caching on the gateway side).
     */
    const openai = createOpenAI({
      baseURL: baseUrl,
      apiKey,
      headers: {
        'x-opencode-session': crypto.randomUUID(),
        'User-Agent': 'boltdiy/1.0',
      },
    });

    return openai.chat(model);
  }
}
