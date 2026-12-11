import { atom } from 'nanostores';

const STORAGE_KEY = 'git_import_settings';

export interface GitImportSettings {
  /**
   * Import binary assets (images, fonts) from cloned repositories as
   * base64 file actions. When disabled, binary files are skipped and only
   * text files are imported (the historical behavior).
   */
  importBinaries: boolean;
}

const DEFAULTS: GitImportSettings = { importBinaries: true };

function load(): GitImportSettings {
  if (typeof window === 'undefined') {
    return DEFAULTS;
  }

  try {
    const raw = localStorage.getItem(STORAGE_KEY);

    if (!raw) {
      return DEFAULTS;
    }

    return { ...DEFAULTS, ...JSON.parse(raw) };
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
