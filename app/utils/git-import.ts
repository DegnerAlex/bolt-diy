import ignore from 'ignore';
import type { FileMap } from '~/lib/stores/files';

/*
 * Shared filtering for the git import pipeline (GitCloneButton / GitUrlImport).
 *
 * The cloned repository is turned into a chat message with `<boltAction
 * type="file">` entries. Text files are embedded as-is; binary assets are
 * embedded as base64 (`binary="base64"` attribute, decoded by the action
 * runner) instead of being dropped — previously every non-text file (all
 * .png/.jpg/...) was silently skipped, so imported projects lost their images.
 */

/** Paths that are ignored entirely when importing a cloned repository. */
export const IGNORE_PATTERNS = [
  'node_modules/**',
  '.git/**',
  '.github/**',
  '.vscode/**',
  'dist/**',
  'build/**',
  '.next/**',
  'coverage/**',
  '.cache/**',
  '.idea/**',
  '**/*.log',
  '**/.DS_Store',
  '**/npm-debug.log*',
  '**/yarn-debug.log*',
  '**/yarn-error.log*',

  // Include this so npm install runs much faster '**/*lock.json',
  '**/*lock.yaml',
];

/** Per-file size limit applied when the caller does not override it. */
export const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB

/** Total size limit applied when the caller does not override it. */
export const DEFAULT_MAX_TOTAL_SIZE = 10 * 1024 * 1024; // 10MB

/** Text formats that are embedded as-is. */
const TEXT_FILE_EXTENSIONS = /\.(txt|md|astro|mjs|js|jsx|ts|tsx|json|html|css|scss|less|yml|yaml|xml|svg|vue|svelte)$/i;

/** Binary assets that are embedded as base64 file actions. */
const BINARY_ASSET_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|mp4|webm|mp3|wav|ogg|woff2?|ttf|otf|eot)$/i;

export interface ImportableFile {
  path: string;

  /** File text, or base64 for binary files (`binary: true`). */
  content: string;
  binary: boolean;
}

export interface ImportableFilesResult {
  files: ImportableFile[];

  /** Files that were skipped, with the reason appended. */
  skipped: string[];
}

/** Splits the raw clone output into text files and base64-encoded assets. */
export function buildImportFiles(
  data: Record<string, { data: any; encoding?: string }>,
  options: {
    importBinaries?: boolean;
    limitsEnabled?: boolean;
    maxFileSize?: number;
    maxTotalSize?: number;
  } = {},
): ImportableFilesResult {
  const importBinaries = options.importBinaries ?? true;

  // Size limits are opt-in (off by default).
  const limitsEnabled = options.limitsEnabled ?? false;
  const maxFileSize = options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  const maxTotalSize = options.maxTotalSize ?? DEFAULT_MAX_TOTAL_SIZE;
  const ig = ignore().add(IGNORE_PATTERNS);
  const textDecoder = new TextDecoder('utf-8');

  const files: ImportableFile[] = [];
  const skipped: string[] = [];

  let totalSize = 0;

  for (const filePath of Object.keys(data)) {
    if (ig.ignores(filePath)) {
      continue;
    }

    const { data: content, encoding } = data[filePath];

    if (content instanceof Uint8Array && !TEXT_FILE_EXTENSIONS.test(filePath)) {
      /*
       * Binary content: import known asset formats as base64 file actions
       * (unless binary import is disabled in the settings), skip everything
       * else (build artifacts, unknown binaries, ...).
       */
      if (!importBinaries || !BINARY_ASSET_EXTENSIONS.test(filePath)) {
        skipped.push(filePath);
        continue;
      }

      const size = content.byteLength;

      if (limitsEnabled && size > maxFileSize) {
        skipped.push(`${filePath} (too large: ${Math.round(size / 1024)}KB)`);
        continue;
      }

      if (limitsEnabled && totalSize + size > maxTotalSize) {
        skipped.push(`${filePath} (would exceed total size limit)`);
        continue;
      }

      totalSize += size;
      files.push({
        path: filePath,
        content: Buffer.from(content).toString('base64'),
        binary: true,
      });
      continue;
    }

    // Text file (or binary file with a text extension that was read as utf8)
    const textContent =
      encoding === 'utf8' ? content : content instanceof Uint8Array ? textDecoder.decode(content) : '';

    if (!textContent) {
      continue;
    }

    const fileSize = new TextEncoder().encode(textContent).length;

    if (limitsEnabled && fileSize > maxFileSize) {
      skipped.push(`${filePath} (too large: ${Math.round(fileSize / 1024)}KB)`);
      continue;
    }

    if (limitsEnabled && totalSize + fileSize > maxTotalSize) {
      skipped.push(`${filePath} (would exceed total size limit)`);
      continue;
    }

    totalSize += fileSize;
    files.push({ path: filePath, content: textContent, binary: false });
  }

  return { files, skipped };
}

/**
 * Builds the workbench `FileMap` for an imported file list: full
 * workdir-prefixed paths with folder entries included — the shape the chat
 * snapshot and `workbenchStore.files` expect. Imports that place the project
 * in the container without embedding every file into a chat message use this
 * to persist the project as the chat's initial snapshot instead.
 */
export function buildImportedFileMap(files: ImportableFile[], workdir: string): FileMap {
  const fileMap: FileMap = {};

  /*
   * Folder entries start at the first segment after the workdir prefix
   * (`/home/project` itself is included, matching the import flow this
   * replaces). Deriving the index from the workdir keeps it correct if the
   * workdir depth ever changes.
   */
  const segmentsBeforeProject = workdir.split('/').filter(Boolean).length;

  for (const file of files) {
    const parts = `${workdir}/${file.path}`.split('/');

    for (let index = segmentsBeforeProject; index < parts.length - 1; index++) {
      const folderPath = parts.slice(0, index + 1).join('/');

      if (!fileMap[folderPath]) {
        fileMap[folderPath] = { type: 'folder' };
      }
    }

    fileMap[parts.join('/')] = { type: 'file', content: file.content, isBinary: file.binary };
  }

  return fileMap;
}

/** Assistant message text for a completed clone: the origin and skipped files, if any. */
export function createCloneSummaryText(repoUrl: string, workdir: string, skippedFiles: string[]): string {
  return `Cloned the repo ${repoUrl} into ${workdir}${
    skippedFiles.length > 0
      ? `\n\nSkipped files (${skippedFiles.length}):\n${skippedFiles.map((file) => `- ${file}`).join('\n')}`
      : ''
  }`;
}
