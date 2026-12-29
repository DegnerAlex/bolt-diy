import { selectContextBudget } from './manifest';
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

  /** Returns the new revision, `'resync'` on a revision mismatch, or `'no-session'` when the store lost the session. */
  sync(chatToken: string, baseRevision: number, delta: FileDelta): Promise<number | 'resync' | 'no-session'>;
}

export interface SyncDeps {
  transport: SyncTransport;

  /** Local manifest entries (paths + hashes) of the project's current state. */
  buildLocalManifest(): Promise<ManifestEntry[]>;

  /** Latest content for a path, or `undefined` when it is gone from the project. */
  resolveContent(path: string, isBinary: boolean): string | undefined;

  /**
   * Point upload for files too large for a sync batch (>2 MB): raw bytes via
   * `PUT /files/:path`. Returning false keeps the file pending.
   */
  pointUpload?(upsert: FileUpsert): Promise<boolean>;
}

/** Server batch limits (`api.sessions.$token.sync.ts`). */
/**
 * Sync batches are JSON bodies that the server parses and binds into a D1
 * batch inside a workerd isolate with a tight memory ceiling — deployment
 * instances are small, and an oversized batch was observed to kill the
 * upstream connection mid-request (DO: upstream_reset_before_response_started)
 * and loop forever, because the failed batch stays pending. Bound batch
 * bodies well under any plausible memory ceiling; a burst streams as several
 * cheap requests instead.
 */
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_UPSERTS = 50;
const MAX_BATCH_DELETES = 100;

/** Files above the sync route's per-file cap go through the point upload. */
const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

function upsertByteSize(upsert: FileUpsert): number {
  return upsert.isBinary ? Math.ceil((upsert.content.length * 3) / 4) : utf8Encoder.encode(upsert.content).byteLength;
}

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
   * an existing session keeps its revision — and its pending mutations. A
   * *different* chat token resets them: queued mutations belong to one chat's
   * project and must never leak into another chat's session.
   */
  async enableSession(chatToken: string): Promise<SessionSyncState | undefined> {
    const result = await this.#deps.transport.init(chatToken);

    if (result === 'disabled') {
      this.#unavailable = true;
      this.#session = undefined;

      return undefined;
    }

    this.#unavailable = false;

    if (this.#session?.chatToken !== chatToken) {
      this.#pendingUpserts.clear();
      this.#pendingDeletes.clear();
    }

    this.#session = { chatToken, revision: result };

    return this.#session;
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
  } /**
   * Drains pending mutations. Returns true when everything reached the server
   * within the budget; failed or unsent items stay pending for the next flush.
   * Aborts as soon as the armed session switches to another chat — queued
   * mutations belong to the chat they were created in.
   */
  async flush(options: FlushOptions = {}): Promise<boolean> {
    const session = this.#session;

    if (!session) {
      return false;
    }

    const startedAt = Date.now();
    const maxAttempts = options.maxAttempts ?? 2;
    const stillCurrent = () => this.#session?.chatToken === session.chatToken;

    while (stillCurrent()) {
      if (options.maxMs !== undefined && Date.now() - startedAt > options.maxMs) {
        return false;
      }

      const batch = this.#takeBatch();

      if (!batch) {
        /*
         * Nothing left that fits a batch: the remainder (if any) is oversized
         * files that must go through the point upload.
         */
        return this.#pointUploadPending(session.chatToken, startedAt, options);
      }

      const synced = await this.#sendBatch(batch, maxAttempts);

      if (!synced || !stillCurrent()) {
        return false;
      }
    }

    return false;
  }

  async #pointUploadPending(chatToken: string, startedAt: number, options: FlushOptions): Promise<boolean> {
    const maxAttempts = options.maxAttempts ?? 2;

    for (;;) {
      if (!this.#session || this.#session.chatToken !== chatToken) {
        return false; // the chat switched mid-flush
      }

      if (this.#pendingUpserts.size === 0) {
        return this.#pendingDeletes.size === 0;
      }

      if (options.maxMs !== undefined && Date.now() - startedAt > options.maxMs) {
        return false;
      }

      const oversize = [...this.#pendingUpserts.values()].find(
        (upsert) => upsertByteSize(upsert) > MAX_SYNC_FILE_BYTES,
      );

      if (!oversize) {
        return this.#pendingDeletes.size === 0;
      }

      if (!this.#deps.pointUpload) {
        return false; // cannot deliver a >2 MB file without the point upload
      }

      let uploaded = false;

      for (let attempt = 1; attempt <= maxAttempts && !uploaded; attempt++) {
        try {
          uploaded = await this.#deps.pointUpload(oversize);
        } catch {
          uploaded = false;
        }

        if (!uploaded && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
      }

      if (!uploaded) {
        return false;
      }

      if (this.#session?.chatToken !== chatToken) {
        return false;
      }

      this.#pendingUpserts.delete(oversize.path);
    }
  }

  #takeBatch(): FileDelta | undefined {
    const upserted: FileUpsert[] = [];

    let batchBytes = 0;

    for (const [path, upsert] of this.#pendingUpserts) {
      if (upserted.length >= MAX_BATCH_UPSERTS) {
        break;
      }

      /*
       * Files above the sync route's per-file cap would be rejected with every
       * attempt; leave them pending for the point upload in `flush` instead of
       * poisoning the batch with an item that can never be accepted.
       */
      const size = upsertByteSize(upsert);

      if (size > MAX_SYNC_FILE_BYTES) {
        continue;
      }

      if (upserted.length > 0 && batchBytes + size > MAX_BATCH_BYTES) {
        break;
      }

      upserted.push(upsert);
      batchBytes += size;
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

        if (result === 'no-session') {
          /*
           * The server lost the session (container restart or redeploy wipes
           * its local SQLite). The client is the authority: re-create the
           * session and reconcile — the store repopulates from local state.
           */
          this.#requeue(batch);
          await this.#recreateSession(session.chatToken);

          return true; // the loop in `flush` continues with the fresh session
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

    if (this.#session?.chatToken !== session.chatToken) {
      return; // the chat switched while the manifest was in flight
    }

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

  /**
   * Server state loss (restart, redeploy, new instance): create a fresh
   * session and re-queue the local state, so the store repopulates without
   * any user action. The queue respects the shared context budget — the
   * server keeps context, not a repository backup, and the client's full
   * copy lives in its IndexedDB snapshot. Bounded by the flush budget — a
   * permanently broken server just makes `flush` return false.
   */
  async #recreateSession(chatToken: string): Promise<void> {
    const revision = await this.#deps.transport.init(chatToken);

    if (revision === 'disabled') {
      throw new Error('Session store became unavailable');
    }

    this.#session = { chatToken, revision };

    // The fresh store is empty: re-queue the context-relevant local files.
    const local = await this.#deps.buildLocalManifest();
    const budget = selectContextBudget(local);

    for (const entry of budget) {
      const content = this.#deps.resolveContent(entry.path, entry.isBinary);

      if (content === undefined) {
        continue;
      }

      this.#pendingUpserts.set(entry.path, { path: entry.path, content, isBinary: entry.isBinary });
      this.#pendingDeletes.delete(entry.path);
    }
  }
}
