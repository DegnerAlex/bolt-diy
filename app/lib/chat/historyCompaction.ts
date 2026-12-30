import type { UIMessage } from 'ai';

/*
 * Agent conversations grow fast: every write tool call carries the whole file
 * in its input, every read carries it in its output, and a few exchanges can
 * add up to hundreds of thousands of tokens that the model re-processes on
 * every step. The recent exchanges stay verbatim (the model needs the current
 * state and pending results), while older tool payloads, attachments and
 * reasoning shrink to short stubs — anything needed again is one tool call
 * away.
 */

const KEEP_RECENT_MESSAGES = 4;

/**
 * Returns a replacement for an old part: a stub string, `null` to drop the
 * part entirely, or `false` to keep it as-is.
 */
function stubFor(partType: string): string | null | false {
  if (partType.startsWith('tool-')) {
    return `[${partType.slice(5)}: previous tool result omitted — call the tool again if you need it]`;
  }

  if (partType === 'file') {
    return '[attachment omitted]';
  }

  if (partType === 'reasoning') {
    return null; // older reasoning is dropped entirely
  }

  return false;
}

function compactMessage(message: UIMessage): UIMessage {
  const parts = message.parts;

  if (!Array.isArray(parts)) {
    return message;
  }

  const compacted: UIMessage['parts'] = [];

  for (const part of parts) {
    const type = (part as { type?: string }).type ?? '';
    const replacement = stubFor(type);

    if (replacement === false) {
      compacted.push(part);

      continue;
    }

    if (replacement === null) {
      continue;
    }

    compacted.push({ type: 'text', text: replacement } as UIMessage['parts'][number]);
  }

  /*
   * A message can compact to nothing (e.g. it held only older reasoning) — an
   * empty parts array risks provider 400s on the model conversion, so the
   * message keeps a minimal marker instead.
   */
  if (compacted.length === 0) {
    compacted.push({ type: 'text', text: '[earlier step omitted]' } as UIMessage['parts'][number]);
  }

  return { ...message, parts: compacted };
}

export function compactToolHistory(messages: UIMessage[]): UIMessage[] {
  const cutoff = Math.max(messages.length - KEEP_RECENT_MESSAGES, 0);

  return messages.map((message, index) => (index < cutoff ? compactMessage(message) : message));
}
