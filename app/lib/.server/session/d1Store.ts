import { createHash } from 'node:crypto';
import type { ApplyOutcome, FileDelta, FileUpsert, ManifestEntry, SessionSnapshot, SessionStore } from './store';
import { isValidChatToken, isValidSessionPath } from '~/lib/session/tokens';

/*
 * SQLite implementation of `SessionStore` through the Cloudflare D1 binding.
 *
 * Revision guarding without transactions: a delta runs as one atomic
 * `db.batch(...)` whose FIRST statement is the revision guard —
 *
 *   UPDATE sessions SET revision = CASE WHEN revision = ? THEN revision + 1
 *                                ELSE NULL END, updated_at = ?
 *
 * A revision mismatch assigns NULL to a NOT NULL column, which fails the
 * statement and rolls the whole batch back; a match bumps the revision and the
 * file statements apply together. The caller converts the thrown constraint
 * error into a `resync` outcome.
 */

const SCHEMA_STATEMENTS = [
  'CREATE TABLE IF NOT EXISTS sessions (chat_token TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS session_files (chat_token TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, is_binary INTEGER NOT NULL DEFAULT 0, content BLOB, PRIMARY KEY (chat_token, path), FOREIGN KEY (chat_token) REFERENCES sessions(chat_token) ON DELETE CASCADE)',
  'CREATE INDEX IF NOT EXISTS idx_session_files_token_hash ON session_files (chat_token, hash)',
];

const GUARD_SQL =
  'UPDATE sessions SET revision = CASE WHEN revision = ? THEN revision + 1 ELSE NULL END, updated_at = ? WHERE chat_token = ?';

const UPSERT_FILE_SQL =
  'INSERT INTO session_files (chat_token, path, hash, size, is_binary, content) VALUES (?, ?, ?, ?, ?, ?) ' +
  'ON CONFLICT(chat_token, path) DO UPDATE SET hash = excluded.hash, size = excluded.size, is_binary = excluded.is_binary, content = excluded.content';

const UPSERT_MANIFEST_SQL =
  'INSERT INTO session_files (chat_token, path, hash, size, is_binary, content) VALUES (?, ?, ?, ?, ?, NULL) ' +
  'ON CONFLICT(chat_token, path) DO UPDATE SET hash = excluded.hash, size = excluded.size, is_binary = excluded.is_binary';

const DELETE_FILE_SQL = 'DELETE FROM session_files WHERE chat_token = ? AND path = ?';

const DROP_UNLISTED_SQL =
  'DELETE FROM session_files WHERE chat_token = ? AND path NOT IN (SELECT value FROM json_each(?))';

export function hashBytes(bytes: Buffer | Uint8Array): string {
  return createHash('sha1').update(bytes).digest('hex');
}

function encodeContent(upsert: FileUpsert): Uint8Array {
  const bytes = upsert.isBinary ? Buffer.from(upsert.content, 'base64') : Buffer.from(upsert.content, 'utf8');

  if (bytes.byteLength === 0) {
    throw new Error('Empty file content');
  }

  return bytes;
}

class D1SessionStore implements SessionStore {
  readonly #db: D1Database;
  #schemaReady: Promise<void> | undefined;

  constructor(database: D1Database) {
    this.#db = database;
  }

  async #ensureSchema(): Promise<void> {
    /*
     * Stores are cheap throwables (D1 prepares statements per call), but the
     * schema exec is not: cache the promise per underlying database so a
     * store-per-request pattern does not re-run the DDL every time.
     */
    this.#schemaReady ??= schemaReadyFor(this.#db);

