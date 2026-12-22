import { withSkillCheckout, type Platform, type SkillMeta } from '@somm/core';
import { enrich, metadata, officialIds } from './enrich';
import type { Candidate } from './types';

type Options = { repoUrl?: string; allowLocal?: boolean; phase?: 'all' | 'prepare' | 'finish' };
const key = (item: SkillMeta) => JSON.stringify([item.source, item.repoUrl, item.ref, item.path]);

async function restore(p: Platform, path: string) {
  const empty = { skills: new Map<string, SkillMeta>(), failed: new Set<string>() };
  if (!await p.fs.exists(path)) return empty;
  try {
    const saved = JSON.parse(await p.fs.readText(path));
    if (saved.version !== 1 || !Array.isArray(saved.skills)) throw new Error();
    return {
      skills: new Map<string, SkillMeta>(saved.skills.map((s: SkillMeta) => [key(s), s])),
      failed: new Set<string>(saved.failed ?? []),
    };
  } catch {
    console.warn('[checkpoint] unreadable or incompatible, rescanning');
    return empty;
  }
}

function reuse(item: SkillMeta, saved?: SkillMeta): SkillMeta | undefined {
  if (!saved || typeof saved.name !== 'string' || typeof saved.description !== 'string'
    || !saved.contentHash || !/^[0-9a-f]{64}$/.test(saved.contentHash)
    || !saved.grade || !['A', 'B', 'C', 'D'].includes(saved.grade)
    || !Array.isArray(saved.agents) || !saved.agents.every(a => a === 'claude' || a === 'codex')
    || !saved.traits) return;
  const { hasScripts, hasHooks, hasMcp } = saved.traits;
  if (![hasScripts, hasHooks, hasMcp].every(v => typeof v === 'boolean')) return;
  // Rebuild from today's discovery so stars, license and resolved IDs stay current.
  return { ...item, name: saved.name, description: saved.description, agents: saved.agents,
    contentHash: saved.contentHash, grade: saved.grade, traits: { hasScripts, hasHooks, hasMcp } };
}

export async function scanRepositories(p: Platform, candidates: Candidate[], checkpoint: string, options: Options = {}) {
  const saved = await restore(p, checkpoint);
  const ids = officialIds(candidates.filter(c => c.source !== 'github'));
  let official = 0;
  const items = candidates.map(c => {
    const item = metadata(c, options.repoUrl);
    if (c.source !== 'github') item.id = ids[official++];
    return item;
  });
  const groups = new Map<string, SkillMeta[]>();
  const done = new Map<string, SkillMeta>();
  const failed = new Set<string>();
  for (const item of items) {
    const repo = JSON.stringify([item.repoUrl, item.ref]);
    if (!groups.has(repo)) groups.set(repo, []);
    const cached = reuse(item, saved.skills.get(key(item)));
    if (cached) done.set(key(item), cached);
    else if (options.phase === 'finish' && saved.failed.has(key(item))) failed.add(key(item));
    else groups.get(repo)!.push(item);
  }
  async function save() {
    await p.fs.writeText(checkpoint + '.tmp', JSON.stringify({ version: 1, skills: [...done.values()], failed: [...failed] }));
    await p.fs.rename(checkpoint + '.tmp', checkpoint);
  }
  // A restored failure belongs to the previous run, even when prepare has no work.
  if (options.phase === 'prepare' && saved.failed.size) await save();
  const batches = [...groups.values()];
  const limit = options.phase === 'prepare' ? Math.ceil(batches.length / 2) : batches.length;
  const start = Date.now();
  console.log(`[scan] repositories=${groups.size} skills=${items.length} reused=${done.size}`);
  for (let index = 0; index < limit; index++) {
    const pending = batches[index];
    if (!pending.length) continue;
    console.log(`[scan] repo=${index + 1}/${groups.size} ${pending[0].repoUrl} pending=${pending.length}`);
    try {
      await withSkillCheckout(p, pending, async read => {
        for (const item of pending) {
          try { done.set(key(item), await enrich(item, await read(item.path))); }
          catch (error) { console.warn(`Skipping ${item.id}:`, error instanceof Error ? error.message : String(error)); }
        }
      }, options.allowLocal);
    } catch (error) {
      console.warn(`Skipping checkout ${pending[0].repoUrl}:`, error instanceof Error ? error.message : String(error));
    }
    for (const item of pending) if (!done.has(key(item))) failed.add(key(item));
    await save();
    console.log(`[checkpoint] skills=${done.size}/${items.length} failed=${failed.size} elapsed=${Math.round((Date.now() - start) / 1000)}s`);
  }
  return items.flatMap(item => done.get(key(item)) ?? []);
}
