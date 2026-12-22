import { fetch } from '@tauri-apps/plugin-http';
import { DEFAULT_INDEX_URL, INDEX_BYTE_LIMIT, INDEX_TIMEOUT_MS, loadCatalog, type Platform } from '@somm/core';

export async function fetchIndexText(url: string): Promise<string> {
  if (url !== DEFAULT_INDEX_URL) throw new Error('Unexpected catalog URL');
  const response = await fetch(url, { maxRedirections: 0, signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`Catalog HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > INDEX_BYTE_LIMIT) {
      await reader.cancel();
      throw new Error('Index too large');
    }
    text += decoder.decode(value, { stream: true });
  }
}

let current: ReturnType<typeof loadCatalog> | undefined;

export function refreshCatalog(platform: Platform) {
  current = loadCatalog(platform, { fetchText: fetchIndexText });
  return current;
}

export async function catalogSkill(platform: Platform, id: string) {
  const catalog = await (current ?? refreshCatalog(platform));
  return catalog.skills.find(skill => skill.id === id);
}
