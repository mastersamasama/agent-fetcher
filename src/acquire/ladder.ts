/**
 * Ladder memory: remember which stage worked for a host so the cheap stages are not
 * re-run from scratch on every invocation.
 *
 * Three hazards this design exists to avoid, each of which the obvious implementation
 * walks straight into:
 *
 *  1. POISONING WITHOUT DECAY. One transient WAF misfire writes "needs browser" and
 *     every later fetch pays for it forever. Worse, a site could induce that
 *     deliberately by serving a single challenge — turning our own cache into a cost
 *     amplifier. Hence a TTL, plus a confirmation counter before promotion and a
 *     probabilistic probe that keeps testing whether the cheap stage works again.
 *  2. REMEMBERING A GATED STAGE. If a fetch once succeeded at the stealth stage with
 *     an explicit authorisation flag, starting there on a later call that did NOT pass
 *     the flag would bypass the gate. Remembered stages are therefore CLAMPED to what
 *     the current invocation permits, and the clamp is recorded.
 *  3. TOO COARSE A KEY. Protection level varies per path (a search endpoint is not an
 *     article) and per exit (what worked from one address need not work from another),
 *     so the key carries a path class and an exit class rather than just the host.
 */
import { mkdir, readFile, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomInt } from 'node:crypto';
import type { StageClass } from '../store/cache.js';

export type { StageClass };

export const STAGE_ORDER: StageClass[] = ['http', 'browser', 'stealth'];

export function stageRank(s: StageClass): number {
  return STAGE_ORDER.indexOf(s);
}

/** Entries expire so a stale verdict cannot pin a host forever. */
export const LADDER_TTL_SECONDS = 6 * 3600;
/** Consecutive successes before a more expensive stage becomes the starting point. */
export const PROMOTE_AFTER = 2;
/** 1-in-N calls ignore the memory and probe the cheapest stage again. */
export const PROBE_ONE_IN = 8;

export interface LadderEntry {
  schema_version: 1;
  key: string;
  host: string;
  pathClass: string;
  exitClass: string;
  /** The most expensive stage that produced content. */
  bestStage: StageClass;
  /** Consecutive confirmations of bestStage. */
  confirmations: number;
  lastFailureReason: string | null;
  updatedAt: number;
  expiresAt: number;
}

/**
 * A coarse bucket for the path, so a `/search` page and an article do not share a
 * verdict while every article does not get its own entry either.
 */
export function pathClass(url: string): string {
  try {
    const p = new URL(url).pathname.toLowerCase();
    if (/\/(search|s|query|find)(\/|$|\?)/.test(p)) return 'search';
    if (/\/(login|signin|auth|account)(\/|$)/.test(p)) return 'auth';
    if (/\/(api|graphql)(\/|$)/.test(p)) return 'api';
    const depth = p.split('/').filter(Boolean).length;
    return depth <= 1 ? 'root' : 'article';
  } catch {
    return 'unknown';
  }
}

/** Exits are bucketed rather than identified, so the memory survives pool reordering. */
export function exitClass(exitId: string, hasProxy: boolean): string {
  return hasProxy ? `proxy:${exitId}` : 'direct';
}

export interface StartAdvice {
  stage: StageClass;
  reason: 'no_memory' | 'remembered' | 'probe' | 'clamped';
  /** Set when a remembered stage exceeded what this invocation permits. */
  clamped: boolean;
  rememberedStage: StageClass | null;
}

export class LadderMemory {
  constructor(
    private readonly dir: string,
    private readonly ttlSeconds = LADDER_TTL_SECONDS,
  ) {}

  private keyOf(host: string, pc: string, ec: string): string {
    return createHash('sha1').update(`${host} ${pc} ${ec}`).digest('hex').slice(0, 16);
  }

  private path(key: string): string {
    return join(this.dir, `${key}.json`);
  }

