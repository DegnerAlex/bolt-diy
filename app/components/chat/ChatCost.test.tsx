import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ChatCost } from './ChatCost';
import type { AnyMessage } from '~/lib/persistence/messageMigration';

vi.mock('~/utils/model-pricing', async () => {
  const actual = await vi.importActual<typeof import('~/utils/model-pricing')>('~/utils/model-pricing');

  return {
    ...actual,
    getModelPricing: vi.fn().mockResolvedValue({ input: 0.15, output: 0.5 }),
  };
});

function assistantMessage(usage: Record<string, unknown>): AnyMessage {
  return {
    id: 'a1',
    role: 'assistant',
    parts: [{ type: 'data-usage', data: usage }],
  } as unknown as AnyMessage;
}

describe('ChatCost', () => {
  it('renders the summed chat cost for messages with usage', async () => {
    render(
      <ChatCost
        messages={[
          assistantMessage({
            promptTokens: 1_000_000,
            completionTokens: 1_000_000,
            model: 'glm-5.3-flash',
            provider: 'DigitalOcean',
          }),
          assistantMessage({
            promptTokens: 2_000_000,
            completionTokens: 0,
            model: 'glm-5.3-flash',
            provider: 'DigitalOcean',
          }),
        ]}
      />,
    );

    // 1M in @0.15 + 1M out @0.5 = 0.65, plus 2M in @0.15 = 0.30 → 0.95
    await waitFor(() => expect(screen.getByText('$0.9500')).toBeInTheDocument());
  });

  it('renders nothing without usage data', () => {
    render(<ChatCost messages={[{ id: 'u1', role: 'user', parts: [] } as AnyMessage]} />);

    // Always visible: zero cost before any request
    expect(screen.getByText('$0.0000')).toBeInTheDocument();
  });

  it('renders $0.0000 when prices stay unknown', async () => {
    const { getModelPricing } = await import('~/utils/model-pricing');

    vi.mocked(getModelPricing).mockResolvedValue(undefined);

    render(
      <ChatCost
        messages={[
          assistantMessage({ promptTokens: 10, completionTokens: 10, model: 'custom', provider: 'OpenAILike' }),
        ]}
      />,
    );

    await waitFor(() => expect(getModelPricing).toHaveBeenCalled());

    expect(screen.getByText('$0.0000')).toBeInTheDocument();
  });
});
