import { expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createNodePlatform } from '@somm/core/node';
import { scanRepositories } from './scan';
import type { Candidate } from './types';

test('one checkout per revision, isolated skill failures, cleanup and checkpoint recovery', async () => {
  const root = await mkdtemp(`${tmpdir()}/somm-reuse-`);
  const old = process.env.SOMM_DATA_DIR;
  process.env.SOMM_DATA_DIR = root + '/data';
  try {
    const p = await createNodePlatform();
    const repo = root + '/repo';
    const git = async (...args: string[]) => {
      const result = await p.proc.run('git', args, { cwd: repo });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    for (const dir of ['a', 'b', 'bad']) {
      await p.fs.mkdirp(repo + '/' + dir);
      await p.fs.writeText(repo + '/' + dir + '/SKILL.md', dir === 'bad' ? '---\nname: [\n---\n' : '# ' + dir);
    }
    await git('init');
    await git('add', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
    const commit = await git('rev-parse', 'HEAD');
    const items: Candidate[] = ['a', 'bad', 'b'].map(path => ({
      source: 'github', owner: 'org', repo: 'skills', path, commit, stars: 100, pushedAt: '2026-01-01',
    }));
    const run = vi.spyOn(p.proc, 'run');
    const clones = () => run.mock.calls.filter(([, args]) => args.includes('clone'));
    const checkpoint = root + '/checkpoint.json';
    const options = { repoUrl: repo, allowLocal: true };
    const result = await scanRepositories(p, items, checkpoint, options);
    expect(result.map(s => s.path)).toEqual(['a', 'b']);
    expect(clones()).toHaveLength(1);
    expect(await p.fs.exists(clones()[0][1].at(-1)!)).toBe(false);
    expect(await p.fs.readText(checkpoint)).not.toContain('# a');
    const good = items.filter(c => c.path !== 'bad');
    await scanRepositories(p, good, checkpoint, options);
    expect(clones()).toHaveLength(1);
    await git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'new');
    const next = await git('rev-parse', 'HEAD');
    const changed = await scanRepositories(p, good.map(c => ({ ...c, commit: next })), checkpoint, options);
    expect(changed.every(s => s.ref === next)).toBe(true);
    expect(clones()).toHaveLength(2);
    await p.fs.writeText(checkpoint, '{');
    expect(await scanRepositories(p, good, checkpoint, options)).toHaveLength(2);
    expect(clones()).toHaveLength(3);

    const plan = [...items, ...good.map(c => ({ ...c, repo: 'second', commit: next }))];
    await p.fs.remove(checkpoint);
    const prepared = await scanRepositories(p, plan, checkpoint, { ...options, phase: 'prepare' });
    expect(prepared).toHaveLength(2);
    expect(clones()).toHaveLength(4);
    const finished = await scanRepositories(p, plan, checkpoint, { ...options, phase: 'finish' });
    expect(finished.map(s => s.ref)).toEqual([commit, commit, next, next]);
    expect(clones()).toHaveLength(5);

    // The first half is entirely cached. A failed second-half checkout must be retried next run.
    const retryPlan = plan.filter(c => c.path !== 'bad');
    const saved = JSON.parse(await p.fs.readText(checkpoint));
    saved.skills = saved.skills.filter((s: { ref: string }) => s.ref === commit);
    saved.failed = good.map(c => JSON.stringify([c.source, repo, next, c.path]));
    await p.fs.writeText(checkpoint, JSON.stringify(saved));
    await scanRepositories(p, retryPlan, checkpoint, { ...options, phase: 'prepare' });
    expect(clones()).toHaveLength(5);
    const recovered = await scanRepositories(p, retryPlan, checkpoint, { ...options, phase: 'finish' });
    expect(recovered).toHaveLength(4);
    expect(clones()).toHaveLength(6);
  } finally {
    if (old === undefined) delete process.env.SOMM_DATA_DIR; else process.env.SOMM_DATA_DIR = old;
    await rm(root, { recursive: true, force: true });
  }
});
