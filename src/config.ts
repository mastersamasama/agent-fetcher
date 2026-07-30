/**
 * Configuration. Two layers only: one file plus CLI flags.
 *
 * by design: a five-layer precedence chain was specified originally, but a
 * single-user local CLI has no use case for per-project fetch settings, and every
 * extra layer is merge logic plus precedence tests. Layers can be added when a
 * concrete need appears.
 */
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

export interface AfConfig {
  cacheDir: string;
  assetsDir: string;
  proxy: {
    mode: 'auto' | 'passive' | 'off';
    mixedPort: number;
    url?: string | undefined;
    /**
     * Exit pool for the identity axis.
     *
     * by design: rotation happens over THIS list rather than by mutating a shared
     * proxy daemon's selected node. Writing to a shared controller changes the exit
     * for every other program on the machine — a global side effect the caller never
     * asked for and cannot see. With fewer than two entries the identity axis is one
     * cell wide, and provenance reports identity_axis: degenerate rather than
     * implying a two-dimensional matrix is operating.
     */
    pool: Array<{ url: string; region?: string }>;
  };
  /**
   * Default robots.txt policy.
   *
   * by design: settable, and `obey` remains the DEFAULT. Making it configurable is not the
   * same as making it lax — an operator who has decided their use is authorised should not
   * have to remember a flag on every call, because a policy someone re-types is a policy
   * that gets it wrong sometimes. `ignore` is recorded in provenance on every fetch either
   * way, so the output always says which policy produced it.
   *
   * The per-call `--ignore-robots` flag still exists and still wins; this only moves where
   * the DEFAULT comes from.
   */
  robots: { policy: 'obey' | 'ignore' };
  /** Empty url means af search has no backend; af get is unaffected. */
  searxng: { url: string };
  search: {
    /**
     * Which backend answers a general query.
     *
     * by design: the default `auto` needs NO external service — it picks a keyless
     * engine (Brave for `site:`-scoped queries, DuckDuckGo otherwise) and only prefers
     * SearXNG when one is actually configured. The original design made SearXNG a hard
     * requirement while simultaneously claiming `site:` fallback worked without it,
     * which was false: `site:` is an operator and still needs an engine to run it.
     *
     * `delegate` returns the query for the CALLER to run with its own search tool —
     * zero dependency and no third-party terms to weigh. Agents usually have one already.
     *
     * `browser:google` / `browser:bing` drive a real browser. Opt-in only: measured 8.5s
     * cold start, a visible window every time, and both engines prohibit automated
     * access in their terms — a call only a human is positioned to make.
     */
    backend: 'auto' | 'searxng' | 'brave' | 'ddg' | 'delegate' | string;
  };
  defaults: {
    previewChars: number;
    deadlineMs: number;
    maxAssetBytes: number;
    minAssetPx: number;
    maxConcurrencyPerHost: number;
    htmlTtlSeconds: number;
    assetTtlSeconds: number;
    minResults: number;
  };
}

export function defaultConfig(): AfConfig {
  const base =
    process.env['AF_HOME'] ??
    (process.platform === 'win32'
      ? join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'af')
      : join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'af'));
  const cacheDir = process.env['AF_CACHE_DIR'] ?? join(base, 'cache');
  return {
    cacheDir,
    assetsDir: join(cacheDir, 'assets'),
    proxy: {
      mode: (process.env['AF_PROXY_MODE'] as AfConfig['proxy']['mode']) ?? 'auto',
      mixedPort: Number.parseInt(process.env['AF_PROXY_MIXED_PORT'] ?? '7890', 10),
      url: process.env['AF_PROXY_URL'] ?? undefined,
      // AF_PROXY_POOL="socks5://host:1080@TW,socks5://other:1080@JP"
      pool: (process.env['AF_PROXY_POOL'] ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const at = entry.lastIndexOf('@');
          const isRegion = at > 0 && /^[A-Za-z]{2}$/.test(entry.slice(at + 1));
          return isRegion
            ? { url: entry.slice(0, at), region: entry.slice(at + 1).toUpperCase() }
            : { url: entry };
        }),
    },
    robots: { policy: process.env['AF_ROBOTS'] === 'ignore' ? 'ignore' : 'obey' },
    searxng: { url: process.env['AF_SEARXNG_URL'] ?? '' },
    search: { backend: process.env['AF_SEARCH_BACKEND'] ?? 'auto' },
    defaults: {
      // by design: chars, not tokens. A token bound cannot be honoured without
      // naming a tokenizer, and estimates diverge most on exactly the CJK corpus
      // this tool targets — so the deterministic unit is the documented default.
      previewChars: Number.parseInt(process.env['AF_PREVIEW_CHARS'] ?? '6000', 10),
      deadlineMs: Number.parseInt(process.env['AF_DEADLINE_MS'] ?? '20000', 10),
      maxAssetBytes: Number.parseInt(process.env['AF_MAX_ASSET_BYTES'] ?? String(4 * 1024 * 1024), 10),
      minAssetPx: Number.parseInt(process.env['AF_MIN_ASSET_PX'] ?? '80', 10),
      // by design: one name for the per-host concurrency cap. It previously had
      // three across config, limiter and adaptor schema, so the loader and the
      // limiter read different keys and never saw each other's value.
      maxConcurrencyPerHost: Number.parseInt(process.env['AF_MAX_CONCURRENCY'] ?? '2', 10),
      htmlTtlSeconds: Number.parseInt(process.env['AF_HTML_TTL'] ?? '86400', 10),
      assetTtlSeconds: Number.parseInt(process.env['AF_ASSET_TTL'] ?? '604800', 10),
      /** Deduped results a channel must return before the chain short-circuits. */
      minResults: Number.parseInt(process.env['AF_MIN_RESULTS'] ?? '3', 10),
    },
  };
}

export function configPath(): string {
  const base =
    process.env['AF_HOME'] ??
    (process.platform === 'win32'
      ? join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'af')
      : join(process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'), 'af'));
  return join(base, 'config.json');
}

export async function loadConfig(): Promise<AfConfig> {
  const cfg = defaultConfig();
  try {
    const raw = await readFile(configPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<AfConfig>;
    return {
      cacheDir: parsed.cacheDir ?? cfg.cacheDir,
      assetsDir: parsed.assetsDir ?? join(parsed.cacheDir ?? cfg.cacheDir, 'assets'),
      proxy: { ...cfg.proxy, ...(parsed.proxy ?? {}), pool: parsed.proxy?.pool ?? cfg.proxy.pool },
      robots: { ...cfg.robots, ...(parsed.robots ?? {}) },
      searxng: { ...cfg.searxng, ...(parsed.searxng ?? {}) },
      search: { ...cfg.search, ...(parsed.search ?? {}) },
      defaults: { ...cfg.defaults, ...(parsed.defaults ?? {}) },
    };
  } catch {
    // Absent or unreadable config is not an error — defaults are complete.
    return cfg;
  }
}

export function fallbackTmpDir(): string {
  return join(tmpdir(), 'af');
}
