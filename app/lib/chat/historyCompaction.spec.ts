import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { compactToolHistory } from './historyCompaction';

function message(parts: unknown[]): UIMessage {
  return { id: 'm', role: 'assistant', parts } as UIMessage;
}

describe('compactToolHistory', () => {
  it('keeps the most recent messages verbatim', () => {
    const heavy = message([{ type: 'tool-project_write_file', state: 'output-available', output: { path: 'a.ts' } }]);
    const recent = message([{ type: 'text', text: 'done' }]);

    const result = compactToolHistory([heavy, heavy, heavy, recent]);

    expect(result.at(-1)).toBe(recent);
    expect(result.at(-2)).toBe(heavy);
  });

  it('replaces older tool parts with short stubs', () => {
    const heavy = message([
      { type: 'tool-project_read_file', state: 'output-available', output: { lines: ['x'.repeat(50_000)] } },
    ]);

    const filler = message([{ type: 'text', text: 'ok' }]);

    const result = compactToolHistory([heavy, filler, filler, filler, filler, filler]);
    const part = result[0].parts[0] as { type: string; text: string };

    expect(part.type).toBe('text');
    expect(part.text).toContain('project_read_file');
    expect(part.text).toContain('omitted');
    expect(part.text.length).toBeLessThan(200);
  });

  it('keeps a marker when a message compacts to nothing', () => {
    const reasoningOnly = message([{ type: 'reasoning', text: 'long reasoning' }]);
    const fillers = Array.from({ length: 5 }, () => message([{ type: 'text', text: 'filler' }]));

    const result = compactToolHistory([reasoningOnly, ...fillers]);
    const parts = result[0].parts as Array<{ type: string; text?: string }>;

    expect(parts.some((part) => part.text?.includes('earlier step omitted'))).toBe(true);
  });

  it('drops older reasoning parts and marks attachments', () => {
    const mixed = message([
      { type: 'reasoning', text: 'long reasoning' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' },
      { type: 'text', text: 'answer' },
    ]);

    const fillers = Array.from({ length: 5 }, () => message([{ type: 'text', text: 'filler' }]));

    const result = compactToolHistory([mixed, ...fillers]);
    const parts = result[0].parts as Array<{ type: string; text?: string }>;

    expect(parts.some((part) => part.type === 'reasoning')).toBe(false);

    const attachment = parts.find((part) => part.text?.includes('attachment'));
    expect(attachment).toBeDefined();
    expect(JSON.stringify(parts)).not.toContain('data:image/png');
  });
});
