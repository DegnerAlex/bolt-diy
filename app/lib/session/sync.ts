import { buildLocalManifest, diffManifests } from './manifest';
import { SessionSync } from './syncQueue';
import { generateChatToken } from '~/lib/.server/session/paths';
import type { FileDelta, FileUpsert, ManifestEntry } from '~/lib/.server/session/store';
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

  async sync(chatToken, baseRevision, delta) {
    const response = await fetch(`/api/sessions/${chatToken}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRevision, ...delta }),
    });

    if (response.status === 409) {
      return 'resync';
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
  sync: (chatToken: string, baseRevision: number, delta: FileDelta) => Promise<number | 'resync'>;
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

/** Reconciles the server against the project state when the client is ahead. */
export async function reconcileSessionSync(): Promise<boolean> {
  if (!sync.state) {
    return false;
  }

  const server = await fetchTransport.getManifest(sync.state.chatToken);
  const local = await buildLocalManifest(workbenchStore.files.get());
  const diff = diffManifests(server.entries, local);

  for (const entry of diff.changed) {
    const content = workbenchStore.files.get()[entry.path];

    if (content?.type === 'file') {
      sync.queueUpsert({ path: entry.path, content: content.content, isBinary: content.isBinary });
    } else {
      sync.queueDelete(entry.path);
    }
  }

  for (const path of diff.missingLocally) {
    sync.queueDelete(path);
  }

  return flushSessionSync();
}

export { markDirty as __markSessionFileDirty };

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
