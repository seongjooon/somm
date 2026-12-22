export interface GitHubClient { getJson<T>(path: string): Promise<T> }

export function createGitHubClient(token: string | undefined, options: { minIntervalMs?: number; fetchImpl?: typeof fetch } = {}): GitHubClient {
  const { minIntervalMs = 2500, fetchImpl = fetch } = options;
  let next = 0, nextCodeSearch = 0;
  let queue: Promise<void> = Promise.resolve();
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms)));
  async function request(path: string): Promise<Response> {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const codeSearch = path.startsWith('/search/code?');
      const start = codeSearch ? Math.max(next, nextCodeSearch) : next;
      if (start - Date.now() > 5 * 60_000) throw new Error('GitHub cooldown exceeds five minutes');
      if (start > Date.now()) await wait(start - Date.now());
      // GitHub allows 10 code searches per minute. Leave a margin at the window boundary.
      if (codeSearch) nextCodeSearch = Date.now() + 6500;
      next = Date.now() + minIntervalMs;
      const response = await fetchImpl(`https://api.github.com${path}`, { signal: AbortSignal.timeout(30_000), headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
      if (response.status === 403 || response.status === 429) {
        const retry = response.headers.get('retry-after');
        const remaining = response.headers.get('x-ratelimit-remaining');
        const reset = response.headers.get('x-ratelimit-reset');
        const now = Date.now();
        const retryAt = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry ?? '');
        const resetAt = remaining === '0' ? Number(reset) * 1000 + 1000 : 0;
        const resume = Math.max(Number.isFinite(retryAt) ? retryAt : 0, Number.isFinite(resetAt) ? resetAt : 0);
        next = Math.max(next, resume > now ? resume : now + 60_000);
        console.warn(`GitHub API ${response.status} ${path.split('?')[0]}: remaining=${remaining ?? 'unknown'}, cooldown=${Math.ceil((next - now) / 1000)}s`);
      }
      return response;
    } finally { release(); }
  }
  return { async getJson<T>(path: string): Promise<T> {
    let response = await request(path);
    if (response.status === 403 || response.status === 429) {
      await response.body?.cancel();
      response = await request(path);
    }
    if (!response.ok) throw new Error(`GitHub API ${response.status}: ${path}`);
    return await response.json() as T;
  } };
}
