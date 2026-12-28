import type { FileDelta, FileUpsert, ManifestEntry } from '~/lib/.server/session/store';

/*
 * Client-side session sync state machine (CHANGE_PLAN layer 2).
 *
 * Pure by construction: the HTTP transport and the content/manifest sources
 * are injected, so the coalescing, revision guarding and resync reconciliation
 * are unit-testable without a WebContainer or a network.
 *
 * Guarantees:
 * - pending mutations coalesce by path — only the latest content is sent;
 * - every batch is revision-guarded; a 'resync' answer reconciles by manifest
 *   hashes and re-sends only the divergence, so a lost ACK converges;
 * - `flush` never throws: failures re-queue and return false (the chat barrier
 *   must not break the legacy path).
 */

export interface SyncTransport {
  /** Creates the session; `'disabled'` when the server runs with SESSION_STORE off. */
  init(chatToken: string): Promise<number | 'disabled'>;
  getManifest(chatToken: string): Promise<{ revision: number; entries: ManifestEntry[] }>;

  /** Returns the new revision, or `'resync'` on a revision mismatch. */
  sync(chatToken: string, baseRevision: number, delta: FileDelta): Promise<number | 'resync'>;
}

export interface SyncDeps {
  transport: SyncTransport;

  /** Local manifest entries (paths + hashes) of the project's current state. */
  buildLocalManifest(): Promise<ManifestEntry[]>;

  /** Latest content for a path, or `undefined` when it is gone from the project. */
  resolveContent(path: string, isBinary: boolean): string | undefined;
}

/** Server batch limits (`api.sessions.$token.sync.ts`). */
const MAX_BATCH_UPSERTS = 200;
const MAX_BATCH_DELETES = 200;

export interface FlushOptions {
  /** Give up (keeping items pending) after this many milliseconds. */
  maxMs?: number;

  /** Fail a batch after this many attempts; it stays pending. */
  maxAttempts?: number;
}

export interface SessionSyncState {
  chatToken: string;
  revision: number;
}

export class SessionSync {
  readonly #deps: SyncDeps;

  #session: SessionSyncState | undefined;
  #unavailable = false;
  #pendingUpserts = new Map<string, FileUpsert>();
  #pendingDeletes = new Set<string>();

  constructor(deps: SyncDeps) {
    this.#deps = deps;
  }

  get state(): SessionSyncState | undefined {
    return this.#session;
  }

  /** True when the server is known to run with SESSION_STORE off. */
  get unavailable(): boolean {
    return this.#unavailable;
  }

  /**
   * Creates the session and arms the queue. Safe to call on every chat switch:
   * an existing session keeps its revision.
   */
  async enableSession(chatToken: string): Promise<SessionSyncState | undefined> {
    const result = await this.#deps.transport.init(chatToken);

    if (result === 'disabled') {
      this.#unavailable = true;
      this.#session = undefined;

      return undefined;
    }

    this.#unavailable = false;
    this.#session = { chatToken, revision: result };

    return this.#session;
  }

  /** Detaches from the current session (chat switch). */
  disable(): void {
    this.#session = undefined;
    this.#pendingUpserts.clear();
    this.#pendingDeletes.clear();
  }

  queueUpsert(upsert: FileUpsert): void {
    if (!this.#session) {
      return;
    }

    this.#pendingUpserts.set(upsert.path, upsert);
    this.#pendingDeletes.delete(upsert.path);
  }

  queueDelete(path: string): void {
    if (!this.#session) {
      return;
    }

    this.#pendingUpserts.delete(path);
    this.#pendingDeletes.add(path);
  }

  get pendingCount(): number {
    return this.#pendingUpserts.size + this.#pendingDeletes.size;
  }

  /**
   * Drains pending mutations. Returns true when everything reached the server
   * within the budget; failed or unsent items stay pending for the next flush.
   */
  async flush(options: FlushOptions = {}): Promise<boolean> {
    if (!this.#session) {
      return false;
    }

    const startedAt = Date.now();
    const maxAttempts = options.maxAttempts ?? 2;

    while (this.#session) {
      if (options.maxMs !== undefined && Date.now() - startedAt > options.maxMs) {
        return false;
      }

      const batch = this.#takeBatch();

      if (!batch) {
        return true;
      }

      const synced = await this.#sendBatch(batch, maxAttempts);

      if (!synced) {
        return false;
      }
    }

    return false;
  }

  #takeBatch(): FileDelta | undefined {
    const upserted: FileUpsert[] = [];

    for (const [path, upsert] of this.#pendingUpserts) {
      if (upserted.length >= MAX_BATCH_UPSERTS) {
        break;
      }

      upserted.push(upsert);
      this.#pendingUpserts.delete(path);
    }

    const deleted: string[] = [];

    for (const path of this.#pendingDeletes) {
      if (deleted.length >= MAX_BATCH_DELETES) {
        break;
      }

      deleted.push(path);
      this.#pendingDeletes.delete(path);
    }

    if (upserted.length === 0 && deleted.length === 0) {
      return undefined;
    }

    return { upserted, deleted };
  }

  async #sendBatch(batch: FileDelta, maxAttempts: number): Promise<boolean> {
    const session = this.#session;

    if (!session) {
      return false;
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.#deps.transport.sync(session.chatToken, session.revision, batch);

        if (result === 'resync') {
          // Re-queue so the reconciliation re-sends the same mutations last.
          this.#requeue(batch);
          await this.#reconcile();

          return true; // the loop in `flush` continues with the reconciled state
        }

        this.#session = { ...session, revision: result };

        return true;
      } catch {
        if (attempt >= maxAttempts) {
          this.#requeue(batch);

          return false;
        }

        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }

    return false;
  }

  #requeue(batch: FileDelta): void {
    for (const upsert of batch.upserted) {
      this.#pendingUpserts.set(upsert.path, upsert);
    }

    for (const path of batch.deleted) {
      this.#pendingDeletes.add(path);
    }
  }

  /**
   * The server's revision is ahead of what the client last confirmed (a lost
   * ACK, another tab, or a wiped client state). Reconcile by manifest hashes:
   * re-queue every local file that differs on the server, and propagate the
   * deletions of paths the server still has.
   */
  async #reconcile(): Promise<void> {
    const session = this.#session;

    if (!session) {
      return;
    }

    const manifest = await this.#deps.transport.getManifest(session.chatToken);
    this.#session = { ...session, revision: manifest.revision };

    const local = await this.#deps.buildLocalManifest();

    for (const entry of local) {
      const content = this.#deps.resolveContent(entry.path, entry.isBinary);

      if (content === undefined) {
        continue;
      }

      this.#pendingUpserts.set(entry.path, { path: entry.path, content, isBinary: entry.isBinary });
      this.#pendingDeletes.delete(entry.path);
    }

    for (const entry of manifest.entries) {
      const content = this.#deps.resolveContent(entry.path, entry.isBinary);

      if (content === undefined) {
        this.#pendingDeletes.add(entry.path);
        this.#pendingUpserts.delete(entry.path);
      }
    }
  }
}
