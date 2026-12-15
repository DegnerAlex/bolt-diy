import { describe, expect, it, vi } from 'vitest';
import { EnhancedStreamingMessageParser } from './enhanced-message-parser';
import { buildImportFiles, DEFAULT_MAX_FILE_SIZE, DEFAULT_MAX_TOTAL_SIZE } from '../../utils/git-import';

describe('binary file import (git clone images)', () => {
  const parseActions = (input: string) => {
    const onActionClose = vi.fn();
    const parser = new EnhancedStreamingMessageParser({ callbacks: { onActionClose } });

    parser.parse('message', input, true);

    return onActionClose.mock.calls.map(([data]) => data.action);
  };

  it('parses base64 binary file actions with the binary flag', () => {
    const actions = parseActions(
      '<boltArtifact id="a" title="t" type="bundled">' +
        '<boltAction type="file" filePath="assets/logo.png" binary="base64">aGVsbG8=</boltAction>' +
        '</boltArtifact>',
    );

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: 'file',
      filePath: 'assets/logo.png',
      binary: true,
      // the parser appends a trailing newline to file contents
      content: expect.stringMatching(/^aGVsbG8=\n?$/),
    });
  });

  it('leaves regular text file actions without the binary flag', () => {
    const actions = parseActions(
      '<boltArtifact id="a" title="t" type="bundled">' +
        '<boltAction type="file" filePath="src/index.ts">const a = 1;</boltAction>' +
        '</boltArtifact>',
    );

    expect(actions[0]).toMatchObject({ type: 'file', filePath: 'src/index.ts' });
    expect(actions[0].binary).toBeFalsy();
  });

  it('builds importable files with base64 assets and skips the rest', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // PNG magic
    const { files, skipped } = buildImportFiles(
      {
        'src/index.ts': { data: 'const a = 1;', encoding: 'utf8' },
        'assets/logo.png': { data: png },
        'assets/photo.jpg': { data: new Uint8Array(DEFAULT_MAX_FILE_SIZE + 1) },
        'blob.bin': { data: new Uint8Array([1, 2, 3]) },
        'node_modules/pkg/index.js': { data: 'const x = 1;', encoding: 'utf8' },
        'public/logo.svg': { data: '<svg></svg>', encoding: 'utf8' },
      },
      { limitsEnabled: true, maxFileSize: DEFAULT_MAX_FILE_SIZE, maxTotalSize: DEFAULT_MAX_TOTAL_SIZE },
    );

    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));

    expect(byPath['src/index.ts']).toMatchObject({ binary: false, content: 'const a = 1;' });
    expect(byPath['assets/logo.png']).toMatchObject({ binary: true, content: Buffer.from(png).toString('base64') });
    expect(byPath['public/logo.svg']).toMatchObject({ binary: false, content: '<svg></svg>' });

    // oversized asset and unknown binary are skipped, node_modules ignored
    expect(skipped).toEqual(
      expect.arrayContaining([
        `assets/photo.jpg (too large: ${Math.round((DEFAULT_MAX_FILE_SIZE + 1) / 1024)}KB)`,
        'blob.bin',
      ]),
    );
    expect(files.some((f) => f.path.includes('node_modules'))).toBe(false);
  });

  it('imports files of any size when the limits are disabled (default)', () => {
    const { files, skipped } = buildImportFiles({
      'assets/photo.jpg': { data: new Uint8Array(DEFAULT_MAX_FILE_SIZE + 1) },
    });

    expect(skipped).toHaveLength(0);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: 'assets/photo.jpg', binary: true });
  });
});
