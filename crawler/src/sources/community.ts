import type { GitHubClient } from '../github';
import type { Candidate, Repository } from '../types';
import { repositoryCandidates } from './official';

export const COMMUNITY_TOPICS = ['agent-skills', 'claude-skills', 'codex-skills', 'claude-code-skills'];
export const DEFAULT_REPOS = 30, DEFAULT_SKILLS_PER_REPO = 20;

export async function communityCandidates(gh: GitHubClient, today: string, maxRepos = DEFAULT_REPOS,
  maxSkills = DEFAULT_SKILLS_PER_REPO): Promise<Candidate[]> {
  if (!maxRepos || !maxSkills) return [];
  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 365);
  const date = cutoff.toISOString().slice(0, 10);
  const repos = new Map<string, Repository>();
  const seen = new Set(['anthropics/skills', 'openai/skills']);
  function add(repo: Repository) {
    const name = `${repo.owner.login}/${repo.name}`.toLowerCase();
    if (seen.has(name)) return;
    seen.add(name);
    if (repo.stargazers_count >= 50 && !repo.archived && !repo.fork && repo.pushed_at >= date) repos.set(name, repo);
  }
  async function search<T>(query: string, pages: number, collect: (item: T) => void) {
    for (let page = 1; page <= pages; page++) {
      try {
        const response = await gh.getJson<{ items: T[]; incomplete_results?: boolean }>(`${query}&per_page=100&page=${page}`);
        if (response.incomplete_results) console.warn(`Incomplete GitHub search: ${query}`);
        response.items.forEach(collect);
        if (response.items.length < 100 || repos.size >= maxRepos) break;
      } catch (error) {
        console.warn(`Partial GitHub search: ${query} page ${page}: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
  }
  for (const topic of COMMUNITY_TOPICS) {
    await search<Repository>(`/search/repositories?q=topic:${topic}+stars:>=50+fork:false+archived:false+pushed:>=${date}&sort=stars&order=desc`, 2, add);
    console.log(`[discover] topic=${topic} eligible=${repos.size}`);
  }
  if (repos.size < maxRepos) {
    const names = new Set<string>();
    await search<{ repository: { full_name: string } }>('/search/code?q=filename:SKILL.md', 1, item => {
      const name = item.repository.full_name.toLowerCase();
      if (!seen.has(name)) names.add(name);
    });
    for (const name of [...names].slice(0, maxRepos)) {
      if (repos.size >= maxRepos) break;
      try { add(await gh.getJson<Repository>(`/repos/${name}`)); }
      catch (error) { console.warn(`Skipping ${name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  const selected = [...repos].sort(([a, x], [b, y]) => y.stargazers_count - x.stargazers_count || a.localeCompare(b)).slice(0, maxRepos);
  const result: Candidate[] = [];
  for (const [index, [name, repo]] of selected.entries()) {
    console.log(`[discover] repo=${index + 1}/${selected.length} ${name} candidates=${result.length}`);
    try {
      const candidates = await repositoryCandidates(gh, repo, 'github');
      result.push(...candidates.slice(0, maxSkills));
      if (candidates.length > maxSkills) console.log(`[limit] ${name} selected=${maxSkills}/${candidates.length}`);
    } catch (error) { console.warn(`Skipping ${name}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return result;
}
