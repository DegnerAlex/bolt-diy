import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSessionStore } from './d1Store';

/*
 * A minimal D1-compatible shim over Node's built-in SQLite. The production
 * engine is the platform's D1 binding; this shim exercises the same statement
 * surface (prepare/bind/run/all/first/batch, atomic batch) in vitest without a
 * workerd runtime.
 */
class D1TestShim {
  readonly #db = new DatabaseSync(':memory:');

  async exec(sql: string): Promise<void> {
    this.#db.exec(sql);
  }

  prepare(sql: string) {
    const statement = this.#db.prepare(sql);

    const runWith = (values: unknown[]) => {
      if (/^SELECT /i.test(sql)) {
        throw new Error('SELECT does not support run()');
      }

      statement.run(...(values as never[]));
    };

    const allWith = (values: unknown[]) => {
      const rows = statement.all(...(values as never[])) as Record<string, unknown>[];

      return { results: rows };
    };

    const firstWith = (values: unknown[]) =>
      (statement.get(...(values as never[])) as Record<string, unknown> | undefined) ?? null;

    return {
      bind: (...values: unknown[]) => ({
        run: async () => runWith(values),
        all: async () => allWith(values),
        first: async () => firstWith(values),
      }),
      run: async (...values: unknown[]) => runWith(values),
      all: async (...values: unknown[]) => allWith(values),
      first: async (...values: unknown[]) => firstWith(values),
    };
  }

  async batch(statements: Array<{ run: () => Promise<void> }>): Promise<unknown> {
    this.#db.exec('BEGIN');

    try {
      for (const statement of statements) {
        await statement.run();
      }

      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');

      throw error;
    }

    return [];
  }
}

function hash(content: string): string {
  return createHash('sha1').update(Buffer.from(content, 'utf8')).digest('hex');
}

const TOKEN = 'a'.repeat(64);

describe('d1 session store', () => {
  let store: ReturnType<typeof createSessionStore>;

  beforeEach(() => {
    store = createSessionStore(new D1TestShim() as unknown as D1Database);
  });

  it('starts a session at revision 0 and keeps the revision on re-init', async () => {
    expect(await store.initSession(TOKEN)).toBe(0);
    expect(await store.initSession(TOKEN)).toBe(0);
    expect(await store.getRevision(TOKEN)).toBe(0);
  });

  it('applies a delta with a matching base revision and bumps revision once', async () => {
    await store.initSession(TOKEN);

    const outcome = await store.applyDelta(TOKEN, 0, {
      upserted: [{ path: '/home/project/src/a.ts', content: 'const a = 1;', isBinary: false }],
      deleted: [],
    });

    expect(outcome).toEqual({ status: 'applied', revision: 1 });
    expect(await store.getFile(TOKEN, '/home/project/src/a.ts')).toMatchObject({
      path: '/home/project/src/a.ts',
      content: 'const a = 1;',
      isBinary: false,
      hash: hash('const a = 1;'),
      size: 12,
    });
  });

  it('refuses a stale batch with resync and the current revision', async () => {
    await store.initSession(TOKEN);

    await store.applyDelta(TOKEN, 0, {
      upserted: [{ path: '/home/project/a.ts', content: 'a', isBinary: false }],
      deleted: [],
    });

    const outcome = await store.applyDelta(TOKEN, 0, {
      upserted: [{ path: '/home/project/b.ts', content: 'b', isBinary: false }],
      deleted: [],
    });

    expect(outcome).toEqual({ status: 'resync', revision: 1 });
    expect(await store.getFile(TOKEN, '/home/project/b.ts')).toBeUndefined();
  });

  it('keeps stored content when a manifest entry carries the same hash', async () => {
    await store.initSession(TOKEN);

    await store.applyDelta(TOKEN, 0, {
      upserted: [{ path: '/home/project/a.ts', content: 'a', isBinary: false }],
      deleted: [],
    });

    const outcome = await store.putManifest(TOKEN, [
      { path: '/home/project/a.ts', hash: hash('a'), size: 1, isBinary: false },
      { path: '/home/project/new.ts', hash: hash('new'), size: 3, isBinary: false },
    ]);

    expect(outcome.status).toBe('applied');
    expect((await store.getFile(TOKEN, '/home/project/a.ts'))?.content).toBe('a');
    expect(await store.getFile(TOKEN, '/home/project/new.ts')).toBeUndefined();
  });

  it('removes paths that are no longer listed by the manifest', async () => {
    await store.initSession(TOKEN);

    await store.applyDelta(TOKEN, 0, {
      upserted: [
        { path: '/home/project/keep.ts', content: 'keep', isBinary: false },
        { path: '/home/project/drop.ts', content: 'drop', isBinary: false },
      ],
      deleted: [],
    });

    await store.putManifest(TOKEN, [{ path: '/home/project/keep.ts', hash: hash('keep'), size: 4, isBinary: false }]);

    expect(await store.getFile(TOKEN, '/home/project/drop.ts')).toBeUndefined();
    expect((await store.getManifest(TOKEN))!.entries).toHaveLength(1);
  });

  it('stores and returns binary content losslessly', async () => {
    await store.initSession(TOKEN);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

    await store.putFile(TOKEN, { path: '/home/project/assets/logo.png', content: png, isBinary: true });

    const file = (await store.getFile(TOKEN, '/home/project/assets/logo.png'))!;

    expect(file.isBinary).toBe(true);
    expect(Buffer.from(file.content, 'base64').toString('base64')).toBe(png);
  });

  it('filters binary and oversized rows out of getFilesWithContent', async () => {
    await store.initSession(TOKEN);

    await store.applyDelta(TOKEN, 0, {
      upserted: [
        { path: '/home/project/text.ts', content: 'text', isBinary: false },
        { path: '/home/project/logo.webp', content: 'aGVsbG8=', isBinary: true },
        { path: '/home/project/big.ts', content: 'x'.repeat(250_000), isBinary: false },
      ],
      deleted: [],
    });

    const files = await store.getFilesWithContent(TOKEN, 200_000);

    expect([...files.keys()]).toEqual(['/home/project/text.ts']);
  });

  it('caches and returns the chat summary', async () => {
    await store.initSession(TOKEN);

    await store.setSummary(TOKEN, 'The project is a React landing page');

    expect(await store.getSummary(TOKEN)).toBe('The project is a React landing page');
  });

  it('deletes a session together with its files', async () => {
    await store.initSession(TOKEN);

    await store.applyDelta(TOKEN, 0, {
      upserted: [{ path: '/home/project/a.ts', content: 'a', isBinary: false }],
      deleted: [],
    });

    await store.deleteSession(TOKEN);

    expect(await store.getRevision(TOKEN)).toBeUndefined();
    expect(await store.getManifest(TOKEN)).toBeUndefined();
  });

  it('rejects invalid session tokens', async () => {
    await expect(store.initSession('../escape')).rejects.toThrow('Invalid session token');
    expect(await store.getRevision('short')).toBeUndefined();
  });
});
