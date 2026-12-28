import { describe, expect, it } from 'vitest';
import { buildImportedFileMap } from '~/utils/git-import';

describe('buildImportedFileMap', () => {
  const workdir = '/home/project';

  it('creates folder entries for nested files, including the workdir root', () => {
    const fileMap = buildImportedFileMap([{ path: 'src/lib/util.ts', content: 'export {};', binary: false }], workdir);

    expect(fileMap).toEqual({
      '/home/project': { type: 'folder' },
      '/home/project/src': { type: 'folder' },
      '/home/project/src/lib': { type: 'folder' },
      '/home/project/src/lib/util.ts': { type: 'file', content: 'export {};', isBinary: false },
    });
  });

  it('places root files directly under the workdir', () => {
    const fileMap = buildImportedFileMap([{ path: 'package.json', content: '{}', binary: false }], workdir);

    expect(fileMap).toEqual({
      '/home/project': { type: 'folder' },
      '/home/project/package.json': { type: 'file', content: '{}', isBinary: false },
    });
  });

  it('marks binary files and keeps their base64 content', () => {
    const fileMap = buildImportedFileMap([{ path: 'assets/logo.png', content: 'aGVsbG8=', binary: true }], workdir);

    expect(fileMap['/home/project/assets']).toEqual({ type: 'folder' });
    expect(fileMap['/home/project/assets/logo.png']).toEqual({
      type: 'file',
      content: 'aGVsbG8=',
      isBinary: true,
    });
  });

  it('does not emit duplicate folder entries', () => {
    const fileMap = buildImportedFileMap(
      [
        { path: 'src/a.ts', content: 'a', binary: false },
        { path: 'src/b.ts', content: 'b', binary: false },
      ],
      workdir,
    );

    const folderEntries = Object.entries(fileMap).filter(([, entry]) => entry?.type === 'folder');

    expect(folderEntries.map(([entryPath]) => entryPath).sort()).toEqual(['/home/project', '/home/project/src']);
  });
});
