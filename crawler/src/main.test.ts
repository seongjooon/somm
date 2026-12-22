import { afterEach, expect, test, vi } from 'vitest';
import type { SkillMeta } from '@somm/core';
import type { Candidate } from './types';
import { createNodePlatform } from '@somm/core/node';
import { communityCandidates } from './sources/community';
import { scanRepositories } from './scan';

vi.mock('@somm/core/node', () => ({ createNodePlatform: vi.fn() }));
vi.mock('./sources/official', () => ({ officialCandidates: async () => [] }));
vi.mock('./sources/community', () => ({ communityCandidates: vi.fn(), DEFAULT_REPOS: 30, DEFAULT_SKILLS_PER_REPO: 20 }));
vi.mock('./scan', () => ({ scanRepositories: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

test.each(['empty', 'error', 'scan failure'])('keeps official updates and prior community entries on %s', async mode => {
  const files = new Map<string, string>();
  vi.stubEnv('SOMM_DATA_DIR', 'unused');
  vi.stubGlobal('process', { ...process, argv: ['node', 'crawl'] });
  vi.mocked(createNodePlatform).mockResolvedValue({ fs: {
    mkdirp: async () => {}, writeText: async (path: string, data: string) => { files.set(path, data); },
  } } as Awaited<ReturnType<typeof createNodePlatform>>);
  const skill = (id: SkillMeta['source']): SkillMeta => ({ id, name: id, source: id, description: '', repoUrl: 'https://github.com/a/b.git',
    ref: 'main', path: '.', agents: [], snapshots: [] });
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('failures.json') ? {} : { skills: [skill('github')] }));
  if (mode === 'error') vi.mocked(communityCandidates).mockRejectedValueOnce(new Error('429'));
  else vi.mocked(communityCandidates).mockResolvedValueOnce(mode === 'empty' ? [] : [{ source: 'github' } as Candidate]);
  vi.mocked(scanRepositories).mockResolvedValueOnce([skill('claude-official'), skill('codex-official')]);
  await import('./main');
  const index = JSON.parse(files.get('out/index.json')!);
  expect(index.skills.map((s: SkillMeta) => s.id)).toEqual(['claude-official', 'codex-official', 'github']);
  expect(JSON.parse(files.get('out/failures.json')!).github).toBe(1);
});
