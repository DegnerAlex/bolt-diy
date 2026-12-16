import { describe, expect, it, vi } from 'vitest';

import { createOpenAI } from '@ai-sdk/openai';

import OpenCodeGoProvider from './opencode-go';
import { resetModelsCatalogCache } from '~/lib/.server/llm/models-catalog';

vi.mock('@ai-sdk/openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ai-sdk/openai')>();

  return { ...actual, createOpenAI: vi.fn(actual.createOpenAI) };
});

const provider = new OpenCodeGoProvider();

const CATALOG = {
  'opencode-go': {
    models: {
      'glm-5.4': { name: 'GLM-5.4', tool_call: true, limit: { context: 1000000, output: 131072 } },
      'bge-reranker-v2-m3': { tool_call: false, limit: { context: 8192, output: 1 } },
      'no-limits-model': { tool_call: true },
    },
  },
};

describe('OpenCodeGoProvider.getDynamicModels', () => {
  it('resolves models from the models.dev catalog (limits included, non-chat models filtered)', async () => {
    resetModelsCatalogCache();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(CATALOG), { status: 200 }));

    const models = await provider.getDynamicModels(undefined, undefined, { OPENCODE_API_KEY: 'k' });

    expect(fetchSpy).toHaveBeenCalledWith('https://models.dev/api.json', expect.anything());

    const names = models.map((model) => model.name);

    // tool_call: false (embedding/reranker) models cannot drive the chat loop
    expect(names).toContain('glm-5.4');
    expect(names).toContain('no-limits-model');
    expect(names).not.toContain('bge-reranker-v2-m3');

    const glm = models.find((model) => model.name === 'glm-5.4');

    expect(glm?.maxTokenAllowed).toBe(1000000);
    expect(glm?.maxCompletionTokens).toBe(131072);

    // The picker filters by the bolt provider name, not the catalog id
    expect(models.every((model) => model.provider === 'OpenCodeGo')).toBe(true);
  });

  it('falls back to the gateway /models endpoint when the catalog is unreachable', async () => {
    resetModelsCatalogCache();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('offline')) // catalog
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'glm-5.4' }, { id: 'all-mini-lm-l6-v2' }] }), { status: 200 }),
      );

    const models = await provider.getDynamicModels(undefined, undefined, {
      OPENCODE_API_KEY: 'k',
    });

    // all-* entries (embedders) are excluded
    expect(models.map((model) => model.name)).toEqual(['glm-5.4']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenLastCalledWith(
      'https://opencode.ai/inference/go/openai/v1/models',
      expect.objectContaining({ headers: { Authorization: 'Bearer k' } }),
    );
  });

  it('falls back to OPENCODE_API_MODELS with completion budgets when both sources are down', async () => {
    resetModelsCatalogCache();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

    const models = await provider.getDynamicModels(undefined, undefined, {
      OPENCODE_API_KEY: 'k',
      OPENCODE_API_MODELS: 'glm-5.3-flash:32768',
    });

    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe('glm-5.3-flash');
    expect(models[0]?.maxTokenAllowed).toBe(32768);
    expect(models[0]?.maxCompletionTokens).toBe(32768);
  });

  it('keeps env models when remote discovery throws', async () => {
    resetModelsCatalogCache();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

    const models = await provider.getDynamicModels(undefined, undefined, {
      OPENCODE_API_KEY: 'k',
      OPENCODE_API_MODELS: 'glm-5.3-flash:32768',
    });

    // The discovery failure must not kill the owner-configured list
    expect(models.map((model) => model.name)).toEqual(['glm-5.3-flash']);
  });

  it('sends a session id and client user agent on chat requests', () => {
    const createOpenAIMock = vi.mocked(createOpenAI);
    createOpenAIMock.mockClear();
    createOpenAIMock.mockReturnValue({ chat: () => 'MODEL' } as never);

    provider.getModelInstance({
      model: 'glm-5.3-flash',
      serverEnv: { OPENCODE_API_KEY: 'k' } as never,
    });

    expect(createOpenAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://opencode.ai/inference/go/openai/v1',
        headers: {
          'x-opencode-session': expect.any(String),
          'User-Agent': 'boltdiy/1.0',
        },
      }),
    );
  });
});
