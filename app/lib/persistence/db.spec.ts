import type { UIMessage } from 'ai';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import {
  createChatWithNextId,
  deleteById,
  getArchivedSnapshot,
  getMessages,
  getMessagesById,
  getMessagesByUrlId,
  getSelectedChatRecords,
  getSnapshot,
  openDatabase,
  setMessages,
  setSnapshot,
} from './db';
import { getMessageText } from './messageMigration';

it('retains previous snapshots and selects the closest checkpoint in transcript order', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);

  const db = (await openDatabase())!;
  const messages: UIMessage[] = ['z-first', 'a-second', 'm-latest'].map((id) => ({ id, role: 'assistant', parts: [] }));

  const snapshots = messages.map(({ id }) => ({
    chatIndex: id,
    files: { '/home/project/version.txt': { type: 'file' as const, content: id, isBinary: false } },
  }));

  try {
    await setMessages(db, '1', messages);
    await setSnapshot(db, '1', snapshots[0]);
    await setSnapshot(db, '1', snapshots[1]);
    await setSnapshot(db, '1', snapshots[2]);

    expect(await getSnapshot(db, '1')).toEqual(snapshots[2]);
    expect(await getArchivedSnapshot(db, '1', messages.slice(0, 1))).toEqual(snapshots[0]);
    expect(await getArchivedSnapshot(db, '1', messages)).toEqual(snapshots[1]);

    await deleteById(db, '1');

    expect(await getSnapshot(db, '1')).toBeUndefined();
    expect(await getArchivedSnapshot(db, '1', messages)).toBeUndefined();
  } finally {
    db.close();
    vi.unstubAllGlobals();
  }
});

it('exports selected records in selection order with their original message fields', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());

  const db = (await openDatabase())!;

  const legacyMessage = {
    id: 'm1',
    role: 'user' as const,
    parts: [],
    content: 'legacy content',
    annotations: ['preserved'],
  };

  try {
    await setMessages(db, '1', [legacyMessage], 'first');
    await setMessages(db, '2', [], 'second');

    const records = await getSelectedChatRecords(db, ['2', 'missing', '1']);
    expect(records.map((record) => record.id)).toEqual(['2', '1']);
    expect(records[1].messages).toEqual([legacyMessage]);
  } finally {
    db.close();
    vi.unstubAllGlobals();
  }
});

it('keeps existing public URLs reachable and allocates random route ids for new chats', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());

  const db = (await openDatabase())!;

  try {
    await setMessages(db, '1', [], '2');
    await setMessages(db, '2', [], '3');

    expect((await getMessages(db, '2')).id).toBe('1');
    expect((await getMessagesById(db, '2')).id).toBe('2');

    /*
     * New chats carry a random unguessable id (the session token); provided
     * urlIds still get the collision-free -2 suffix.
     */
    const first = await createChatWithNextId(db, [], '1');

    // The first chat's record id now occupies the route namespace too.
    const second = await createChatWithNextId(db, [], first.id);

    for (const { id } of [first, second]) {
      expect(id).toMatch(/^[a-z0-9]{32,128}$/);
      expect(['1', '2', '3', '4']).not.toContain(id);
    }

    expect(first.urlId).toBe('1-2');
    expect(second.urlId).toBe(`${first.id}-2`);
    expect((await getMessages(db, '1-2')).id).toBe(first.id);
    expect((await getMessages(db, `${first.id}-2`)).id).toBe(second.id);
    expect(first.id).not.toBe(second.id);
  } finally {
    db.close();
    vi.unstubAllGlobals();
  }
});

it('allocates collision-free record IDs and URLs for concurrent imports (62fd5ad)', async () => {
  const slug = fc.stringMatching(/^[a-z][a-z0-9]{0,15}$/);

  await fc.assert(
    fc.asyncProperty(
      slug,
      fc.array(fc.string(), { minLength: 2, maxLength: 8 }),
      fc.nat(20),
      async (slug, texts, offset) => {
        vi.stubGlobal('indexedDB', new IDBFactory());

        const database = await openDatabase();

        try {
          expect(database).toBeDefined();

          const db = database!;
          await setMessages(db, String(offset + 1), [], slug);

          const newChats = await Promise.all(
            texts.map((text, index) =>
              createChatWithNextId(
                db,
                [{ id: `message-${index}`, role: 'user', parts: [{ type: 'text', text }] }],
                slug,
                undefined,
                undefined,
                true,
              ),
            ),
          );

          expect(new Set(newChats.map(({ id }) => id)).size).toBe(texts.length);
          expect(newChats.every(({ id }) => /^[a-z0-9]{32,128}$/.test(id) && id !== String(offset + 1))).toBe(true);
          expect(new Set(newChats.map(({ urlId }) => urlId))).toEqual(
            new Set(texts.map((_, index) => `${slug}-${index + 2}`)),
          );

          for (const [index, { id, urlId }] of newChats.entries()) {
            const byId = await getMessagesById(db, id);
            const byUrl = await getMessagesByUrlId(db, urlId!);
            expect(byUrl).toEqual(byId);
            expect(getMessageText(byId.messages[0])).toBe(texts[index]);
          }
        } finally {
          database?.close();
          vi.unstubAllGlobals();
        }
      },
    ),
    { numRuns: 30 },
  );
});

it('opens a newer compatible IndexedDB and keeps its saved history readable (ec53455)', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 3, max: 100 }), fc.string(), async (version, text) => {
      vi.stubGlobal('indexedDB', new IDBFactory());

      let database: IDBDatabase | undefined;

      try {
        database = await openDatabase();
        expect(database).toBeDefined();
        await setMessages(
          database!,
          '1',
          [{ id: 'message', role: 'user', parts: [{ type: 'text', text }] }],
          'project',
        );
        database!.close();

        const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('boltHistory', version);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        upgraded.close();

        database = await openDatabase();
        expect(database?.version).toBe(version);

        const reopened = await getMessagesByUrlId(database!, 'project');
        expect(getMessageText(reopened.messages[0])).toBe(text);
      } finally {
        database?.close();
        vi.unstubAllGlobals();
      }
    }),
    { numRuns: 25 },
  );
});
