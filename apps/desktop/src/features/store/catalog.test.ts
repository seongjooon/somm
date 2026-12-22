import { expect, test, vi } from 'vitest';
import { fetch } from '@tauri-apps/plugin-http';
import { DEFAULT_INDEX_URL, INDEX_BYTE_LIMIT, type Platform } from '@somm/core';
import { catalogSkill, fetchIndexText, refreshCatalog } from '../../platform/catalog';

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));

const meta = { id: 'org/repo/path', name: 'example', description: '한글', source: 'github',
  repoUrl: 'https://github.com/org/repo', ref: 'main', path: 'path', snapshots: [], agents: ['claude'] };
const select = vi.fn();
const platform = { db: { select, execute: vi.fn() } } as Pick<Platform, 'db'> as Platform;

test('shares the selected remote skill without another request', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ skills: [meta] })));

  expect((await refreshCatalog(platform)).origin).toBe('remote');
  expect(await catalogSkill(platform, meta.id)).toEqual(meta);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(DEFAULT_INDEX_URL, expect.objectContaining({ maxRedirections: 0 }));
});

test('uses cache on HTTP failure and samples only without cache', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  select.mockResolvedValueOnce([{ json: JSON.stringify(meta) }]).mockResolvedValueOnce([]);
  expect(await refreshCatalog(platform)).toEqual({ origin: 'cache', skills: [meta] });
  const fallback = await refreshCatalog(platform);
  expect(fallback.origin).toBe('sample');
  expect(fallback.skills).toHaveLength(20);
});

test('rejects other URLs and oversized streams', async () => {
  await expect(fetchIndexText(DEFAULT_INDEX_URL + '.bak')).rejects.toThrow('Unexpected catalog URL');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array(INDEX_BYTE_LIMIT + 1)));
  await expect(fetchIndexText(DEFAULT_INDEX_URL)).rejects.toThrow('Index too large');
});
