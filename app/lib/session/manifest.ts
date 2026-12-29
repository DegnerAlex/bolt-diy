import type { ManifestEntry } from '~/lib/.server/session/store';
import type { FileMap } from '~/lib/stores/files';

/*
 * Client-side manifest helpers for the session sync (CHANGE_PLAN layer 2):
 * hashes must match the server's (`sha1` of raw content bytes), so the
 * reconciliation can compare entries without transferring contents.
 *
 * The context budget mirrors the server's prompt builder
 * (`resolveChatSession`): only small text files are ever useful inlined, so
 * seeding uploads contents just for those and leaves the rest as manifest-only
 * rows — the server keeps context, not a repository backup.
 */

export const CONTEXT_FILE_LIMIT_BYTES = 200_000;
export const CONTEXT_TOTAL_LIMIT_CHARS = 1_000_000;

const encoder = new TextEncoder();

export async function hashContent(content: string, isBinary: boolean): Promise<string> {
  const bytes = isBinary ? Buffer.from(content, 'base64') : encoder.encode(content);

  return digest(bytes);
}

async function digest(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);

  new Uint8Array(buffer).set(bytes);

  const digestBytes = await crypto.subtle.digest('SHA-1', buffer);

  return [...new Uint8Array(digestBytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Builds the local manifest entries; folder entries are skipped (implicit on the server). */
export async function buildLocalManifest(files: FileMap): Promise<ManifestEntry[]> {
  const fileEntries = Object.entries(files).filter(
    (entry): entry is [string, { type: 'file'; content: string; isBinary: boolean }] =>
      entry[1]?.type === 'file' && entry[1].content.length > 0,
  );

  return Promise.all(
    fileEntries.map(async ([path, entry]) => ({
      path,
      hash: await hashContent(entry.content, entry.isBinary),
      size: entry.isBinary ? Buffer.from(entry.content, 'base64').byteLength : encoder.encode(entry.content).byteLength,
      isBinary: entry.isBinary,
    })),
  );
}

/**
 * Picks the file contents worth uploading to the session: text files small
 * enough to ever be inlined into a prompt, under the shared total budget,
 * smallest first (the same selection rule the server's prompt builder applies
 * to the stored contents). Everything else stays a manifest-only row.
 */
export function selectContextUploads(
  files: FileMap,
): Record<string, { type: 'file'; content: string; isBinary: false }> {
  const candidates = Object.entries(files)
    .filter(
      (entry): entry is [string, { type: 'file'; content: string; isBinary: false }] =>
        entry[1]?.type === 'file' && !entry[1].isBinary && entry[1].content.length > 0,
    )
    .map(([path, entry]) => ({ path, entry, bytes: encoder.encode(entry.content).byteLength }))
    .filter((item) => item.bytes <= CONTEXT_FILE_LIMIT_BYTES)
    .sort((a, b) => a.bytes - b.bytes);

  const selected: Record<string, { type: 'file'; content: string; isBinary: false }> = {};

  let totalChars = 0;

  for (const item of candidates) {
    if (totalChars + item.bytes > CONTEXT_TOTAL_LIMIT_CHARS) {
      continue;
    }

    selected[item.path] = { type: 'file', content: item.entry.content, isBinary: false };
    totalChars += item.bytes;
  }

  return selected;
}

/**
 * Picks the manifest entries whose contents are worth having on the server:
 * text files small enough to ever be inlined into a prompt, under the shared
 * total budget, smallest first — the same selection rule the server's prompt
 * builder applies to the stored contents. Used by the sync queue so recovery
 * and reconciliation respect the budget instead of re-uploading binaries and
 * oversized files the server will never inline.
 */
export function selectContextBudget(entries: ManifestEntry[]): ManifestEntry[] {
  const candidates = entries
    .filter((entry) => !entry.isBinary && entry.size <= CONTEXT_FILE_LIMIT_BYTES)
    .sort((a, b) => a.size - b.size);

  const selected: ManifestEntry[] = [];

  let totalChars = 0;

  for (const entry of candidates) {
    if (totalChars + entry.size > CONTEXT_TOTAL_LIMIT_CHARS) {
      continue;
    }

    selected.push(entry);
    totalChars += entry.size;
  }

  return selected;
}

export interface ManifestDiff {
  /** Local files whose hash differs from the server's — contents must be uploaded. */
  changed: ManifestEntry[];

  /** Paths the server has but the client does not — deletions to propagate. */
  missingLocally: string[];
}

export function diffManifests(serverEntries: ManifestEntry[], localEntries: ManifestEntry[]): ManifestDiff {
  const serverByPath = new Map(serverEntries.map((entry) => [entry.path, entry]));
  const localByPath = new Map(localEntries.map((entry) => [entry.path, entry]));

  const changed = localEntries.filter((local) => {
    const server = serverByPath.get(local.path);

    return !server || server.hash !== local.hash || server.isBinary !== local.isBinary;
  });

  const missingLocally = serverEntries.filter((server) => !localByPath.has(server.path)).map((server) => server.path);

  return { changed, missingLocally };
}
