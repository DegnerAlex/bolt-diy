import { buildLocalManifest } from './manifest';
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

let idleTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<boolean> | undefined;

function markDirty(path: string, kind: 'upsert' | 'delete') {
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

function drainDirty(): FileDelta {
  const files = workbenchStore.files.get();
  const upserted: FileUpsert[] = [];
  const deleted: string[] = [];

  for (const [path, kind] of dirtyPaths) {
    const entry = files[path];

    if (kind === 'delete' || entry?.type !== 'file' || entry.content.length === 0) {
      deleted.push(path);
      continue;
    }

    upserted.push({ path, content: entry.content, isBinary: entry.isBinary });
  }

  dirtyPaths.clear();

  return { upserted, deleted };
}

/** Arms the sync for the given chat. Call on every chat switch / first load. */
export async function initChatSessionSync(chatId: string): Promise<void> {
  dirtyPaths.clear();

  try {
    await sync.enableSession(tokenForChat(chatId));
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

    let revision: number;

    try {
      revision = await fetchTransport.putManifest(session.chatToken, entries);
    } catch {
      /*
       * The session may have vanished (container restart wipes the local
       * SQLite): recreate and retry the manifest once.
       */
      const state = await sync.enableSession(session.chatToken);

      if (!state) {
        return false;
      }

      revision = await fetchTransport.putManifest(session.chatToken, entries);
    }

    const MAX_BATCH_FILES = 200;
    const MAX_BATCH_BYTES = 8 * 1024 * 1024;

    let batch: FileUpsert[] = [];
    let batchBytes = 0;

    const flushBatch = async (): Promise<boolean> => {
      if (batch.length === 0) {
        return true;
      }

      let response = await fetch(`/api/sessions/${session.chatToken}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevision: revision, upserted: batch, deleted: [] }),
      });

      if (response.status === 404) {
        // Session lost between manifest and batch: recreate and retry once.
        const state = await sync.enableSession(session.chatToken);

        if (!state) {
          return false;
        }

        revision = state.revision;
        response = await fetch(`/api/sessions/${session.chatToken}/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseRevision: revision, upserted: batch, deleted: [] }),
        });
      }

      if (!response.ok) {
        return false;
      }

      revision = ((await response.json()) as { revision: number }).revision;
      batch = [];
      batchBytes = 0;

      return true;
    };

    for (const entry of entries) {
      const file = files[entry.path];

      if (file?.type !== 'file') {
        continue;
      }

      batch.push({ path: entry.path, content: file.content, isBinary: file.isBinary });
      batchBytes += entry.size;

      if (batch.length >= MAX_BATCH_FILES || batchBytes >= MAX_BATCH_BYTES) {
        if (!(await flushBatch())) {
          return false;
        }
      }
    }

    if (!(await flushBatch())) {
      return false;
    }

    // Refresh the armed state so the next flush starts from the seeded revision.
    await sync.enableSession(session.chatToken);

    return true;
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

/** The chat barrier: flush everything before a message is sent. Never throws. */
export async function flushSessionSync(): Promise<boolean> {
  if (!sync.state) {
    return false;
  }

  if (dirtyPaths.size > 0) {
    const delta = drainDirty();

    for (const upsert of delta.upserted) {
      sync.queueUpsert(upsert);
    }

    for (const path of delta.deleted) {
      sync.queueDelete(path);
    }
  }

  if (flushing) {
    return flushing;
  }

  flushing = sync
    .flush({ maxMs: CHAT_BARRIER_MS })
    .catch(() => false)
    .finally(() => {
      flushing = undefined;
    });

  return flushing;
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
