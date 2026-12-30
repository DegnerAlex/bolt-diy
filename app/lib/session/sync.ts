import { buildLocalManifest, hashContent, selectContextUploads } from './manifest';
import { SessionSync } from './syncQueue';
import type { FileDelta, FileUpsert, ManifestEntry } from '~/lib/.server/session/store';
import { generateChatToken, isValidChatToken } from '~/lib/session/tokens';
import type { FileMap } from '~/lib/stores/files';
import { workbenchStore } from '~/lib/stores/workbench';

/*
 * Browser bridge between the WebContainer file watcher and the server session
 * (CHANGE_PLAN layer 2, phase 2). Client-only: imported from Chat.client.
 *
 * The watcher is the single choke point for every file mutation, so the bridge
 * only marks paths dirty and resolves the freshest content from the workbench
 * store at flush time. Everything is best-effort: when the server runs with
 * SESSION_STORE off, or sync fails, the legacy chat path continues untouched.
 */

const TOKENS_STORAGE_KEY = 'bolt_session_tokens';
const IDLE_FLUSH_DELAY_MS = 3000;
const CHAT_BARRIER_MS = 8000;

function readTokenMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TOKENS_STORAGE_KEY) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

function tokenForChat(chatId: string): string {
  /*
   * New chats carry a random base58 id (CHANGE_PLAN phase 4) that is itself a
   * valid session token — use it directly. Legacy numeric ids get a stable
   * random token from localStorage.
   */
  if (isValidChatToken(chatId)) {
    return chatId;
  }

  const tokens = readTokenMap();

  tokens[chatId] ??= generateChatToken();

  try {
    localStorage.setItem(TOKENS_STORAGE_KEY, JSON.stringify(tokens));
  } catch {
    // best effort: an in-memory token still works for the session lifetime
  }

  return tokens[chatId];
}

async function parseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

const fetchTransport: SyncTransportLike = {
  async init(chatToken) {
    const response = await fetch('/api/sessions/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatToken }),
    });

    if (response.status === 503) {
      return 'disabled';
    }

    if (!response.ok) {
      throw new Error(`Session init failed: ${response.status}`);
    }

    const body = (await parseBody(response)) as { revision?: number };

    if (typeof body?.revision !== 'number') {
      throw new Error('Session init returned no revision');
    }

    return body.revision;
  },

  async getManifest(chatToken) {
    const response = await fetch(`/api/sessions/${chatToken}/manifest`);

    if (!response.ok) {
      throw new Error(`Session manifest failed: ${response.status}`);
    }

    return (await response.json()) as { revision: number; entries: ManifestEntry[] };
  },

  async putManifest(chatToken, entries) {
    const response = await fetch(`/api/sessions/${chatToken}/manifest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries }),
    });

    if (!response.ok) {
      throw new Error(`Session manifest failed: ${response.status}`);
    }

    const body = (await parseBody(response)) as { revision?: number };

    if (typeof body?.revision !== 'number') {
      throw new Error('Session manifest returned no revision');
    }

    return body.revision;
  },

  async sync(chatToken, baseRevision, delta) {
    const response = await fetch(`/api/sessions/${chatToken}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRevision, ...delta }),
    });

    if (response.status === 409) {
      return 'resync';
    }

    /*
     * The session vanished server-side (a container restart or redeploy wipes
     * the local SQLite). Distinguish it from other failures so the queue can
     * re-create the session and reconcile.
     */
    if (response.status === 404) {
      const body = (await parseBody(response)) as { message?: string };

      if (body?.message === 'Session not found') {
        return 'no-session';
      }
    }

    if (!response.ok) {
      throw new Error(`Session sync failed: ${response.status}`);
    }

    const body = (await parseBody(response)) as { revision?: number };

    if (typeof body?.revision !== 'number') {
      throw new Error('Session sync returned no revision');
    }

    return body.revision;
  },
};

type SyncTransportLike = {
  init: (chatToken: string) => Promise<number | 'disabled'>;
  getManifest: (chatToken: string) => Promise<{ revision: number; entries: ManifestEntry[] }>;
  putManifest: (chatToken: string, entries: ManifestEntry[]) => Promise<number>;
  sync: (chatToken: string, baseRevision: number, delta: FileDelta) => Promise<number | 'resync' | 'no-session'>;
};

const sync = new SessionSync({
  transport: fetchTransport,
  async buildLocalManifest() {
    return buildLocalManifest(workbenchStore.files.get());
  },
  resolveContent(path, isBinary) {
    const entry = workbenchStore.files.get()[path];

    return entry?.type === 'file' && entry.isBinary === isBinary ? entry.content : undefined;
  },

  /*
   * Files above the sync batch's per-file cap go as raw bytes through the
   * point PUT route — no base64 inflation, no 16 MB JSON batch.
   */
  async pointUpload(upsert) {
    const token = sync.state?.chatToken;

    if (!token) {
      return false;
    }

    const response = await fetch(`/api/sessions/${token}/files${upsert.path}`, {
      method: 'PUT',
      headers: {
        'Content-Type': upsert.isBinary ? 'application/octet-stream' : 'text/plain; charset=utf-8',
        'x-bolt-binary': upsert.isBinary ? '1' : '0',
      },
      body: upsert.isBinary ? Buffer.from(upsert.content, 'base64') : upsert.content,
    });

    return response.ok;
  },
});

