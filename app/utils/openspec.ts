import { WORK_DIR } from './constants';
import type { FileMap } from '~/lib/stores/files';

/**
 * OpenSpec scaffolding seeded into new projects created from starter
 * templates, so every project starts with the spec-driven workflow in place.
 *
 * The layout matches the upstream OpenSpec CLI (openspec.dev): after the
 * project is pushed to GitHub, `openspec init` and the usual tooling pick the
 * folder up as-is. Blank (non-template) projects get the same structure
 * created by the model on the first non-trivial change — the build-mode
 * prompt carries the workflow rules (see `openspec-workflow.ts`).
 */

export interface OpenspecSkeletonFile {
  path: string;
  content: string;
}

export function createOpenspecSkeletonFiles(projectName: string): OpenspecSkeletonFile[] {
  const name = projectName.trim() || 'Untitled Project';

  return [
    {
      path: 'openspec/project.md',
      content: `# ${name}

<!-- Living context for AI assistants and humans. Update as the project evolves. -->

## Purpose

<!-- One or two sentences: what this project does and for whom. -->

## Tech Stack

<!-- Frameworks, key dependencies, runtime. -->

## Commands

<!-- How to install, run in dev, build, and test. -->

## Conventions

<!-- Code style, folder structure, anything a contributor or an AI assistant must follow. -->
`,
    },
    {
      path: 'openspec/specs/.gitkeep',
      content: '',
    },
    {
      path: 'openspec/changes/archive/.gitkeep',
      content: '',
    },
    {
      path: 'AGENTS.md',
      content: `# AGENTS.md

This project follows the OpenSpec spec-driven workflow.

- Current behavior lives in \`openspec/specs/\`; in-flight work in \`openspec/changes/\`.
- Before implementing a non-trivial change, add a change folder (\`proposal.md\`, spec delta, \`tasks.md\`) and implement against it.
- Archive completed changes and keep \`openspec/specs/\` in sync with reality.
- See \`openspec/project.md\` for the project context.

Install the OpenSpec CLI tooling for your assistant with \`openspec init\` (https://openspec.dev).
`,
    },
  ];
}

/**
 * A ready-to-merge FileMap (workspace-root prefixed, folders included) that
 * can be added to any project snapshot.
 */
export function createOpenspecSkeletonFileMap(projectName: string): FileMap {
  const fileMap: FileMap = {};

  const addEntry = (relativePath: string, content?: string) => {
    const filePath = `${WORK_DIR}/${relativePath}`;
    const pathParts = filePath.split('/');

    for (let index = 2; index < pathParts.length - 1; index++) {
      const folderPath = pathParts.slice(0, index + 1).join('/');
      fileMap[folderPath] = { type: 'folder' };
    }

    fileMap[filePath] = content === undefined ? { type: 'folder' } : { type: 'file', content, isBinary: false };
  };

  addEntry('openspec');
  addEntry('openspec/specs');
  addEntry('openspec/changes');
  addEntry('openspec/changes/archive');

  for (const file of createOpenspecSkeletonFiles(projectName)) {
    addEntry(file.path, file.content);
  }

  return fileMap;
}
