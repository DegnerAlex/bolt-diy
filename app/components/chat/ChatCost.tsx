import { useEffect, useMemo, useState } from 'react';

import { getMessageAnnotations, type AnyMessage } from '~/lib/persistence/messageMigration';
import { calculateCost, getModelPricing, type ModelPricing } from '~/utils/model-pricing';

interface ChatCostProps {
  messages: AnyMessage[];
}

interface UsageEntry {
  promptTokens: number;
  completionTokens: number;
  model?: string;
  provider?: string;

  /** Prices stated by the server; skip the catalog when present. */
  pricing?: { input: number; output: number };
}

/**
 * Extract the cumulative usage of a single assistant message (the server
 * emits a final data-usage part per response; every message's usage covers
 * all its agent-loop steps).
 */
function collectUsageEntries(messages: AnyMessage[]): UsageEntry[] {
  const entries: UsageEntry[] = [];

  for (const message of messages) {
    if (message?.role !== 'assistant') {
      continue;
    }

    const usageAnnotations = getMessageAnnotations(message).filter((annotation) => annotation.type === 'usage');

    for (const annotation of usageAnnotations) {
      const { promptTokens, completionTokens, model, provider, pricing } = annotation as Record<string, unknown>;

      if (typeof promptTokens === 'number' && typeof completionTokens === 'number') {
        entries.push({
          promptTokens,
          completionTokens,
          model: typeof model === 'string' ? model : undefined,
          provider: typeof provider === 'string' ? provider : undefined,
          pricing:
            pricing &&
            typeof pricing === 'object' &&
            typeof (pricing as any).input === 'number' &&
            typeof (pricing as any).output === 'number'
              ? { input: (pricing as any).input, output: (pricing as any).output }
              : undefined,
        });
      }
    }
  }

  return entries;
}

/**
 * OpenCode-style chat cost total for the composer toolbar: the estimated USD
 * spend of all assistant messages in the chat. Always visible, starting at
 * $0.0000; models missing from the catalog simply contribute nothing.
 */
export function ChatCost({ messages }: ChatCostProps) {
  const entries = useMemo(() => collectUsageEntries(messages ?? []), [messages]);
  const [pricing, setPricing] = useState<Record<string, ModelPricing | 'unknown'>>({});

  const pricingKeys = useMemo(
    () =>
      [...new Set(entries.map((entry) => `${entry.provider}:${entry.model}`))].filter(
        (key) => !key.startsWith(':') && !key.endsWith(':'),
      ),
    [entries],
  );

  useEffect(() => {
    let cancelled = false;

    for (const key of pricingKeys) {
      if (pricing[key] !== undefined) {
        continue;
      }

      const [provider, model] = key.split(':');

      void getModelPricing(provider, model).then((result) => {
        if (!cancelled) {
          setPricing((current) => ({ ...current, [key]: result ?? 'unknown' }));
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [pricingKeys, pricing]);

  const total = entries.reduce((sum, entry) => {
    if (!entry.model || !entry.provider) {
      return sum;
    }

    // Server-stated prices win over the catalog.
    const price = entry.pricing ?? pricing[`${entry.provider}:${entry.model}`];

    return price && price !== 'unknown' ? sum + calculateCost(entry, price) : sum;
  }, 0);

  // Always visible: $0.0000 before any usage or when prices are unknown.
  return (
    <div
      className="ml-auto text-xs text-bolt-elements-item-contentDefault whitespace-nowrap"
      title="Estimated cost of this chat (from the models.dev catalog)"
    >
      ${total.toFixed(4)}
    </div>
  );
}