/*
 * Dirty paths seen since the last flush. The kind is decided at flush time —
 * the freshest content decides upsert vs delete, so a rapid create/modify/
 * delete burst costs nothing until the batch actually goes out.
 */
const dirtyPaths = new Map<string, 'upsert' | 'delete'>();

/*
 * Hashes the server has already seen for this chat (the seed manifest plus
 * every successfully synced upsert). Mounting or cloning a project fires a
 * watch event per file; without this gate the first barrier after a clone
 * re-uploads the whole repository even though the server holds identical
 * contents.
 */
let serverKnownHashes: Map<string, string> | undefined;

let idleTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<boolean> | undefined;

/** Hashes queued for upload but not yet confirmed by a successful flush. */
const pendingHashes = new Map<string, string>();

let syncStatusListener: ((active: boolean) => void) | undefined;

/** Subscribes a UI indicator for the blocking sync barrier (chat send). */
export function setSessionSyncStatusListener(listener: ((active: boolean) => void) | undefined): void {
  syncStatusListener = listener;
}

function markDirty(path: string, kind: 'upsert' | 'delete') {
  if (!sync.state) {
    /*
     * No armed session (store disabled or between chats): holding the path
     * would grow the map without bound across a long-lived tab.
     */
    dirtyPaths.delete(path);

    return;
  }

  dirtyPaths.set(path, kind);
  scheduleIdleFlush();
}

function scheduleIdleFlush() {
  if (!sync.state || idleTimer) {
    return;
  }

  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    void flushSessionSync();
  }, IDLE_FLUSH_DELAY_MS);
}

async function drainDirty(): Promise<{ delta: FileDelta; confirmedHashes: Map<string, string> }> {
  const files = workbenchStore.files.get();
  const upserted: FileUpsert[] = [];
  const deleted: string[] = [];
  const confirmedHashes = new Map<string, string>();

  const paths = [...dirtyPaths.keys()];
  dirtyPaths.clear();

  await Promise.all(
    paths.map(async (path) => {
      const kind = dirtyKindFor(path, files);

      if (kind === 'delete') {
        deleted.push(path);

        return;
      }

      // kind 'upsert' guarantees a non-empty file entry.
      const entry = files[path] as { type: 'file'; content: string; isBinary: boolean };
      const hash = await hashContent(entry.content, entry.isBinary);

      if (serverKnownHashes?.get(path) === hash) {
        return; // identical contents are already on the server
      }

      confirmedHashes.set(path, hash);
      upserted.push({ path, content: entry.content, isBinary: entry.isBinary });
    }),
  );

  return { delta: { upserted, deleted }, confirmedHashes };
}

function dirtyKindFor(path: string, files: FileMap): 'upsert' | 'delete' {
  const entry = files[path];

  if (entry?.type !== 'file' || entry.content.length === 0) {
    return 'delete';
  }

  return 'upsert';
}

/** Arms the sync for the given chat. Call on every chat switch / first load. */
export async function initChatSessionSync(chatId: string): Promise<void> {
  const token = tokenForChat(chatId);
  const sameChat = sync.state?.chatToken === token;

  /*
   * Re-entering the same chat (route hand-off, re-navigation) must keep the
   * known hashes and the queue: the server state has not changed. A different
   * chat resets them — queued mutations and hashes belong to one chat.
   */
  if (!sameChat) {
    dirtyPaths.clear();
    serverKnownHashes = undefined;
    pendingHashes.clear();
  }

  try {
    await sync.enableSession(token);
  } catch {
    // unreachable session does not break the legacy path
  }
}

export function getChatSessionToken(): string | undefined {
  return sync.state?.chatToken;
}

/**
 * Seeds a freshly imported project into the chat session: manifest first, then
 * content batches bounded by size. This is the fallback baseline path (the
 * server-side clone is the primary one); it keeps the project out of the chat
 * request body entirely.
 */
