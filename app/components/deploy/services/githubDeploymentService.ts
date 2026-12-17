import { Octokit } from '@octokit/rest';
import { GitHubAuthDialog } from '~/components/@settings/tabs/github/components/GitHubAuthDialog';
import type { DeploymentService, BaseRepository, DeploymentConnection } from '~/components/deploy/shared/types';
import { isBinaryDeployPath } from '~/components/deploy/deployUtils';
import { getLocalStorage } from '~/lib/persistence/localStorage';
import type { GitHubRepoInfo } from '~/types/GitHub';

interface GitHubRepository extends BaseRepository {
  name: string;
  description?: string;
  url: string;
  private?: boolean;
  id: number;
  full_name: string;
  clone_url: string;
  default_branch: string;
}

export class GitHubDeploymentService implements DeploymentService<GitHubRepository> {
  getConnection(): DeploymentConnection | null {
    return getLocalStorage('github_connection');
  }

  isConnected(): boolean {
    const connection = this.getConnection();
    return !!(connection?.token && connection?.user);
  }

  async fetchRepositories(token: string): Promise<GitHubRepository[]> {
    const allRepos: GitHubRepoInfo[] = [];

    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const response = await fetch(
        `https://api.github.com/user/repos?sort=updated&per_page=100&page=${page}&affiliation=owner,organization_member`,
        {
          headers: {
            Accept: 'application/vnd.github.v3+json',
            Authorization: `Bearer ${token.trim()}`,
          },
        },
      );

      if (!response.ok) {
        throw new Error(`GitHub API error: ${response.status}`);
      }

      const repos: GitHubRepoInfo[] = await response.json();

      if (repos.length === 0) {
        hasMore = false;
      } else {
        allRepos.push(...repos);
        page++;

        // Safety limit to prevent infinite loops
        if (page > 10) {
          hasMore = false;
        }
      }
    }

