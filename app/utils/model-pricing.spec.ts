import { afterEach, describe, expect, it, vi } from 'vitest';

import { calculateCost } from './model-pricing';

const CATALOG = {
  anthropic: {
    models: {
      'claude-sonnet-4': { cost: { input: 3, output: 15 } },
    },
  },
  openrouter: {
    models: {
      'z-ai/glm-5.3-flash': { cost: { input: 0.2, output: 1 } },
    },
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('calculateCost', () => {
  it('computes prompt + completion cost in USD', () => {
    // 1M prompt at $3/M + 1M completion at $15/M
    expect(calculateCost({ promptTokens: 1_000_000, completionTokens: 1_000_000 }, { input: 3, output: 15 })).toBe(18);
  });

  it('scales linearly with token counts', () => {
    expect(calculateCost({ promptTokens: 1000, completionTokens: 2000 }, { input: 3, output: 15 })).toBeCloseTo(
      (1000 / 1e6) * 3 + (2000 / 1e6) * 15,
      12,
    );
  });
});

describe('getModelPricing', () => {
  const freshModule = async () => {
    // The module caches the catalog promise; reset for a clean fetch mock per test.
    vi.resetModules();

    return import('./model-pricing');
  };

  it('maps bolt provider names to catalog provider ids', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(CATALOG), { status: 200 }));

    const { getModelPricing } = await freshModule();
    const pricing = await getModelPricing('Anthropic', 'claude-sonnet-4');

    expect(pricing).toEqual({ input: 3, output: 15 });
  });

  it('strips vendor prefixes from model ids', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(CATALOG), { status: 200 }));

    const { getModelPricing } = await freshModule();
    const pricing = await getModelPricing('OpenRouter', 'z-ai/glm-5.3-flash');

    expect(pricing).toEqual({ input: 0.2, output: 1 });
  });

  it('returns undefined for unknown models instead of failing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(CATALOG), { status: 200 }));

    const { getModelPricing } = await freshModule();
    await expect(getModelPricing('OpenAILike', 'glm-5.3-flash')).resolves.toBeUndefined();
  });

  it('returns undefined when the catalog is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

    const { getModelPricing } = await freshModule();
    await expect(getModelPricing('Anthropic', 'claude-sonnet-4')).resolves.toBeUndefined();
  });
});
