import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ModelSelector } from './ModelSelector';
import type { ModelInfo } from '~/lib/modules/llm/types';
import type { ProviderInfo } from '~/types/model';

const providers = [
  { name: 'OpenRouter', staticModels: [] },
  { name: 'DigitalOcean', staticModels: [] },
] as unknown as ProviderInfo[];

const modelList: ModelInfo[] = [
  { name: 'glm-5.3-flash', label: 'GLM5.3 Flash', provider: 'DigitalOcean', maxTokenAllowed: 1048576 },
  { name: 'gpt-5.5', label: 'GPT-5.5', provider: 'OpenRouter', maxTokenAllowed: 1000000 },
];

describe('ModelSelector.selectProvider', () => {
  it('switches the provider without synchronously overriding the model', async () => {
    const setModel = vi.fn();
    const setProvider = vi.fn();
    const user = userEvent.setup();

    render(
      <ModelSelector
        model="gpt-5.5"
        setModel={setModel}
        provider={providers[0]}
        setProvider={setProvider}
        modelList={modelList}
        providerList={providers}
        apiKeys={{}}
      />,
    );

    // Open the provider dropdown and pick DigitalOcean
    await user.click(screen.getByText('OpenRouter'));
    await user.click(screen.getByRole('option', { name: 'DigitalOcean' }));

    expect(setProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'DigitalOcean' }));

    /*
     * The parent handler owns the model choice (Settings default → first):
     * no synchronous override with a stale first model.
     */
    expect(setModel).not.toHaveBeenCalled();
  });
});