    return allRepos.map((repo) => ({
      name: repo.name,
      description: repo.description || undefined,
      url: repo.html_url,
      private: repo.private,
      id: parseInt(repo.id),
      full_name: repo.full_name,
      clone_url: `https://github.com/${repo.full_name}.git`,
      default_branch: repo.default_branch,
    }));
  }

  async createRepository(name: string, isPrivate: boolean, token: string): Promise<GitHubRepository> {
    const octokit = new Octokit({ auth: token });

    const { data } = await octokit.repos.createForAuthenticatedUser({
      name,
      private: isPrivate,
      auto_init: false,
    });

    return {
      name: data.name,
      description: data.description || undefined,
      url: data.html_url,
      private: data.private,
      id: data.id,
      full_name: data.full_name,
      clone_url: data.clone_url,
      default_branch: data.default_branch || 'main',
    };
  }

  async repositoryExists(name: string, token: string): Promise<GitHubRepository | null> {
    try {
      const connection = this.getConnection();

      if (!connection?.user?.login) {
        return null;
      }

      const octokit = new Octokit({ auth: token });

      const { data } = await octokit.repos.get({
        owner: connection.user.login,
        repo: name,
      });

      return {
        name: data.name,
        description: data.description || undefined,
        url: data.html_url,
        private: data.private,
        id: data.id,
        full_name: data.full_name,
        clone_url: data.clone_url,
        default_branch: data.default_branch || 'main',
      };
    } catch (error: any) {
      if (error.status === 404) {
        return null;
      }

      throw error;
    }
  }

  /**
   * Creates a branch pointing at the repo's current default-branch HEAD
   * (or at `fromSha` when given).
   */
  async createBranch(repoFullName: string, branch: string, token: string, fromSha?: string): Promise<void> {
    const octokit = new Octokit({ auth: token });
    const [owner, repoName] = repoFullName.split('/');

    if (!owner || !repoName) {
      throw new Error(`Invalid repository: ${repoFullName}`);
    }

    let baseSha = fromSha;

    if (!baseSha) {
      const { data: repoData } = await octokit.repos.get({ owner, repo: repoName });
      const { data: refData } = await octokit.git.getRef({
        owner,
        repo: repoName,
        ref: `heads/${repoData.default_branch || 'main'}`,
      });

      baseSha = refData.object.sha;
    }

    await octokit.git.createRef({ owner, repo: repoName, ref: `refs/heads/${branch}`, sha: baseSha });
  }

  async pushFiles(
    repoUrl: string,
    files: Record<string, string>,
    token: string,
    onProgress?: (current: number, total: number) => void,
    branch?: string,
  ): Promise<Array<{ path: string; size: number }>> {
    const connection = this.getConnection();

    if (!connection?.user?.login) {
      throw new Error('GitHub user not found');
    }

    /*
     * The repository may live in an organization, so the owner comes from the
     * repository URL rather than from the authenticated user.
     */
    const [owner = connection.user.login, repoName = ''] = repoUrl
      .replace(/^https?:\/\/github\.com\//, '')
      .replace(/\/$/, '')
      .split('/');

    const octokit = new Octokit({ auth: token });

    // Get the default branch
    const { data: repoData } = await octokit.repos.get({
      owner,
      repo: repoName,
    });

    const defaultBranch = repoData.default_branch || 'main';
    const targetBranch = branch || defaultBranch;

    // Get the latest commit SHA (and its tree) for the branch
    let latestCommitSha: string;
    let baseTreeSha: string;

    try {
      const { data: refData } = await octokit.git.getRef({
        owner,
        repo: repoName,
        ref: `heads/${targetBranch}`,
      });

      latestCommitSha = refData.object.sha;

      // `createTree.base_tree` expects a tree SHA, not a commit SHA.
      const { data: commitData } = await octokit.git.getCommit({
        owner,
        repo: repoName,
        commit_sha: latestCommitSha,
      });

      baseTreeSha = commitData.tree.sha;
    } catch (error: any) {
      if (error.status === 404) {
        // Branch doesn't exist, create it with an initial commit
        const { data: blobData } = await octokit.git.createBlob({
          owner,
          repo: repoName,
          content: '# ' + repoName,
          encoding: 'utf-8',
        });

        const { data: treeData } = await octokit.git.createTree({
          owner,
          repo: repoName,
          tree: [
            {
              path: 'README.md',
              mode: '100644',
              type: 'blob',
              sha: blobData.sha,
            },
          ],
        });

        const { data: commitData } = await octokit.git.createCommit({
          owner,
          repo: repoName,
          message: 'Initial commit',
          tree: treeData.sha,
        });

        await octokit.git.createRef({
          owner,
          repo: repoName,
          ref: `refs/heads/${targetBranch}`,
          sha: commitData.sha,
        });

        latestCommitSha = commitData.sha;
        baseTreeSha = treeData.sha;
      } else {
        throw error;
      }
    }

    // Create blobs for all files
    const fileEntries = Object.entries(files);
    const pushedFiles: Array<{ path: string; size: number }> = [];

    const blobs = await Promise.all(
      fileEntries.map(async ([path, content], index) => {
        onProgress?.(index + 1, fileEntries.length);

        /*
         * `encoding: 'utf-8'` handles any Unicode content; `btoa` would throw
         * on characters outside Latin-1. Binary assets were collected as
         * base64 strings (see getAllFiles), so they are pushed with the
         * GitHub blob base64 encoding.
         */
        const isBinary = isBinaryDeployPath(path);
        const { data } = await octokit.git.createBlob({
          owner,
          repo: repoName,
          content,
          encoding: isBinary ? 'base64' : 'utf-8',
        });

        pushedFiles.push({
          path,
          // base64 strings are ~4/3 of the raw bytes
          size: isBinary ? Math.floor((content.length * 3) / 4) : new Blob([content]).size,
        });

        return {
          path,
          mode: '100644' as const,
          type: 'blob' as const,
          sha: data.sha,
        };
      }),
    );

    // Create a new tree with all files
    const { data: newTree } = await octokit.git.createTree({
      owner,
      repo: repoName,
      base_tree: baseTreeSha,
      tree: blobs,
    });

    // Create a new commit
    const { data: newCommit } = await octokit.git.createCommit({
      owner,
      repo: repoName,
      message: `Deploy from Bolt.diy`,
      tree: newTree.sha,
      parents: [latestCommitSha],
    });

    // Update the reference
    await octokit.git.updateRef({
      owner,
      repo: repoName,
      ref: `heads/${targetBranch}`,
      sha: newCommit.sha,
    });

    return pushedFiles;
  }

  sanitizeRepoName(name: string): string {
    return (
      name
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
        .replace(/[^a-z0-9-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 100) || 'my-project'
    );
  }

  getAuthDialogComponent() {
    return GitHubAuthDialog;
  }

  getServiceName(): string {
    return 'GitHub';
  }

  getStorageKey(): string {
    return 'github_connection';
  }
}

export const githubDeploymentService = new GitHubDeploymentService();