  async get(host: string, pc: string, ec: string): Promise<LadderEntry | null> {
    const key = this.keyOf(host, pc, ec);
    try {
      const e = JSON.parse(await readFile(this.path(key), 'utf8')) as LadderEntry;
      if (e.schema_version !== 1) return null;
      if (Date.now() > e.expiresAt) return null;
      return e;
    } catch {
      return null;
    }
  }

  private async put(e: LadderEntry): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const p = this.path(e.key);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(e), 'utf8');
    await rename(tmp, p);
  }

  /**
   * Where to start.
   *
   * @param maxStage the most expensive stage this invocation is permitted to use.
   *   A remembered stage above it is clamped rather than silently honoured.
   * @param probeRoll injectable for tests; production rolls a die.
   */
  async startStage(
    host: string,
    url: string,
    ec: string,
    maxStage: StageClass,
    probeRoll?: number,
  ): Promise<StartAdvice> {
    const pc = pathClass(url);
    const entry = await this.get(host, pc, ec);
    if (!entry) return { stage: 'http', reason: 'no_memory', clamped: false, rememberedStage: null };

    // Keep checking whether the cheap stage works again; a site that recovers must
    // not keep costing us the expensive path forever.
    const roll = probeRoll ?? randomInt(PROBE_ONE_IN);
    if (roll === 0 && entry.bestStage !== 'http') {
      return { stage: 'http', reason: 'probe', clamped: false, rememberedStage: entry.bestStage };
    }

    // Not yet confirmed enough times to trust as a starting point.
    if (entry.confirmations < PROMOTE_AFTER) {
      return { stage: 'http', reason: 'no_memory', clamped: false, rememberedStage: entry.bestStage };
    }

    if (stageRank(entry.bestStage) > stageRank(maxStage)) {
      return { stage: maxStage, reason: 'clamped', clamped: true, rememberedStage: entry.bestStage };
    }
    return { stage: entry.bestStage, reason: 'remembered', clamped: false, rememberedStage: entry.bestStage };
  }

  /** Record what actually happened. */
  async record(
    host: string,
    url: string,
    ec: string,
    outcome: { stage: StageClass; ok: boolean; reason?: string | null },
  ): Promise<void> {
    const pc = pathClass(url);
    const key = this.keyOf(host, pc, ec);
    const prev = await this.get(host, pc, ec);
    const now = Date.now();

    let bestStage: StageClass;
    let confirmations: number;
    if (!outcome.ok) {
      // A failure never promotes on its own; it only notes the reason.
      bestStage = prev?.bestStage ?? 'http';
      confirmations = prev?.confirmations ?? 0;
    } else if (prev && prev.bestStage === outcome.stage) {
      bestStage = outcome.stage;
      confirmations = Math.min(prev.confirmations + 1, 99);
    } else if (prev && stageRank(outcome.stage) < stageRank(prev.bestStage)) {
      // The cheap stage worked again — demote immediately rather than waiting for
      // confirmations, because staying expensive is the costly error.
      bestStage = outcome.stage;
      confirmations = PROMOTE_AFTER;
    } else {
      bestStage = outcome.stage;
      confirmations = 1;
    }

    await this.put({
      schema_version: 1,
      key,
      host,
      pathClass: pc,
      exitClass: ec,
      bestStage,
      confirmations,
      lastFailureReason: outcome.ok ? null : (outcome.reason ?? 'unknown'),
      updatedAt: now,
      expiresAt: now + this.ttlSeconds * 1000,
    });
  }

  /** Drop expired entries; called by `af cache gc`. */
  async gc(): Promise<{ removed: number; kept: number }> {
    let removed = 0;
    let kept = 0;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return { removed: 0, kept: 0 };
    }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const p = join(this.dir, n);
      try {
        const e = JSON.parse(await readFile(p, 'utf8')) as LadderEntry;
        if (Date.now() > e.expiresAt) {
          await unlink(p);
          removed++;
        } else {
          kept++;
        }
      } catch {
        await unlink(p).catch(() => {});
        removed++;
      }
    }
    return { removed, kept };
  }
}