    return this.#schemaReady;
  }

  async #revision(chatToken: string): Promise<number | undefined> {
    if (!isValidChatToken(chatToken)) {
      return undefined;
    }

    const row = await this.#db
      .prepare('SELECT revision FROM sessions WHERE chat_token = ?')
      .bind(chatToken)
      .first<{ revision: number }>();

    return row?.revision;
  }

  async initSession(chatToken: string): Promise<number> {
    if (!isValidChatToken(chatToken)) {
      throw new Error('Invalid session token');
    }

    await this.#ensureSchema();
    await this.#expireStaleSessions();

    const now = Date.now();

    await this.#db
      .prepare('INSERT OR IGNORE INTO sessions (chat_token, revision, created_at, updated_at) VALUES (?, 0, ?, ?)')
      .bind(chatToken, now, now)
      .run();

    return (await this.#revision(chatToken)) ?? 0;
  }

  /*
   * TTL cleanup (CHANGE_PLAN phase 5): sessions idle for longer than a week
   * are dropped; the FK cascade removes their files. Bounded per call so a
   * burst of inits cannot spend the request on housekeeping.
   */
  async #expireStaleSessions(): Promise<void> {
    const ttlMs = Number(process.env.SESSION_TTL_MS ?? 7 * 24 * 60 * 60 * 1000);

    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return;
    }

    try {
      await this.#db
        .prepare(
          'DELETE FROM sessions WHERE chat_token IN (SELECT chat_token FROM sessions WHERE updated_at < ? LIMIT 20)',
        )
        .bind(Date.now() - ttlMs)
        .run();
    } catch {
      // housekeeping is best-effort
    }
  }

  async getRevision(chatToken: string): Promise<number | undefined> {
    await this.#ensureSchema();

    return this.#revision(chatToken);
  }

  async applyDelta(chatToken: string, baseRevision: number, delta: FileDelta): Promise<ApplyOutcome> {
    await this.#ensureSchema();

    const current = await this.#revision(chatToken);

    if (current === undefined) {
      return { status: 'no-session' };
    }

    if (baseRevision !== current) {
      return { status: 'resync', revision: current };
    }

    const statements = [
      this.#db.prepare(GUARD_SQL).bind(baseRevision, Date.now(), chatToken),
      ...delta.upserted.map((upsert) => {
        const bytes = encodeContent(upsert);

        return this.#db
          .prepare(UPSERT_FILE_SQL)
          .bind(chatToken, upsert.path, hashBytes(bytes), bytes.byteLength, upsert.isBinary ? 1 : 0, bytes);
      }),
      ...delta.deleted.map((path) => this.#db.prepare(DELETE_FILE_SQL).bind(chatToken, path)),
    ];

    try {
      await this.#db.batch(statements);
    } catch {
      /*
       * The guard statement failed (revision moved or session vanished) and the
       * whole batch rolled back atomically.
       */
      const revision = await this.#revision(chatToken);

      if (revision === undefined) {
        return { status: 'no-session' };
      }

      return { status: 'resync', revision };
    }

    return { status: 'applied', revision: baseRevision + 1 };
  }

  async putManifest(chatToken: string, entries: ManifestEntry[]): Promise<ApplyOutcome> {
    await this.#ensureSchema();

    const current = await this.#revision(chatToken);

    if (current === undefined) {
      return { status: 'no-session' };
    }

    if (!entries.every((entry) => isValidSessionPath(entry.path))) {
      throw new Error('Invalid file path');
    }

    const existing = await this.#db
      .prepare('SELECT path, hash, is_binary FROM session_files WHERE chat_token = ?')
      .bind(chatToken)
      .all<{ path: string; hash: string; is_binary: number }>();

    const byPath = new Map((existing.results ?? []).map((row) => [row.path, row]));

    /*
     * D1 batches have practical statement-count limits, and a full manifest
     * seed can carry thousands of entries: split into chunks, each chunk one
     * atomic revision-guarded batch. The drop-unlisted sweep runs only after
     * the last chunk so an interrupted seed never deletes declared paths.
     */
    const MAX_STATEMENTS_PER_BATCH = 500;
    const chunkSize = MAX_STATEMENTS_PER_BATCH - 1;

    let appliedRevision = current;

    for (let offset = 0; offset < entries.length; offset += chunkSize) {
      const statements = [this.#db.prepare(GUARD_SQL).bind(appliedRevision, Date.now(), chatToken)];

      for (const entry of entries.slice(offset, offset + chunkSize)) {
        const row = byPath.get(entry.path);

        if (row?.hash === entry.hash && (row.is_binary === 1) === entry.isBinary) {
          continue; // same hash: keep any stored content
        }

        statements.push(
          this.#db
            .prepare(UPSERT_MANIFEST_SQL)
            .bind(chatToken, entry.path, entry.hash, entry.size, entry.isBinary ? 1 : 0),
        );
      }

      const isLastChunk = offset + chunkSize >= entries.length;

      if (isLastChunk) {
        statements.push(
          this.#db.prepare(DROP_UNLISTED_SQL).bind(chatToken, JSON.stringify(entries.map((entry) => entry.path))),
        );
      }

      try {
        await this.#db.batch(statements);
      } catch {
        const revision = await this.#revision(chatToken);

        if (revision === undefined) {
          return { status: 'no-session' };
        }

        return { status: 'resync', revision };
      }

      appliedRevision += 1;
    }

    return { status: 'applied', revision: appliedRevision };
  }

  async getManifest(chatToken: string): Promise<SessionSnapshot | undefined> {
    await this.#ensureSchema();

    const current = await this.#revision(chatToken);

    if (current === undefined) {
      return undefined;
    }

    const rows = await this.#db
      .prepare('SELECT path, hash, size, is_binary FROM session_files WHERE chat_token = ? ORDER BY path')
      .bind(chatToken)
      .all<{ path: string; hash: string; size: number; is_binary: number }>();

    const entries: ManifestEntry[] = (rows.results ?? []).map((row) => ({
      path: row.path,
      hash: row.hash,
      size: row.size,
      isBinary: row.is_binary === 1,
    }));

    return { revision: current, entries };
  }

  /**
   * File contents for the session in a single query — the chat-route context
   * builder needs the text files, so a manifest-plus-N-getFile pattern would
   * mean one D1 round trip per file. Binary and oversized rows are filtered in
   * SQL: they are never inlined into the prompt, and pulling megabytes of
   * base64 into the runtime only to drop them wastes memory and egress.
   */
  async getFilesWithContent(chatToken: string, maxBytes: number): Promise<Map<string, FileUpsert>> {
    await this.#ensureSchema();

    const rows = await this.#db
      .prepare(
        'SELECT path, hash, size, is_binary, content FROM session_files WHERE chat_token = ? AND content IS NOT NULL AND is_binary = 0 AND size <= ?',
      )
      .bind(chatToken, maxBytes)
      .all<{ path: string; hash: string; size: number; is_binary: number; content: Uint8Array | null }>();

    const files = new Map<string, FileUpsert>();

    for (const row of rows.results ?? []) {
      if (row.content === null) {
        continue;
      }

      const bytes = Buffer.from(row.content);
      const content = row.is_binary === 1 ? bytes.toString('base64') : bytes.toString('utf8');

      files.set(row.path, { path: row.path, content, isBinary: row.is_binary === 1 });
    }

    return files;
  }

  async putFile(chatToken: string, upsert: FileUpsert): Promise<ApplyOutcome> {
    await this.#ensureSchema();

    const current = await this.#revision(chatToken);

    if (current === undefined) {
      return { status: 'no-session' };
    }

    const bytes = encodeContent(upsert);
    const now = Date.now();

    try {
      await this.#db.batch([
        this.#db.prepare(GUARD_SQL).bind(current, now, chatToken),
        this.#db
          .prepare(UPSERT_FILE_SQL)
          .bind(chatToken, upsert.path, hashBytes(bytes), bytes.byteLength, upsert.isBinary ? 1 : 0, bytes),
      ]);
    } catch {
      const revision = await this.#revision(chatToken);

      if (revision === undefined) {
        return { status: 'no-session' };
      }

      return { status: 'resync', revision };
    }

    return { status: 'applied', revision: current + 1 };
  }

  async getFile(chatToken: string, path: string): Promise<(ManifestEntry & { content: string }) | undefined> {
    await this.#ensureSchema();

    const row = await this.#db
      .prepare('SELECT path, hash, size, is_binary, content FROM session_files WHERE chat_token = ? AND path = ?')
      .bind(chatToken, path)
      .first<{ path: string; hash: string; size: number; is_binary: number; content: Uint8Array | null }>();

    if (!row || row.content === null) {
      return undefined;
    }

    const bytes = Buffer.from(row.content);
    const content = row.is_binary === 1 ? bytes.toString('base64') : bytes.toString('utf8');

    return { path: row.path, hash: row.hash, size: row.size, isBinary: row.is_binary === 1, content };
  }

  async setSummary(chatToken: string, summary: string): Promise<void> {
    await this.#ensureSchema();

    await this.#db
      .prepare('UPDATE sessions SET summary = ?, updated_at = ? WHERE chat_token = ?')
      .bind(summary, Date.now(), chatToken)
      .run();
  }

  async getSummary(chatToken: string): Promise<string | undefined> {
    await this.#ensureSchema();

    const row = await this.#db
      .prepare('SELECT summary FROM sessions WHERE chat_token = ?')
      .bind(chatToken)
      .first<{ summary: string | null }>();

    return row?.summary ?? undefined;
  }

  async deleteSession(chatToken: string): Promise<void> {
    await this.#ensureSchema();

    await this.#db.prepare('DELETE FROM sessions WHERE chat_token = ?').bind(chatToken).run();
  }
}

const schemaReadyByDatabase = new WeakMap<D1Database, Promise<void>>();

function schemaReadyFor(db: D1Database): Promise<void> {
  let ready = schemaReadyByDatabase.get(db);

  ready ??= (async () => {
    for (const statement of SCHEMA_STATEMENTS) {
      await db.exec(statement);
    }
  })().catch((error) => {
    schemaReadyByDatabase.delete(db);

    throw error;
  });

  schemaReadyByDatabase.set(db, ready);

  return ready;
}

export function createSessionStore(database: D1Database): SessionStore {
  return new D1SessionStore(database);
}
