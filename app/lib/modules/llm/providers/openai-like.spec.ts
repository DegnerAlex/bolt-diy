import { describe, expect, it, vi } from 'vitest';

import OpenAILikeProvider from './openai-like';

const provider = new OpenAILikeProvider();

const envWith = (vars: Record<string, string>) =>
  ({
    OPENAI_LIKE_API_BASE_URL: 'https://example.com/v1',
    OPENAI_LIKE_API_KEY: 'test-key',
    ...vars,
  }) as Record<string, string>;

describe('OpenAILikeProvider.getDynamicModels', () => {
  it('parses models from OPENAI_LIKE_API_MODELS and sets the completion budget', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));

    try {
      const models = await provider.getDynamicModels(
        undefined,
        undefined,
        envWith({ OPENAI_LIKE_API_MODELS: 'glm-5.3-flash:32768;z-ai/glm-4.7-air:8000' }),
      );

      expect(models).toHaveLength(2);

      const glm = models.find((model) => model.name === 'glm-5.3-flash');

      /*
       * The `:limit` must become maxCompletionTokens too: getCompletionTokenLimit
       * prefers it over the 8192 provider default, which reasoning models can
       * exhaust before emitting the required tool call.
       */
      expect(glm?.maxCompletionTokens).toBe(32768);
      expect(glm?.maxTokenAllowed).toBe(32768);

      const air = models.find((model) => model.name === 'z-ai/glm-4.7-air');

      expect(air?.maxCompletionTokens).toBe(8000);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('applies the default budget when no limit is specified', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));

    try {
      const models = await provider.getDynamicModels(
        undefined,
        undefined,
        envWith({ OPENAI_LIKE_API_MODELS: 'glm-5.3-flash' }),
      );

      expect(models).toHaveLength(1);
      expect(models[0]?.maxCompletionTokens).toBe(8000);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('fetches the /models endpoint when reachable', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] }), { status: 200 }));

    try {
      const models = await provider.getDynamicModels(
        undefined,
        undefined,
        envWith({
          OPENAI_LIKE_API_BASE_URL: 'https://example.com/v1',
          OPENAI_LIKE_API_KEY: 'k',
          OPENAI_LIKE_API_MODELS: 'fallback-model',
        }),
      );

      // Env-configured models come first; endpoint models are appended deduped
      expect(models.map((model) => model.name)).toEqual(['fallback-model', 'glm-5.3-flash']);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://example.com/v1/models',
        expect.objectContaining({ headers: { Authorization: 'Bearer k' } }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
