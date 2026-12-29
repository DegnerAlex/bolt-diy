import { createSessionStore } from './d1Store';

/*
 * Server-side session store (CHANGE_PLAN.md, Layer 2).
 *
 * The store holds a *derived copy* of the project state for one chat: a manifest
 * of every path the client has reported (path, hash, size), contents only for
 * files that were actually synced (lazy baseline), the cached chat summary and a
 * monotonic per-session revision. The client stays the authority of the working
 * state; this copy exists so the server can build the model context without the
 * client re-sending everything, and so a wiped browser can reconcile by hashes.
 *
 * All mutations are revision-guarded: a batch whose `baseRevision` does not
 * match the store's current revision is refused with a `resync` outcome and the
 * client reconciles against `getManifest`. Re-applying the same hashes is
 * idempotent, so a lost ACK converges without a full re-upload.
 *
 * The backing engine is SQLite through the Cloudflare D1 binding
 * (`env.SESSION_DB`): the SSR runs inside workerd, where native modules and
 * `node:sqlite` are unavailable, while D1 is the platform's own SQLite — local
 * in dev (miniflare), D1 in production. The `SessionStore` interface stays the
 * seam where another engine can be plugged in.
 */

export interface ManifestEntry {
  path: string;
  hash: string;
  size: number;
  isBinary: boolean;
}

/** One upserted file. Text content is UTF-8; binary content is base64. */
export interface FileUpsert {
  path: string;
  content: string;
  isBinary: boolean;
}

export interface FileDelta {
  upserted: FileUpsert[];
  deleted: string[];
}

export type ApplyOutcome =
  { status: 'applied'; revision: number } | { status: 'resync'; revision: number } | { status: 'no-session' };

export interface SessionSnapshot {
  revision: number;
  entries: ManifestEntry[];
}

export interface SessionStore {
  /** Creates the session if missing. Idempotent: an existing revision is kept. */
  initSession(chatToken: string): Promise<number>;

  /** Current revision, or `undefined` when the session does not exist. */
  getRevision(chatToken: string): Promise<number | undefined>;

  /** Applies a revision-guarded delta. Refuses with `resync` on revision mismatch. */
  applyDelta(chatToken: string, baseRevision: number, delta: FileDelta): Promise<ApplyOutcome>;

  /**
   * Replaces the session's manifest state with `entries`: rows matching an
   * existing hash keep their stored content, new hashes become manifest-only
   * rows, and paths no longer listed are removed. One revision bump total.
   */
  putManifest(chatToken: string, entries: ManifestEntry[]): Promise<ApplyOutcome>;
  getManifest(chatToken: string): Promise<SessionSnapshot | undefined>;

  /** Text file contents under `maxBytes` in a single query (chat-route context building). */
  getFilesWithContent(chatToken: string, maxBytes: number): Promise<Map<string, FileUpsert>>;

  /** Stores one file with a revision bump (the point-sync path for large files). */
  putFile(chatToken: string, upsert: FileUpsert): Promise<ApplyOutcome>;

  /** Returns the stored content, or `undefined` when the file is manifest-only or missing. */
  getFile(chatToken: string, path: string): Promise<(ManifestEntry & { content: string }) | undefined>;
  setSummary(chatToken: string, summary: string): Promise<void>;
  getSummary(chatToken: string): Promise<string | undefined>;
  deleteSession(chatToken: string): Promise<void>;
}

export function getSessionStore(env?: Partial<Record<string, unknown>>): SessionStore {
  const database = env?.SESSION_DB;

  if (!database) {
    throw new Error('The SESSION_DB D1 binding is not configured');
  }

  return createSessionStore(database as D1Database);
}

/** `SESSION_STORE` gates every session route; off keeps the legacy chat path entirely. */
export function isSessionStoreEnabled(env?: Partial<Record<string, unknown>>): boolean {
  return String(env?.SESSION_STORE ?? process.env.SESSION_STORE ?? '') === 'on';
}
