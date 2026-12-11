/**
 * End-to-end regression test for cloning through the WebContainer fs bridge.
 *
 * Requires a local git Smart-HTTP server (see /tmp/opencode/gitserve):
 *   node /tmp/opencode/gitserve/server.mjs
 *
 * The fake WebContainer is backed by the real node fs and strips the `code`
 * property from errors — the same loss that happens when errors cross the
 * WebContainer RPC bridge.
 */
import { promises as fsp, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import nodeHttp from 'isomorphic-git/http/node';
import type { WebContainer } from '@webcontainer/api';
import { afterEach, expect, it } from 'vitest';
import { getFs } from './useGit';

const CLONE_URL = 'http://127.0.0.1:8945/repo.git';

const containers: Array<{ root: string }> = [];

afterEach(() => {
  for (const { root } of containers.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createContainer() {
  const root = mkdtempSync(path.join(tmpdir(), 'bolt-git-clone-'));
  containers.push({ root });

  // The adapter always passes paths relative to the WebContainer workdir.
  const translate = (p: string) => path.join(root, p);

  // Errors are rebuilt without `code`, like after the WebContainer RPC bridge.
  const stripCode = (error: unknown): Error => {
    const message = (error as Error).message.replace(root, '/home/project');
    return new Error(message);
  };

  return {
    workdir: '/home/project',
    root,
    fs: {
      readFile: async (p: string, encoding?: BufferEncoding) => {
        try {
          return await fsp.readFile(translate(p), encoding ?? null);
        } catch (error) {
          throw stripCode(error);
        }
      },
      writeFile: async (p: string, data: string | Uint8Array, encoding?: BufferEncoding) => {
        try {
          return await fsp.writeFile(translate(p), data, encoding ?? null);
        } catch (error) {
          throw stripCode(error);
        }
      },
      mkdir: async (p: string, _options?: { recursive?: boolean }) => {
        try {
          return await fsp.mkdir(translate(p), { recursive: true });
        } catch (error) {
          throw stripCode(error);
        }
      },
      readdir: async (p: string, options?: { withFileTypes?: boolean }) => {
        try {
          if (options?.withFileTypes) {
            return await fsp.readdir(translate(p), { withFileTypes: true });
          }
          return await fsp.readdir(translate(p));
        } catch (error) {
          throw stripCode(error);
        }
      },
      rm: async (p: string, _options?: { recursive?: boolean }) => {
        try {
          return await fsp.rm(translate(p), { recursive: true });
        } catch (error) {
          throw stripCode(error);
        }
      },
    },
  };
}

it('clones a real repository through the WebContainer-like fs', async () => {
  const container = createContainer();
  // `getFs` only touches `workdir`/`fs`, but `markWorkspaceUsed` accepts the
  // full WebContainer type — the stand-in is cast to it.
  const fs = getFs(container as unknown as WebContainer, { current: {} });

  await git.clone({
    fs,
    http: nodeHttp,
    dir: '/home/project',
    url: CLONE_URL,
    depth: 1,
    noCheckout: false,
  });

  // The checked-out working tree must contain the repository files.
  const files = await fsp.readdir(container.root, { recursive: true });
  expect(files.filter((f) => !f.includes('/.git/'))).toEqual(
    expect.arrayContaining(['package.json', 'README.md', path.join('src', 'index.ts')]),
  );
}, 60000);