export async function seedChatSession(files: FileMap): Promise<boolean> {
  const session = sync.state;

  if (!session) {
    return false;
  }

  try {
    const entries = await buildLocalManifest(files);

    if (entries.length === 0) {
      return true;
    }

    /*
     * The manifest declares the whole project; contents flow through the
     * regular sync queue, but only for the files the prompt builder can ever
     * use (small text files under the shared budget). Everything else stays a
     * manifest-only row — uploading megabytes of binaries and oversized files
     * would block the chat for nothing, since the context builder filters
     * them out anyway. Byte-bounded batches, point upload and lost-session
     * recovery are all inherited from the queue.
     */
    await fetchTransport.putManifest(session.chatToken, entries);

    /*
     * The server now knows every path+hash of this project: the watcher will
     * fire an event per file once the container mounts/clones it, and the
     * hash gate lets the barrier skip files whose contents are already there.
     */
    serverKnownHashes = new Map(entries.map((entry) => [entry.path, entry.hash]));
    pendingHashes.clear();

    /*
     * The manifest batches bumped the server revision; refresh before queueing
     * the contents so the first content batch does not pay a resync round.
     */
    await sync.enableSession(session.chatToken);

    const uploads = selectContextUploads(files);

    for (const [path, entry] of Object.entries(uploads)) {
      if (entry.type !== 'file' || entry.content.length === 0) {
        continue;
      }

      sync.queueUpsert({ path, content: entry.content, isBinary: false });
    }

    const synced = await sync.flush({ maxAttempts: 2 });

    return synced;
  } catch {
    return false;
  }
}

/** Best-effort flush of pending idle batches (page hide). */
export function scheduleSessionSyncOnPageHide(): () => void {
  const handler = () => {
    if (sync.state && sync.pendingCount > 0) {
      void sync.flush({ maxMs: 1500 });
    }
  };

  window.addEventListener('pagehide', handler, { once: true });

  return () => window.removeEventListener('pagehide', handler);
}

/**
 * The chat barrier: flush everything before a message is sent. Never throws.
 * `announce` drives a UI indicator (chat progress) while the barrier blocks
 * the message — background/idle flushes stay silent.
 */
export async function flushSessionSync(options: { announce?: boolean } = {}): Promise<boolean> {
  if (!sync.state) {
    return false;
  }

  const announce = options.announce === true ? syncStatusListener : undefined;

  if (!announce) {
    return runFlush();
  }

  announce(true);

  try {
    return await runFlush();
  } finally {
    announce(false);
  }
}

async function runFlush(): Promise<boolean> {
  if (!sync.state) {
    return false;
  }

  const startedAt = Date.now();
  const OVERALL_BUDGET_MS = CHAT_BARRIER_MS * 2;

  for (;;) {
    let deletedPaths: string[] = [];

    if (dirtyPaths.size > 0) {
      const { delta, confirmedHashes } = await drainDirty();
      deletedPaths = delta.deleted;

      for (const upsert of delta.upserted) {
        pendingHashes.set(upsert.path, confirmedHashes.get(upsert.path)!);
        sync.queueUpsert(upsert);
      }

      for (const path of delta.deleted) {
        pendingHashes.delete(path);
        sync.queueDelete(path);
      }
    }

    if (sync.pendingCount === 0) {
      return true;
    }

    if (flushing) {
      const drained = await flushing;

      if (!drained || !sync.state) {
        return false;
      }

      continue;
    }

    if (Date.now() - startedAt > OVERALL_BUDGET_MS) {
      return false;
    }

    const inFlight = sync.flush({ maxMs: CHAT_BARRIER_MS }).catch(() => false);

    flushing = inFlight.finally(() => {
      flushing = undefined;
    });

    if (!(await inFlight)) {
      return false;
    }

    // Everything queued reached the server: remember what it now holds.
    confirmPendingHashes();

    /*
     * Deletions were applied server-side too: forget the known hashes of the
     * removed paths, so a later re-creation with identical contents uploads
     * again instead of being skipped by the hash gate.
     */
    for (const path of deletedPaths) {
      serverKnownHashes?.delete(path);
    }
  }
}

/**
 * Moves the hashes of successfully synced upserts into the known set, so the
 * next barrier skips files whose contents are already on the server.
 */
function confirmPendingHashes(): void {
  if (!serverKnownHashes) {
    serverKnownHashes = new Map();
  }

  for (const [path, hash] of pendingHashes) {
    serverKnownHashes.set(path, hash);
  }

  pendingHashes.clear();
}

// The watcher subscription is set up once by `startChatSessionSync`.
let unsubscribeWatcher: (() => void) | undefined;

/** Wires the file watcher into the sync queue. Idempotent. */
export function startChatSessionSync(): void {
  if (unsubscribeWatcher) {
    return;
  }

  unsubscribeWatcher = workbenchStore.filesStore.onWatchEvent((events) => {
    if (!sync.state) {
      return;
    }

    for (const event of events) {
      const path = event.path.replace(/\/+$/g, '');

      switch (event.type) {
        case 'add_file':
        case 'change': {
          markDirty(path, 'upsert');
          break;
        }
        case 'remove_file':
        case 'remove_dir': {
          markDirty(path, 'delete');
          break;
        }
        default: {
          // add_dir / update_directory: folders are implicit on the server
          break;
        }
      }
    }
  });

  scheduleSessionSyncOnPageHide();
}
