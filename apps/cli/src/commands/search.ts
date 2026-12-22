import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_INDEX_URL, loadCatalog, filterSkills, rank, searchSkills, type AgentId, type Grade } from '@somm/core';
import { emit, humanField, type CliContext } from '../output';

export function catalogCommand(ctx: CliContext) {
  let catalogOrigin: Awaited<ReturnType<typeof loadCatalog>>['origin'] | null = null;
  async function load() {
    const { skills, origin } = await loadCatalog(ctx.platform, { url: ctx.platform.env.SOMM_INDEX_URL || DEFAULT_INDEX_URL });
    catalogOrigin = origin;
    if (!ctx.json && origin === 'sample') ctx.out('Using sample data (live catalog unavailable).');
    return skills;
  }
  return {
    load,
    async find(id: string) {
      if (isAbsolute(id) || id.startsWith('./') || id.startsWith('../')) return undefined;
      return (await load()).find(skill => skill.id === id);
    },
    emit(tag: string, lines: string[], data: object) {
      emit(ctx, tag, lines, { ...data, catalogOrigin });
    },
  };
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const catalog = catalogCommand(ctx);
  try {
    const { values, positionals } = parseArgs({ args, options: { agent: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: true });
    if (positionals.length > 1 || (values.agent && !['claude', 'codex'].includes(values.agent))) throw new Error('Usage: somm search [query] [--agent claude|codex] [--json]');
    const cache = await ctx.platform.db.select<{ skill_id: string; report_json: string }>('SELECT skill_id, report_json FROM scan_cache');
    const grades: Record<string, Grade> = {};
    for (const row of cache) {
      try {
        const grade: unknown = JSON.parse(row.report_json)?.grade;
        if (typeof grade === 'string' && ['A', 'B', 'C', 'D', 'F'].includes(grade)) grades[row.skill_id] = grade as Grade;
      } catch { /* Ignore corrupt cache entries. */ }
    }
    const items = filterSkills(await catalog.load(), { agent: values.agent as AgentId | undefined }, grades);
    const results = searchSkills(rank(items, 'all-time', new Date().toISOString().slice(0, 10)), positionals[0] ?? '');
    catalog.emit(`${results.length} skills found`, ['Name\tSource\tStars/Installs\tGrade', ...results.map(s => `${humanField(s.name)}\t${humanField(s.source)}\t${s.stars ?? '-'} / ${s.installs ?? '-'}\t${grades[s.id] ?? s.grade ?? '-'}`)], { results: results.map(s => ({ ...s, grade: grades[s.id] ?? s.grade ?? null })) });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    catalog.emit('error', [humanField(message)], { error: message }); return 1;
  }
}
