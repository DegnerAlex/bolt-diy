import { describe, expect, it } from 'vitest';

import { WORK_DIR } from './constants';
import { createOpenspecSkeletonFileMap, createOpenspecSkeletonFiles } from './openspec';

describe('createOpenspecSkeletonFiles', () => {
  it('creates project.md, spec and change folders, and AGENTS.md', () => {
    const files = createOpenspecSkeletonFiles('My App');
    const paths = files.map((file) => file.path);

    expect(paths).toContain('openspec/project.md');
    expect(paths).toContain('openspec/specs/.gitkeep');
    expect(paths).toContain('openspec/changes/archive/.gitkeep');
    expect(paths).toContain('AGENTS.md');
  });

  it('names the project in project.md', () => {
    const files = createOpenspecSkeletonFiles('My App');

    expect(files.find((file) => file.path === 'openspec/project.md')?.content).toContain('# My App');
  });

  it('falls back to Untitled Project for a blank name', () => {
    const files = createOpenspecSkeletonFiles('   ');

    expect(files.find((file) => file.path === 'openspec/project.md')?.content).toContain('# Untitled Project');
  });
});

describe('createOpenspecSkeletonFileMap', () => {
  it('prefixes entries with the workdir and includes folders before files', () => {
    const fileMap = createOpenspecSkeletonFileMap('My App');
    const keys = Object.keys(fileMap);

    expect(keys.every((key) => key.startsWith(WORK_DIR))).toBe(true);

    const openspecFolder = `${WORK_DIR}/openspec`;
    const specsFolder = `${WORK_DIR}/openspec/specs`;
    const projectFile = `${WORK_DIR}/openspec/project.md`;

    expect(fileMap[openspecFolder]).toEqual({ type: 'folder' });
    expect(fileMap[specsFolder]).toEqual({ type: 'folder' });
    expect(fileMap[projectFile]).toMatchObject({ type: 'file', isBinary: false });

    expect(keys.indexOf(openspecFolder)).toBeLessThan(keys.indexOf(projectFile));
  });

  it('keeps .gitkeep files as empty real files, not folders', () => {
    const fileMap = createOpenspecSkeletonFileMap('My App');

    expect(fileMap[`${WORK_DIR}/openspec/specs/.gitkeep`]).toEqual({ type: 'file', content: '', isBinary: false });
  });
});
