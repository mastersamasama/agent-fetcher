/**
 * `af cache path | gc`
 *
 * by design: `gc` sweeps every store the tool keeps — documents, assets, the rate
 * limiter, the robots cache and the ladder memory — and reports each separately.
 * A single "cleaned up" number hides the case that matters: a stale ladder entry
 * pinning a host to the expensive stage costs far more than a stale document, and the
 * operator needs to see which store was actually holding state.
 */
import { readdir, stat, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DocumentCache } from '../store/cache.js';
import { LadderMemory } from '../acquire/ladder.js';
import { EXIT } from '../contract/errors.js';
import { loadConfig } from '../config.js';

async function sweepByMtime(dir: string, ttlSeconds: number): Promise<{ removed: number; kept: number; bytesFreed: number }> {
  let removed = 0;
  let kept = 0;
  let bytesFreed = 0;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { removed, kept, bytesFreed };
  }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const p = join(dir, n);
    try {
      const s = await stat(p);
      if ((Date.now() - s.mtimeMs) / 1000 > ttlSeconds) {
        bytesFreed += s.size;
        await unlink(p);
        removed++;
      } else {
        kept++;
      }
    } catch {
      /* raced with another process */
    }
  }
  return { removed, kept, bytesFreed };
}

export async function runCache(sub: 'path' | 'gc', asJson: boolean): Promise<number> {
  const cfg = await loadConfig();

  if (sub === 'path') {
    const paths = {
      root: cfg.cacheDir,
      documents: join(cfg.cacheDir, 'docs'),
      assets: cfg.assetsDir,
      limiter: join(cfg.cacheDir, 'limiter'),
      robots: join(cfg.cacheDir, 'robots'),
      ladder: join(cfg.cacheDir, 'ladder'),
      sessions: join(cfg.cacheDir, 'sessions'),
      profiles: join(cfg.cacheDir, 'profiles'),
    };
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok: true, contract_version: 1, paths }, null, 2) + '\n');
    } else {
      for (const [k, v] of Object.entries(paths)) process.stdout.write(`${k.padEnd(10)} ${v}\n`);
    }
    return EXIT.OK;
  }

  await mkdir(cfg.cacheDir, { recursive: true });
  const docs = await new DocumentCache(join(cfg.cacheDir, 'docs'), cfg.defaults.htmlTtlSeconds).gc();
  const ladder = await new LadderMemory(join(cfg.cacheDir, 'ladder')).gc();
  const robots = await sweepByMtime(join(cfg.cacheDir, 'robots'), 3600);
  // Limiter state is tiny and self-healing (leases carry their own expiry), so only
  // long-abandoned host files are swept.
  const limiter = await sweepByMtime(join(cfg.cacheDir, 'limiter'), 7 * 86400);

  const report = {
    ok: true,
    contract_version: 1,
    swept: { documents: docs, ladder, robots, limiter },
    // by design: assets are NOT swept here. A previously emitted markdown may still
    // point at those files via file:// URIs, and silently deleting them would break
    // output an agent already produced. Assets expire only with their document.
    assets: { swept: false, reason: 'referenced by previously emitted file:// paths' },
  };
  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    for (const [k, v] of Object.entries(report.swept)) {
      const r = v as { removed: number; kept: number };
      process.stdout.write(`${k.padEnd(10)} removed=${r.removed} kept=${r.kept}\n`);
    }
    process.stdout.write('assets     not swept (still referenced by emitted file:// paths)\n');
  }
  return EXIT.OK;
}
