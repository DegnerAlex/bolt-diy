/*
 * Model pricing catalog for the per-message cost estimate (OpenCode-style).
 *
 * Prices come from models.dev — the same open catalog OpenCode uses. The
 * catalog is fetched once on the client and cached in localStorage for a day;
 * a missing network or an unknown model never blocks the chat: the UI simply
 * falls back to showing tokens without a cost.
 */

import { createScopedLogger } from '~/utils/logger';

const logger = createScopedLogger('model-pricing');

const PRICING_URL = 'https://models.dev/api.json';
const CACHE_KEY = 'bolt_model_pricing_cache';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ModelPricing {
  /** USD per 1M input (prompt) tokens. */
  input: number;

  /** USD per 1M output (completion) tokens. */
  output: number;
}

type CatalogModelShape = { cost?: { input?: number; output?: number } };

type CatalogProviderShape = { models?: Record<string, CatalogModelShape> };

type PricingCatalog = Record<string, CatalogProviderShape>;

interface CacheEntry {
  fetchedAt: number;
  catalog: PricingCatalog;
}

/** bolt provider names → models.dev provider ids. */
const PROVIDER_ID_MAP: Record<string, string> = {
  Anthropic: 'anthropic',
  OpenAI: 'openai',
  Google: 'google',
  Groq: 'groq',
  DeepSeek: 'deepseek',
  Mistral: 'mistral',
  Cohere: 'cohere',
  Perplexity: 'perplexity',
  OpenRouter: 'openrouter',
  Together: 'together',
  xAI: 'xai',
  XAI: 'xai',
  HuggingFace: 'huggingface',
  Hyperbolic: 'hyperbolic',
  Moonshot: 'moonshotai',
  ZAI: 'zhipuai',
  DigitalOcean: 'digitalocean',
  Github: 'github-copilot',
  AmazonBedrock: 'amazon-bedrock',
};

let catalogPromise: Promise<PricingCatalog | undefined> | undefined;

function readCache(): PricingCatalog | undefined {
  try {
    // localStorage is absent outside the browser (SSR, tests) — treated as no cache.
    if (typeof localStorage === 'undefined') {
      return undefined;
    }

    const raw = localStorage.getItem(CACHE_KEY);

    if (!raw) {
      return undefined;
    }

    const entry = JSON.parse(raw) as CacheEntry;

    if (Date.now() - entry.fetchedAt > CACHE_TTL_MS) {
      return undefined;
    }

    return entry.catalog;
  } catch {
    return undefined;
  }
}

function writeCache(catalog: PricingCatalog) {
  try {
    if (typeof localStorage === 'undefined') {
      return;
    }

    localStorage.setItem(CACHE_KEY, JSON.stringify({ fetchedAt: Date.now(), catalog } satisfies CacheEntry));
  } catch {
    // Storage full/unavailable — pricing is best-effort, ignore.
  }
}

async function loadCatalog(): Promise<PricingCatalog | undefined> {
  const cached = readCache();

  if (cached) {
    return cached;
  }

  if (!catalogPromise) {
    catalogPromise = (async () => {
      try {
        const response = await fetch(PRICING_URL);

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const catalog = (await response.json()) as PricingCatalog;

        writeCache(catalog);

        return catalog;
      } catch (error) {
        logger.info('Pricing catalog unavailable:', error);
        return undefined;
      }
    })();
  }

  return catalogPromise;
}

/**
 * Normalize a model id for catalog lookup: catalog entries are keyed by id
 * without vendor prefixes, and the same model may appear under several
 * spellings.
 */
function normalizeModelId(modelId: string): string[] {
  const id = modelId.toLowerCase();
  const variants = new Set<string>([id]);

  // Strip common vendor prefixes ('z-ai/glm' → 'glm…' style lookups).
  const slashIndex = id.indexOf('/');

  if (slashIndex >= 0) {
    variants.add(id.slice(slashIndex + 1));
  }

  return [...variants];
}

/**
 * Look up USD-per-1M-token pricing for a model. Returns undefined when the
 * catalog is unreachable or the model is unknown (e.g. custom OpenAILike
 * endpoints that are not in any public catalog).
 */
export async function getModelPricing(providerName: string, modelId: string): Promise<ModelPricing | undefined> {
  const catalog = await loadCatalog();

  if (!catalog) {
    return undefined;
  }

  const providerIds = [PROVIDER_ID_MAP[providerName], providerName.toLowerCase()].filter(Boolean) as string[];

  const modelVariants = normalizeModelId(modelId);

  for (const providerId of providerIds) {
    const providerCatalog = catalog[providerId];

    if (!providerCatalog) {
      continue;
    }

    /*
     * Real catalog shape: provider.models.{modelId}; the direct-key form is
     * kept only as a defensive fallback.
     */
    const modelCatalog: Record<string, CatalogModelShape> = providerCatalog.models ?? providerCatalog;

    for (const modelKey of Object.keys(modelCatalog)) {
      if (!modelVariants.includes(modelKey.toLowerCase())) {
        continue;
      }

      const cost = modelCatalog[modelKey]?.cost;

      if (typeof cost?.input === 'number' && typeof cost?.output === 'number') {
        return { input: cost.input, output: cost.output };
      }
    }
  }

  return undefined;
}

/**
 * Cost of one assistant message in USD.
 */
export function calculateCost(
  usage: { promptTokens: number; completionTokens: number },
  pricing: ModelPricing,
): number {
  return (usage.promptTokens / 1_000_000) * pricing.input + (usage.completionTokens / 1_000_000) * pricing.output;
}
