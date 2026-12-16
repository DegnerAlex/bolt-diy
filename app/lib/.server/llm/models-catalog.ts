import type { ModelInfo } from '~/lib/modules/llm/types';
import { createScopedLogger } from '~/utils/logger';

/*
 * models.dev — the open model catalog OpenCode uses as its single source of
 * truth for providers, models, limits and prices. bolt's catalog-driven
 * providers (DigitalOcean et al.) read their model lists from here instead of
 * hardcoding them, so new models appear without bolt releases.
 */

const logger = createScopedLogger('models-catalog');

const CATALOG_URL = 'https://models.dev/api.json';
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

interface CatalogModel {
  name?: string;
  tool_call?: boolean;
  limit?: { context?: number; output?: number };
  cost?: { input?: number; output?: number };
}

interface CatalogProvider {
  models?: Record<string, CatalogModel>;
}

type Catalog = Record<string, CatalogProvider>;

interface CacheEntry {
  fetchedAt: number;
  catalog: Catalog;
}

let cache: CacheEntry | undefined;

/** Test hook: forget the cached catalog so the next call re-fetches. */
export function resetModelsCatalogCache() {
  cache = undefined;
}

async function loadCatalog(): Promise<Catalog | undefined> {
  if (cache && Date.now() - cache.fetchedAt < CATALOG_TTL_MS) {
    return cache.catalog;
  }

  /*
   * No module-scope inflight dedupe here: workerd forbids a promise created
   * in one request from settling in another ("This promise was created by a
   * request that has since ended"), so sharing a pending fetch promise across
   * requests poisons every later caller — the `finally` that would clear the
   * memoized promise can never run. Only already-resolved values are shared.
   * Concurrent cold-start requests duplicate the fetch, which is fine for a
   * once-a-day catalog.
   */
  try {
    const response = await fetch(CATALOG_URL, {
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const catalog = (await response.json()) as Catalog;

    cache = { fetchedAt: Date.now(), catalog };

    return catalog;
  } catch (error) {
    logger.info('Catalog unavailable:', error);

    // Stale entries still beat an empty picker: expired data is better than
    // no data while models.dev is unreachable.
    return cache?.catalog;
  }
}

/**
 * Models of a catalog provider, shaped for bolt's model picker:
 *
 * - embedding/reranker models (`tool_call: false`) are excluded — they cannot
 *   drive the chat, whose agent loop requires tool calls;
 * - `limit.context` maps to `maxTokenAllowed` (the context-size hint);
 * - `limit.output` maps to `maxCompletionTokens` (the completion budget the
 *   output-limit guard reads);
 * - every entry carries the bolt provider name (e.g. `DigitalOcean`), NOT the
 *   catalog id — the model selector filters by it.
 *
 * Returns undefined when the catalog is unreachable or the provider is
 * unknown to it — callers fall back to their own sources.
 */
export async function getCatalogModels(providerId: string, boltProviderName: string): Promise<ModelInfo[] | undefined> {
  const catalog = await loadCatalog();

  const provider = catalog?.[providerId];

  if (!provider?.models) {
    return undefined;
  }

  const models: ModelInfo[] = [];

  for (const [modelId, details] of Object.entries(provider.models)) {
    if (details.tool_call === false) {
      continue;
    }

    models.push({
      name: modelId,
      label: details.name ?? modelId,
      provider: boltProviderName,
      maxTokenAllowed: details.limit?.context ?? 8000,
      ...(details.limit?.output && { maxCompletionTokens: details.limit.output }),
    });
  }

  return models;
}
