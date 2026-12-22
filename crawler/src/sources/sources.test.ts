import { describe, it, expect, vi, afterEach } from 'vitest';
import repos from '../../fixtures/repositories.json';
import { officialCandidates } from './official';
import { communityCandidates } from './community';
import { createGitHubClient, type GitHubClient } from '../github';

const sha = 'a'.repeat(40);
function fake(paths: string[], search = repos): GitHubClient {
  return { async getJson<T>(path: string): Promise<T> {
    if (path.startsWith('/search/repositories')) return { items: search } as T;
    if (path.startsWith('/search/code')) return { items: [] } as T;
    if (path.includes('/git/trees/')) return { tree: paths.map(path => ({ path, type: 'blob' })) } as T;
    if (path.includes('/commits/')) return { sha } as T;
    return { ...repos[0], owner: { login: path.split('/')[2] }, name: path.split('/')[3] } as T;
  } };
}

describe('sources', () => {
  it('official finds SKILL.md dirs and pins commit', async () => {
    const result = await officialCandidates(fake(['skills/.curated/yeet/SKILL.md', 'skills/.system/skill-installer/SKILL.md', 'README.md']));
    expect(result.filter(x => x.source === 'codex-official').map(x => [x.path, x.commit])).toEqual([['skills/.curated/yeet', sha], ['skills/.system/skill-installer', sha]]);
  });
  it('community applies thresholds', async () => {
    const result = await communityCandidates(fake(['skills/a/SKILL.md']), '2026-11-25');
    expect(result.map(x => x.repo)).toEqual(['good']);
  });
  it('community skips official repos and keeps copies', async () => {
    const result = await communityCandidates(fake(['skills/a/SKILL.md', '.openclaw/skills/a/SKILL.md']), '2026-11-25');
    expect(result.map(x => x.path)).toEqual(['skills/a', '.openclaw/skills/a']);
  });
  it('community skips a failing repo and keeps the rest', async () => {
    const base = fake(['SKILL.md'], [repos[0], { ...repos[0], name: 'bad' }]);
    const gh: GitHubClient = { async getJson<T>(path: string): Promise<T> {
      if (path.startsWith('/search/code')) return { items: [{ repository: { full_name: 'test/missing' } }] } as T;
      if (path === '/repos/test/missing' || path.includes('/repos/test/bad/git/trees/')) throw new Error('unavailable');
      return base.getJson<T>(path);
    } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await communityCandidates(gh, '2026-11-25');
      expect(result.map(x => x.repo)).toEqual(['good']);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.map(call => String(call[0]))).toEqual(expect.arrayContaining([expect.stringContaining('test/missing'), expect.stringContaining('test/bad')]));
    } finally { warn.mockRestore(); }
  });
  it('incomplete search results are used, not fatal', async () => {
    const base = fake(['SKILL.md'], [repos[0]]);
    const gh: GitHubClient = { async getJson<T>(path: string): Promise<T> {
      if (path.startsWith('/search/repositories')) return { items: [repos[0]], incomplete_results: true } as T;
      return base.getJson<T>(path);
    } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await communityCandidates(gh, '2026-11-25')).map(x => x.repo)).toEqual(['good']);
      expect(warn).toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
  it('root SKILL.md uses dot path', async () => {
    const result = await communityCandidates(fake(['SKILL.md']), '2026-11-25');
    expect(result[0].path).toBe('.');
  });
});

