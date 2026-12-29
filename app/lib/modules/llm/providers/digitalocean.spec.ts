import { describe, expect, it, vi } from 'vitest';

import DigitalOceanProvider from './digitalocean';
import { resetModelsCatalogCache } from '~/lib/.server/llm/models-catalog';

const provider = new DigitalOceanProvider();

const CATALOG = {
  digitalocean: {
    models: {
      'glm-5.3-flash': { name: 'GLM 5.3 Flash', tool_call: true, limit: { context: 200000, output: 32768 } },
      'bge-reranker-v2-m3': { tool_call: false, limit: { context: 8192, output: 1 } },
      'no-limits-model': { tool_call: true },
    },
  },
};

describe('DigitalOceanProvider.getDynamicModels', () => {
  it('resolves models from the models.dev catalog like OpenCode (limits included, non-chat models filtered)', async () => {
    resetModelsCatalogCache();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(CATALOG), { status: 200 }));

    const models = await provider.getDynamicModels(undefined, undefined, { DIGITALOCEAN_API_KEY: 'k' });

    expect(fetchSpy).toHaveBeenCalledWith('https://models.dev/api.json', expect.anything());

    const names = models.map((model) => model.name);

    // tool_call: false (embedding/reranker) models cannot drive the chat loop
    expect(names).toContain('glm-5.3-flash');
    expect(names).toContain('no-limits-model');
    expect(names).not.toContain('bge-reranker-v2-m3');

    const glm = models.find((model) => model.name === 'glm-5.3-flash');

    expect(glm?.maxTokenAllowed).toBe(200000);
    expect(glm?.maxCompletionTokens).toBe(32768);

    // The picker filters by the bolt provider name, not the catalog id
    expect(models.every((model) => model.provider === 'DigitalOcean')).toBe(true);
  });

  it('falls back to the /models endpoint when the catalog is unreachable', async () => {
    resetModelsCatalogCache();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('offline')) // catalog
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }, { id: 'all-mini-lm-l6-v2' }] }), { status: 200 }),
      );

    const models = await provider.getDynamicModels(undefined, undefined, {
      DIGITALOCEAN_API_BASE_URL: 'https://inference.digitalocean.com/v1',
      DIGITALOCEAN_API_KEY: 'k',
    });

    // all-* entries (embedders) are excluded
    expect(models.map((model) => model.name)).toEqual(['glm-5.3-flash']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to DIGITALOCEAN_API_MODELS with completion budgets when both sources are down', async () => {
    resetModelsCatalogCache();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

    const models = await provider.getDynamicModels(undefined, undefined, {
      DIGITALOCEAN_API_KEY: 'k',
      DIGITALOCEAN_API_MODELS: 'glm-5.3-flash:32768',
    });

    expect(models).toHaveLength(1);
    expect(models[0]?.maxTokenAllowed).toBe(32768);
    expect(models[0]?.maxCompletionTokens).toBe(32768);
  });

  it('accepts the key under either naming convention', async () => {
    resetModelsCatalogCache();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

    for (const keyVar of ['DIGITALOCEAN_API_KEY', 'DIGITALOCEAN_ACCESS_TOKEN']) {
      const models = await provider.getDynamicModels(undefined, undefined, {
        [keyVar]: 'k',
        DIGITALOCEAN_API_MODELS: 'glm-5.3-flash',
      });

      expect(models).toHaveLength(1);
    }
  });
});

describe('DigitalOceanProvider.getModelInstance', () => {
  it('falls back to the metadata base URL when DIGITALOCEAN_API_BASE_URL is unset', () => {
    const instance = provider.getModelInstance({
      model: 'glm-5.3-flash',
      serverEnv: { DIGITALOCEAN_API_KEY: 'k' } as never,
    });

    expect(instance).toBeDefined();
  });

  it('still throws when neither settings nor environment carry a key', () => {
    vi.stubEnv('DIGITALOCEAN_API_KEY', '');
    vi.stubEnv('DIGITALOCEAN_ACCESS_TOKEN', '');

    try {
      expect(() => provider.getModelInstance({ model: 'glm-5.3-flash', serverEnv: {} as never })).toThrow(
        /Missing configuration/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
