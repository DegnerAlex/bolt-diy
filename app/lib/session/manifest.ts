import type { ManifestEntry } from '~/lib/.server/session/store';
import type { FileMap } from '~/lib/stores/files';

/*
 * Client-side manifest helpers for the session sync (CHANGE_PLAN layer 2):
 * hashes must match the server's (`sha1` of raw content bytes), so the
 * reconciliation can compare entries without transferring contents.
 */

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
