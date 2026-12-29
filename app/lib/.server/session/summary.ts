import type { SessionStore } from './store';

/*
 * Running summary for a session (CHANGE_PLAN phase 3): every finished exchange
 * appends a short digest, so the next prompt can be built from the store
 * instead of the full message history. Deliberately LLM-free — the exchange
 * texts themselves are the source; the expensive `createSummary` pass remains
 * available for the legacy path.
 */

const MAX_SUMMARY_CHARS = 24_000;
const MAX_PART_CHARS = 2_000;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function composeSessionSummary(previous: string | undefined, userText: string, assistantText: string): string {
  const digest = `User: ${truncate(userText, MAX_PART_CHARS)}\nAssistant: ${truncate(assistantText, MAX_PART_CHARS)}`;

  const next = `${previous ?? ''}\n\n${digest}`.trim();

  if (next.length <= MAX_SUMMARY_CHARS) {
    return next;
  }

  // Keep the newest side of the summary; the oldest exchanges age out first.
  return `…${next.slice(next.length - MAX_SUMMARY_CHARS + 1)}`;
}

export async function appendSessionSummary(
  store: SessionStore,
  chatToken: string,
  userText: string,
  assistantText: string,
): Promise<void> {
  const previous = await store.getSummary(chatToken);

  await store.setSummary(chatToken, composeSessionSummary(previous, userText, assistantText));
}
