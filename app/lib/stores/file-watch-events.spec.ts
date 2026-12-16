import type { PathWatcherEvent } from '@webcontainer/api';
import { describe, expect, it } from 'vitest';

import { applyFileWatchEvents } from './file-watch-events';

const base64Of = (bytes: number[]) => Buffer.from(bytes).toString('base64');

const event = (partial: {
  type: 'add_file' | 'change';
  path: string;
  buffer?: Uint8Array;
}): PathWatcherEvent => {
  const now = Date.now();

  return {
    mtime: now,
    ino: 1,
    ...partial,
  } as PathWatcherEvent;
};

describe('applyFileWatchEvents', () => {
  it('re-encodes binary watcher events to base64 instead of blanking the content', () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00];

    const next = applyFileWatchEvents({}, [event({ type: 'add_file', path: '/home/project/logo.png', buffer: new Uint8Array(png) })]);

    expect(next?.['/home/project/logo.png']).toEqual({
      type: 'file',
      content: base64Of(png),
      isBinary: true,
    });
  });

  it('keeps the previous base64 when a binary event arrives without a buffer', () => {
    const previous = {
      '/home/project/logo.png': { type: 'file' as const, content: 'aGVsbG8=', isBinary: true },
    };

    const next = applyFileWatchEvents(previous, [event({ type: 'change', path: '/home/project/logo.png' })]);

    // No update when nothing changed: fall back to the previous entry itself
    const entry = (next ?? previous)['/home/project/logo.png'];

    expect((entry as { content?: string })?.content).toBe('aGVsbG8=');
  });

  it('still decodes text files from the watcher buffer', () => {
    const next = applyFileWatchEvents(
      {},
      [event({ type: 'change', path: '/home/project/index.ts', buffer: new TextEncoder().encode('export const x = 1;') })],
    );

    expect(next?.['/home/project/index.ts']).toEqual({
      type: 'file',
      content: 'export const x = 1;',
      isBinary: false,
    });
  });
});
