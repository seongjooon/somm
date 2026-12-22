import { SKILL_FILE_LIMIT, SKILL_TOTAL_LIMIT, validSkillPath } from '@somm/core';
import type { GitHubClient } from '../github';
import type { Candidate, Repository } from '../types';

type TreeEntry = { path: string; type: string; mode?: string; size?: number };

// Skip known oversize directories before checkout. The core still verifies actual bytes.
function skillPaths(tree: TreeEntry[]): string[] {
  const sizes = new Map<string, number>();
  const paths: string[] = [];
  for (const file of tree) {
    if (file.type !== 'blob' || file.mode === '120000') continue;
    const parts = file.path.split('/');
    const name = parts.pop();
    const dir = parts.join('/') || '.';
    if (name === 'SKILL.md' && validSkillPath(dir)) paths.push(dir);
    const bytes = file.size ?? 0;
    if (!bytes) continue;
    let parent = dir;
    while (true) {
      sizes.set(parent, bytes > SKILL_FILE_LIMIT ? Infinity : (sizes.get(parent) ?? 0) + bytes);
      if (parent === '.') break;
      const slash = parent.lastIndexOf('/');
      parent = slash < 0 ? '.' : parent.slice(0, slash);
    }
  }
  return paths.filter(path => (sizes.get(path) ?? 0) <= SKILL_TOTAL_LIMIT);
}

export async function repositoryCandidates(gh: GitHubClient, repository: Repository, source: Candidate['source']): Promise<Candidate[]> {
  const owner = repository.owner.login;
  const repo = repository.name;
  const base = `/repos/${owner}/${repo}`;
  const { sha } = await gh.getJson<{ sha: string }>(`${base}/commits/${encodeURIComponent(repository.default_branch)}`);
  const tree = await gh.getJson<{ tree: TreeEntry[]; truncated?: boolean }>(`${base}/git/trees/${sha}?recursive=1`);
  if (tree.truncated) throw new Error(`GitHub tree truncated: ${owner}/${repo}`);
  return skillPaths(tree.tree).map(path => ({
    source, owner, repo, commit: sha, path,
    stars: repository.stargazers_count, pushedAt: repository.pushed_at,
    ...(repository.license?.spdx_id ? { license: repository.license.spdx_id } : {}),
    ...(repository.description ? { description: repository.description } : {}),
  }));
}

export async function officialCandidates(gh: GitHubClient): Promise<Candidate[]> {
  const result: Candidate[] = [];
  for (const [owner, source] of [['anthropics', 'claude-official'], ['openai', 'codex-official']] as const) {
    const repo = await gh.getJson<Repository>(`/repos/${owner}/skills`);
    result.push(...await repositoryCandidates(gh, repo, source));
  }
  return result;
}
