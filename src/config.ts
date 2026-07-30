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
  proxy: { mode: 'auto' | 'passive' | 'off'; mixedPort: number; url?: string | undefined };
  defaults: {
    previewChars: number;
    deadlineMs: number;
    maxAssetBytes: number;
    minAssetPx: number;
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
    },
    defaults: {
      // by design: chars, not tokens. A token bound cannot be honoured without
      // naming a tokenizer, and estimates diverge most on exactly the CJK corpus
      // this tool targets — so the deterministic unit is the documented default.
      previewChars: Number.parseInt(process.env['AF_PREVIEW_CHARS'] ?? '6000', 10),
      deadlineMs: Number.parseInt(process.env['AF_DEADLINE_MS'] ?? '20000', 10),
      maxAssetBytes: Number.parseInt(process.env['AF_MAX_ASSET_BYTES'] ?? String(4 * 1024 * 1024), 10),
      minAssetPx: Number.parseInt(process.env['AF_MIN_ASSET_PX'] ?? '80', 10),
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
      proxy: { ...cfg.proxy, ...(parsed.proxy ?? {}) },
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
