import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { connectorsConfigLoader } from './api.connectors-config';

describe('connectorsConfigLoader', () => {
  // Isolate the loader from the developer's real .env values
  beforeEach(() => {
    vi.stubEnv('VITE_GITHUB_ACCESS_TOKEN', '');
    vi.stubEnv('VITE_GITHUB_TOKEN_TYPE', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const loader = (env: Record<string, string | undefined>) =>
    connectorsConfigLoader({ context: { cloudflare: { env } } });

  it('detects a configured GitHub connector from runtime env', async () => {
    const response = await loader({
      VITE_GITHUB_ACCESS_TOKEN: 'github_pat_test_token_1234567890',
      VITE_GITHUB_TOKEN_TYPE: 'fine-grained',
    });

    await expect(response.json()).resolves.toEqual({
      github: { configured: true, tokenType: 'fine-grained' },
    });
  });

  it('defaults the token type to classic when the variable is absent', async () => {
    const response = await loader({ VITE_GITHUB_ACCESS_TOKEN: 'ghp_abcdefabcdefabcdef1234567890' });

    await expect(response.json()).resolves.toEqual({
      github: { configured: true, tokenType: 'classic' },
    });
  });

  it('does not report configured without the token', async () => {
    const response = await loader({ VITE_GITHUB_TOKEN_TYPE: 'classic' });

    await expect(response.json()).resolves.toEqual({ github: { configured: false, tokenType: undefined } });
  });

  it('does not report configured for placeholder tokens', async () => {
    for (const token of [
      'your_github_personal_access_token_here',
      'something_here_too_long_to_be_a_placeholder_xxx',
    ]) {
      const response = await loader({ VITE_GITHUB_ACCESS_TOKEN: token });

      await expect(response.json()).resolves.toEqual({ github: { configured: false, tokenType: undefined } });
    }
  });

  it('ignores short garbage tokens', async () => {
    const response = await loader({ VITE_GITHUB_ACCESS_TOKEN: 'short' });

    await expect(response.json()).resolves.toEqual({ github: { configured: false, tokenType: undefined } });
  });
});
