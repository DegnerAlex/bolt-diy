import { describe, expect, it, vi } from 'vitest';
import { SessionSync, type SyncTransport } from './syncQueue';
import type { FileDelta, FileUpsert, ManifestEntry } from '~/lib/.server/session/store';

function entry(path: string, hash: string, isBinary = false): ManifestEntry {
  return { path, hash, size: hash.length, isBinary };
}

function createTransport(overrides: Partial<SyncTransport> = {}): SyncTransport {
  return {
    init: vi.fn(async () => 0),
    getManifest: vi.fn(async () => ({ revision: 0, entries: [] })),
    sync: vi.fn(async () => 1),
    ...overrides,
  };
}

const CONTENTS: Record<string, string> = {
  '/home/project/a.ts': 'a',
  '/home/project/b.ts': 'b',
};

function createSync(transport: SyncTransport, pointUpload?: (upsert: FileUpsert) => Promise<boolean>) {
  const sync = new SessionSync({
    transport,
    pointUpload,
    async buildLocalManifest() {
      return Object.entries(CONTENTS).map(([path, content]) => ({
        path,
        hash: `h-${content}`,
        size: content.length,
        isBinary: false,
      }));
    },
    resolveContent(path) {
      return CONTENTS[path];
    },
  });

  return sync;
}

