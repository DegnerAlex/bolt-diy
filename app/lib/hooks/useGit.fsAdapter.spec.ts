/**
 * Regression test for the GitHub import error
 * "Failed to clone repository: ENOENT: no such file or directory, open
 * '/home/project/.git/packed-refs'".
 *
 * isomorphic-git probes `.git/packed-refs` during a fresh clone/init — the
 * file legitimately does not exist yet (refs are written loosely). Its fs
 * adapter only treats a missing file as an expected condition when
 * `err.code` is a string (`ENOENT`/`ENOTDIR`).
 *
 * WebContainer runs its fs in a separate sandbox and rethrows errors across
 * the RPC bridge: the message survives, the `code` property does not. The
 * fake WebContainer below reproduces exactly that behavior — it is backed
 * by the real node fs, but thrown errors are rebuilt without `code`, with
 * the original message (paths rewritten back to `/home/project`).
 */
import { promises as fsp, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import type { WebContainer } from '@webcontainer/api';
import { afterEach, expect, it } from 'vitest';
import { getFs } from './useGit';

const containers: Array<{ root: string }> = [];

afterEach(() => {
  for (const { root } of containers.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A WebContainer stand-in backed by the real node fs. */
function createContainer() {
  const root = mkdtempSync(path.join(tmpdir(), 'bolt-git-fs-'));
  containers.push({ root });

  // Our adapter always passes paths relative to the WebContainer workdir.
  const translate = (absolutePath: string) => path.join(root, absolutePath);

  // Errors are rebuilt without `code`, like after the WebContainer RPC bridge.
  const stripCode = (error: unknown): Error => {
    const message = (error as Error).message.replace(root, '/home/project');
    return new Error(message);
  };

  return {
    workdir: '/home/project',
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
          return await fsp.writeFile(translate(p), data, encoding);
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
      readdir: async (p: string, _options?: { withFileTypes?: boolean }) => {
        try {
          return await fsp.readdir(translate(p), { withFileTypes: true });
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

it('resolves refs while .git/packed-refs does not exist yet', async () => {
  const container = createContainer();
  // `getFs` only touches `workdir`/`fs`, but `markWorkspaceUsed` accepts the
  // full WebContainer type — the stand-in is cast to it.
  const fs = getFs(container as unknown as WebContainer, { current: {} });

  await git.init({ fs, dir: '/home/project' });

  // `resolveRef('HEAD')` follows HEAD to `refs/heads/<default>`, finds no
  // loose ref and probes `.git/packed-refs`. Before the error normalization
  // this threw "ENOENT ... open '/home/project/.git/packed-refs'"; now the
  // probe returns null and the resolution fails with isomorphic-git's own
  // NotFoundError (the ref genuinely does not exist in a fresh repo).
  await expect(git.resolveRef({ fs, dir: '/home/project', ref: 'HEAD' })).rejects.toThrowError(
    /Could not find refs\/heads\//,
  );
});
