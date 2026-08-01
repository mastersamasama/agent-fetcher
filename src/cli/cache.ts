/**
 * `af cache path | set-path <dir> | gc`
 *
 * by design: `gc` sweeps every store the tool keeps — documents, assets, the rate
 * limiter, the robots cache and the ladder memory — and reports each separately.
 * A single "cleaned up" number hides the case that matters: a stale ladder entry
 * pinning a host to the expensive stage costs far more than a stale document, and the
 * operator needs to see which store was actually holding state.
 */
import { readdir, stat, unlink, mkdir, writeFile, readFile, rename, rm, cp } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { DocumentCache } from '../store/cache.js';
import { LadderMemory } from '../acquire/ladder.js';
import { EXIT, afError } from '../contract/errors.js';
import { loadConfig, configPath } from '../config.js';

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

/**
 * `af cache set-path <dir>` — relocate the cache root.
 *
 * by design: this writes config.json rather than telling the user to set AF_CACHE_DIR.
 * An environment variable only holds for the shell that exported it, so an agent spawned
 * from anywhere else silently reverts to the default and writes to a second location —
 * two caches, two session vaults, and a login that appears to vanish.
 *
 * by design: existing content is NOT moved unless asked. The cache root holds live
 * Chrome profiles that hold an exclusive lock, so a blind move can fail halfway and
 * leave a half-migrated vault; and the data is a cache, so losing it costs a refetch.
 * What is NOT a cache is `sessions/` — a login a human spent time on — so the report
 * names it explicitly instead of leaving the user to notice.
 */
export async function runCacheSetPath(dir: string, move: boolean, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const target = resolve(dir);
  const previous = cfg.cacheDir;

  if (target === previous) {
    process.stdout.write(
      JSON.stringify({ ok: true, contract_version: 1, cache_dir: target, changed: false }, null, 2) + '\n',
    );
    return EXIT.OK;
  }

  // Proven by writing, not by inspecting permissions: a directory can look writable and
  // fail on a redirected folder, a full disk, or a policy-controlled path.
  try {
    await mkdir(target, { recursive: true });
    const probe = join(target, `.af-write-probe-${process.pid}`);
    await writeFile(probe, 'ok', 'utf8');
    await rm(probe, { force: true });
  } catch (e) {
    process.stdout.write(
      JSON.stringify(
        afError('CONFIG_ERROR', `Cannot write to ${target}.`, { target, detail: String(e).slice(0, 200) }, {
          human: 'Pick a path this account can write to, or create it first.',
          agent: 'The cache directory was not changed. The previous location is still in effect.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.CONFIG_ERROR;
  }

  const moved: string[] = [];
  const moveFailed: Array<{ what: string; why: string }> = [];
  if (move) {
    // by design: `mihomo` is in this list even though every file in it is reproducible.
    // Its `config.yaml` is GENERATED FROM the subscription and therefore carries a
    // credential per node, so leaving it behind would strand proxy credentials at a path
    // the user believes they have vacated. `sessions/` (which holds the subscriptions
    // themselves, under `sessions/subscriptions/`) moves for the stronger reason that a
    // refetch cannot rebuild a human's login.
    for (const what of ['sessions', 'docs', 'ladder', 'robots', 'limiter', 'assets', 'profiles', 'mihomo']) {
      const from = join(previous, what);
      const to = join(target, what);
      try {
        await rename(from, to);
        moved.push(what);
      } catch (e) {
        const why = String(e);
        // A missing directory is not a failure — it just was never created.
        if (why.includes('ENOENT')) continue;
        if (why.includes('EXDEV')) {
          // rename() cannot cross a volume boundary, and crossing one is the NORMAL case
          // here: the reason to relocate a cache is usually to put it on another drive.
          // Measured going from C: to D: — every directory failed until this fallback
          // existed, so --move was broken for precisely its main use.
          //
          // by design: copy fully, THEN delete. The reverse order cannot be made safe —
          // an interrupted move would have destroyed the only copy of sessions/, which is
          // the one directory in here a refetch cannot rebuild.
          try {
            await cp(from, to, { recursive: true });
            await rm(from, { recursive: true, force: true });
            moved.push(what);
          } catch (e2) {
            moveFailed.push({ what, why: `copy across volumes failed: ${String(e2).slice(0, 140)}` });
          }
          continue;
        }
        moveFailed.push({ what, why: why.slice(0, 160) });
      }
    }
  }

  // Merge into the existing config so unrelated settings survive.
  const p = configPath();
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(await readFile(p, 'utf8')) as Record<string, unknown>;
  } catch {
    /* no config yet; defaults are complete */
  }
  await mkdir(dirname(p), { recursive: true });
  // assetsDir is dropped rather than rewritten: loadConfig derives it from cacheDir, so a
  // stale explicit value would keep assets pointing at the old root.
  delete existing['assetsDir'];
  await writeFile(p, JSON.stringify({ ...existing, cacheDir: target }, null, 2) + '\n', 'utf8');

  const report = {
    ok: true,
    contract_version: 1,
    cache_dir: target,
    previous,
    changed: true,
    config_file: p,
    moved_contents: move,
    moved,
    move_failed: moveFailed,
    // Said plainly: this is the one thing in there that a refetch cannot replace.
    note: move
      ? moveFailed.length > 0
        ? 'Some directories could not be moved. A running browser profile holding a lock is the usual cause; the report names the real error per directory.'
        : null
      : `Existing data stays at ${previous}. Stored logins live in ${join(previous, 'sessions')} — move them or re-run af login.`,
  };
  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(`cache dir  ${target}\nwas        ${previous}\nconfig     ${p}\n`);
    if (moved.length > 0) process.stdout.write(`moved      ${moved.join(', ')}\n`);
    for (const f of moveFailed) process.stdout.write(`FAILED     ${f.what}: ${f.why}\n`);
    if (report.note) process.stdout.write(`note       ${report.note}\n`);
  }
  return EXIT.OK;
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