afterEach(() => vi.useRealTimers());
it('client waits between requests and retries once on 429', async () => {
  vi.useFakeTimers();
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1' } })).mockResolvedValueOnce(new Response('{"ok":true}'));
  const gh = createGitHubClient(undefined, { minIntervalMs: 2500, fetchImpl });
  await gh.getJson('/first');
  const pending = gh.getJson('/second');
  await vi.advanceTimersByTimeAsync(2499);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2500);
  expect(await pending).toEqual({ ok: true });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it('keeps successful pages and other topics when search is rate limited', async () => {
  const base = fake(['SKILL.md'], []);
  const gh: GitHubClient = { async getJson<T>(path: string): Promise<T> {
    if (path.startsWith('/search/code') || path.endsWith('page=2')) throw new Error('GitHub API 429');
    if (path.includes('topic:agent-skills+')) return { items: Array(100).fill(repos[0]) } as T;
    if (path.includes('topic:codex-skills+')) return { items: [{ ...repos[0], name: 'other' }] } as T;
    return base.getJson<T>(path);
  } };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await communityCandidates(gh, '2026-11-25');
    expect(result.map(x => x.repo)).toEqual(['good', 'other']);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally { warn.mockRestore(); }
});

it('paces code search separately from repository requests', async () => {
  vi.useFakeTimers();
  const fetchImpl = vi.fn(async () => Response.json({}));
  const gh = createGitHubClient(undefined, { fetchImpl });
  await gh.getJson('/search/code?q=a');
  const repo = gh.getJson('/repos/test/good');
  const code = gh.getJson('/search/code?q=b');
  await vi.advanceTimersByTimeAsync(5999);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1001);
  await Promise.all([repo, code]);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it('waits a minute when a 429 has no usable retry headers', async () => {
  vi.useFakeTimers();
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const pending = createGitHubClient(undefined, { fetchImpl }).getJson('/search/code?q=a');
  await vi.advanceTimersByTimeAsync(59999);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual({ ok: true });
});

it('respects exhausted quota resets and stops after one retry', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));
  const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Date.now() / 1000 + 90) };
  const fetchImpl = vi.fn(async () => new Response('', { status: 429, headers }));
  const gh = createGitHubClient(undefined, { fetchImpl });
  const failed = expect(gh.getJson('/search/code?q=a')).rejects.toThrow('GitHub API 429');
  await vi.advanceTimersByTimeAsync(90000);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it('does no discovery when the community budget is zero', async () => {
  const getJson = vi.fn();
  expect(await communityCandidates({ getJson }, '2026-11-25', 0)).toEqual([]);
  expect(getJson).not.toHaveBeenCalled();
});

it('limits eligible repositories and paths before downloading and skips redundant code searches', async () => {
  const base = fake(['a/SKILL.md', 'b/SKILL.md', 'c/SKILL.md'],
    [...repos.slice(1), repos[0], { ...repos[0], name: 'top', stargazers_count: 1000 }]);
  const calls: string[] = [];
  const gh: GitHubClient = { getJson(path) { calls.push(path); return base.getJson(path); } };
  const result = await communityCandidates(gh, '2026-11-25', 1, 2);
  expect(result.map(c => [c.repo, c.path])).toEqual([['top', 'a'], ['top', 'b']]);
  expect(calls.filter(path => path.includes('/git/trees/'))).toHaveLength(1);
  expect(calls.some(path => path.startsWith('/search/code'))).toBe(false);
});

it('bounds discovery even when every code hit is ineligible', async () => {
  const calls: string[] = [];
  const gh: GitHubClient = { async getJson<T>(path: string) {
    calls.push(path);
    if (path.startsWith('/search/code')) return { items: Array.from({ length: 100 }, (_, i) => ({ repository: { full_name: 'org/r' + i } })) } as T;
    if (path.startsWith('/repos/')) return repos[1] as T;
    return { items: [] } as T;
  } };
  expect(await communityCandidates(gh, '2026-11-25', 2)).toEqual([]);
  expect(calls.filter(p => p.startsWith('/repos/')).length).toBeLessThanOrEqual(2);
  expect(calls.filter(p => p.startsWith('/search/code')).length).toBe(1);
});

it('does not spend the budget on oversized or invalid paths ahead of a valid skill', async () => {
  const base = fake([], [repos[0]]);
  const gh: GitHubClient = { async getJson<T>(path: string) {
    if (!path.includes('/git/trees/')) return base.getJson<T>(path);
    return { tree: [
      { path: 'SKILL.md', type: 'blob', size: 80 },
      { path: 'archive.zip', type: 'blob', size: 100_000_000 },
      { path: '-bad/SKILL.md', type: 'blob', size: 80 },
      { path: 'link/SKILL.md', type: 'blob', mode: '120000' },
      { path: 'good/SKILL.md', type: 'blob', size: 80 },
    ] } as T;
  } };
  const result = await communityCandidates(gh, '2026-11-25', 1, 1);
  expect(result.map(item => item.path)).toEqual(['good']);
});

it('does not block the whole job or retry early during a long rate-limit reset', async () => {
  vi.useFakeTimers();
  const fetchImpl = vi.fn().mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '3600' } }));
  const gh = createGitHubClient(undefined, { fetchImpl });
  await expect(gh.getJson('/search/code?q=a')).rejects.toThrow('cooldown exceeds five minutes');
  await expect(gh.getJson('/repos/test/good')).rejects.toThrow('cooldown exceeds five minutes');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
