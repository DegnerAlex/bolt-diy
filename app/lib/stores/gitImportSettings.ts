import { atom } from 'nanostores';

const STORAGE_KEY = 'git_import_settings';

export interface GitImportSettings {
  /**
   * Import binary assets (images, fonts) from cloned repositories as
   * base64 file actions. When disabled, binary files are skipped and only
   * text files are imported (the historical behavior).
   */
  importBinaries: boolean;
  /** When true, size limits are applied to embedded files (off by default). */
  limitsEnabled: boolean;
  /** Per-file size limit for embedded files, in bytes. */
  maxFileSize: number;
  /** Total size limit for all embedded files of one import, in bytes. */
  maxTotalSize: number;
}

/** Limits in bytes, mirrored in the GitHub integration settings UI (in KB). */
export const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB
export const DEFAULT_MAX_TOTAL_SIZE = 10 * 1024 * 1024; // 10MB

const DEFAULTS: GitImportSettings = {
  importBinaries: true,
  limitsEnabled: false,
  maxFileSize: DEFAULT_MAX_FILE_SIZE,
  maxTotalSize: DEFAULT_MAX_TOTAL_SIZE,
};

function load(): GitImportSettings {
  if (typeof window === 'undefined') {
    return DEFAULTS;
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);

    if (!raw) {
      return DEFAULTS;
    }

    const parsed = JSON.parse(raw);

    return {
      importBinaries: parsed.importBinaries ?? DEFAULTS.importBinaries,
      limitsEnabled: parsed.limitsEnabled ?? DEFAULTS.limitsEnabled,
      // Ignore stale/invalid numbers from older versions.
      maxFileSize: Number.isFinite(parsed.maxFileSize) && parsed.maxFileSize > 0 ? parsed.maxFileSize : DEFAULTS.maxFileSize,
      maxTotalSize:
        Number.isFinite(parsed.maxTotalSize) && parsed.maxTotalSize > 0 ? parsed.maxTotalSize : DEFAULTS.maxTotalSize,
    };
  } catch (error) {
    console.error('Error reading git import settings:', error);
    return DEFAULTS;
  }
}

export const gitImportSettings = atom<GitImportSettings>(load());

export function updateGitImportSettings(updates: Partial<GitImportSettings>) {
  const next = { ...gitImportSettings.get(), ...updates };
  gitImportSettings.set(next);

  if (typeof window !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }
}