describe('SessionSync', () => {
  it('arms the session with the revision from init and reports unavailable servers', async () => {
    const disabled = createSync(createTransport({ init: vi.fn(async () => 'disabled' as const) }));
    const state = await disabled.enableSession('t'.repeat(64));

    expect(state).toBeUndefined();
    expect(disabled.unavailable).toBe(true);

    const enabled = createSync(createTransport({ init: vi.fn(async () => 7) }));
    const armed = await enabled.enableSession('t'.repeat(64));

    expect(armed).toEqual({ chatToken: 't'.repeat(64), revision: 7 });
  });

  it('flushes queued mutations in one revision-guarded batch', async () => {
    const transport = createTransport({ sync: vi.fn(async () => 1) });
    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'a', isBinary: false });
    sync.queueDelete('/home/project/gone.ts');

    expect(await sync.flush()).toBe(true);

    expect(transport.sync).toHaveBeenCalledWith('t'.repeat(64), 0, {
      upserted: [{ path: '/home/project/a.ts', content: 'a', isBinary: false }],
      deleted: ['/home/project/gone.ts'],
    });
    expect(sync.state?.revision).toBe(1);
    expect(sync.pendingCount).toBe(0);
  });

  it('coalesces repeated mutations of one path to the latest content', async () => {
    const transport = createTransport();
    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'one', isBinary: false });
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'two', isBinary: false });

    await sync.flush();

    const delta = vi.mocked(transport.sync).mock.calls[0][2] as FileDelta;

    expect(delta.upserted).toEqual([{ path: '/home/project/a.ts', content: 'two', isBinary: false }]);
  });

  it('splits large pending sets across several batches', async () => {
    const transport = createTransport({ sync: vi.fn(async (token: string, base: number) => base + 1) });
    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));

    for (let index = 0; index < 450; index++) {
      sync.queueUpsert({ path: `/home/project/f${index}.ts`, content: 'x', isBinary: false });
    }

    expect(await sync.flush()).toBe(true);
    expect(transport.sync).toHaveBeenCalledTimes(9);
    expect(sync.pendingCount).toBe(0);
  });

  it('bounds batches by bytes so a burst of large files streams in parts', async () => {
    const transport = createTransport({ sync: vi.fn(async (token: string, base: number) => base + 1) });
    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));

    // 20 files of ~700 KB each: ~14 MB total — one batch would 413.
    for (let index = 0; index < 20; index++) {
      sync.queueUpsert({ path: `/home/project/big${index}.ts`, content: 'x'.repeat(700_000), isBinary: false });
    }

    expect(await sync.flush()).toBe(true);

    const calls = vi.mocked(transport.sync).mock.calls;

    const batchBytes = calls.map(([, , delta]) =>
      delta.upserted.reduce((sum, upsert) => sum + upsert.content.length, 0),
    );

    expect(calls.length).toBeGreaterThan(1);
    expect(batchBytes.every((bytes) => bytes <= 2 * 1024 * 1024)).toBe(true);
    expect(sync.pendingCount).toBe(0);
  });

  it('routes oversized files through the point upload instead of the sync batch', async () => {
    const transport = createTransport({ sync: vi.fn(async (token: string, base: number) => base + 1) });
    const pointUpload = vi.fn(async () => true);
    const sync = createSync(transport, pointUpload);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/huge.bin', content: 'b'.repeat(3_000_000), isBinary: true });

    expect(await sync.flush()).toBe(true);

    expect(transport.sync).not.toHaveBeenCalled();
    expect(pointUpload).toHaveBeenCalledWith({
      path: '/home/project/huge.bin',
      content: 'b'.repeat(3_000_000),
      isBinary: true,
    });
    expect(sync.pendingCount).toBe(0);
  });

  it('keeps an oversized file pending when the point upload fails', async () => {
    const transport = createTransport();
    const pointUpload = vi.fn(async () => false);
    const sync = createSync(transport, pointUpload);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/huge.bin', content: 'b'.repeat(3_000_000), isBinary: true });

    expect(await sync.flush()).toBe(false);
    expect(sync.pendingCount).toBe(1);
  });

  it('recreates a lost server session and re-uploads the local state', async () => {
    const transport = createTransport({
      init: vi.fn(async () => 0),
      getManifest: vi.fn(async () => ({ revision: 0, entries: [] })),
      sync: vi
        .fn<() => Promise<number | 'resync' | 'no-session'>>()
        .mockResolvedValueOnce('no-session')
        .mockResolvedValueOnce(1),
    });

    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'a', isBinary: false });

    expect(await sync.flush()).toBe(true);

    // enableSession + the recreation during flush
    expect(transport.init).toHaveBeenCalledTimes(2);
    expect(sync.state?.revision).toBe(1);
    expect(sync.pendingCount).toBe(0);
  });

  it('reports failure for an oversized file when no point upload is wired', async () => {
    const transport = createTransport();
    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/huge.bin', content: 'b'.repeat(3_000_000), isBinary: true });

    expect(await sync.flush()).toBe(false);
    expect(transport.sync).not.toHaveBeenCalled();
  });

  it('reconciles by manifest hashes after a resync and re-sends only the divergence', async () => {
    const syncCalls: FileDelta[] = [];

    const transport = createTransport({
      sync: vi.fn(async (_token: string, base: number, delta: FileDelta) => {
        syncCalls.push(delta);

        // first call: server revision is ahead → resync; second: applied
        return syncCalls.length === 1 ? ('resync' as const) : base + 1;
      }),
      getManifest: vi.fn(async () => ({
        revision: 5,
        entries: [entry('/home/project/server-only.ts', 'stale-hash'), entry('/home/project/a.ts', 'h-a')],
      })),
    });

    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'a', isBinary: false });

    expect(await sync.flush()).toBe(true);
    expect(sync.state?.revision).toBe(6);

    // The second (applied) batch carries the divergence: the server-only path must be deleted.
    const applied = syncCalls[1]!;

    expect(applied.deleted).toContain('/home/project/server-only.ts');
    expect(applied.upserted.some((upsert) => upsert.path === '/home/project/a.ts')).toBe(true);
    expect(sync.pendingCount).toBe(0);
  });

  it('keeps items pending and returns false when the transport keeps failing', async () => {
    const transport = createTransport({
      sync: vi.fn(async () => {
        throw new Error('network');
      }),
    });

    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));
    sync.queueUpsert({ path: '/home/project/a.ts', content: 'a', isBinary: false });

    expect(await sync.flush({ maxAttempts: 2 })).toBe(false);
    expect(sync.pendingCount).toBe(1);
    expect(transport.sync).toHaveBeenCalledTimes(2);
  });

  it('returns false without a session and does not call the transport', async () => {
    const transport = createTransport();
    const sync = createSync(transport);

    sync.queueUpsert({ path: '/home/project/a.ts', content: 'a', isBinary: false });

    expect(await sync.flush()).toBe(false);
    expect(transport.sync).not.toHaveBeenCalled();
  });

  it('flush completes within the budget and leaves the remainder pending', async () => {
    const transport = createTransport({
      sync: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));

        return 1;
      }),
    });

    const sync = createSync(transport);

    await sync.enableSession('t'.repeat(64));

    for (let index = 0; index < 1000; index++) {
      sync.queueUpsert({ path: `/home/project/f${index}.ts`, content: 'x', isBinary: false });
    }

    const flushed = await sync.flush({ maxMs: 80 });

    expect(flushed).toBe(false);
    expect(sync.pendingCount).toBeGreaterThan(0);
  });
});
