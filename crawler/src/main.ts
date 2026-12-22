import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodePlatform } from '@somm/core/node';
import { DEFAULT_INDEX_URL, parseIndex } from '@somm/core';
import { createGitHubClient } from './github';
import { officialCandidates } from './sources/official';
import { communityCandidates, DEFAULT_REPOS, DEFAULT_SKILLS_PER_REPO } from './sources/community';
import { collapseCopies } from './enrich';
import { scanRepositories } from './scan';
import { merge } from './merge';
import type { Candidate } from './types';

async function previousFile(url: string): Promise<string | undefined> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Fetching ${url}: HTTP ${response.status}`);
  return response.text();
}
async function main() {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
    return args[index + 1];
  };
  const out = option('--out', 'out');
  const limit = (flag: string, fallback: number) => {
    const value = Number(option(flag, String(fallback)));
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${flag}`);
    return value;
  };
  const maxRepos = limit('--max-community-repos', DEFAULT_REPOS);
  const maxSkills = limit('--max-skills-per-repo', DEFAULT_SKILLS_PER_REPO);
  const phase = option('--phase', 'all');
  if (phase !== 'all' && phase !== 'prepare' && phase !== 'finish') throw new Error('Invalid crawl phase');
  if (!process.env.SOMM_DATA_DIR) process.env.SOMM_DATA_DIR = await mkdtemp(join(tmpdir(), 'somm-crawl-'));
  const platform = await createNodePlatform();
  const { fs } = platform;
  await fs.mkdirp(out);
  const plan = join(out, '.plan.json');
  const checkpoint = join(out, '.checkpoint.json');
  const today = new Date().toISOString().slice(0, 10);
  let candidates: Candidate[];
  if (phase === 'finish') {
    candidates = JSON.parse(await fs.readText(plan));
  } else {
    console.log(`[discover] community limits: repos=${maxRepos}, skills/repo=${maxSkills}`);
    const gh = createGitHubClient(process.env.GITHUB_TOKEN);
    const official = await officialCandidates(gh);
    console.log(`[discover] official=${official.length}`);
    let community: Candidate[] = [];
    try { community = await communityCandidates(gh, today, maxRepos, maxSkills); }
    catch (error) { console.warn('Community discovery failed:', error); }
    console.log(`[discover] community=${community.length}`);
    if (maxRepos && maxSkills && !community.length) console.warn('No community candidates, applying carry-forward rules');
    candidates = [...official, ...community];
  }
  const fresh = await scanRepositories(platform, candidates, checkpoint, { phase });
  if (phase === 'prepare') {
    await fs.writeText(plan, JSON.stringify(candidates));
    return;
  }
  const sourcesFailed = ['claude-official', 'codex-official'].filter(source => !fresh.some(s => s.source === source));
  if (candidates.some(c => c.source === 'github') && !fresh.some(s => s.source === 'github')) console.warn('All community scans failed, applying carry-forward rules');
  const [indexText, failuresText] = await Promise.all([previousFile(DEFAULT_INDEX_URL), previousFile(new URL('failures.json', DEFAULT_INDEX_URL).href)]);
  const previous = indexText ? parseIndex(indexText) : [];
  const failureDays = failuresText ? JSON.parse(failuresText) as Record<string, number> : {};
  if (!failureDays || typeof failureDays !== 'object' || Array.isArray(failureDays) || Object.values(failureDays).some(n => !Number.isInteger(n) || n < 0)) throw new Error('Invalid failures.json');
  const result = merge({ today, previous, fresh: collapseCopies(fresh), failureDays, sourcesFailed });
  if (!result.publish) { console.error(`Publish blocked: ${result.reason}`); process.exitCode = 1; return; }
  const json = JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), skills: result.skills }, null, 2);
  if (parseIndex(json).length !== result.skills.length) throw new Error('Output index failed validation');
  await fs.mkdirp(join(out, 'snapshots'));
  await Promise.all([fs.writeText(join(out, 'index.json'), json), fs.writeText(join(out, 'failures.json'), JSON.stringify(result.failureDays, null, 2)), fs.writeText(join(out, 'snapshots', `${today}.json`), json)]);
  console.log(`[merge] fresh=${fresh.length} total=${result.skills.length}. Prepared ${result.skills.filter(s => s.source !== 'github').length} official and ${result.skills.filter(s => s.source === 'github').length} community skills`);
}
await main().catch(error => { console.error(error); process.exitCode = 1; });
