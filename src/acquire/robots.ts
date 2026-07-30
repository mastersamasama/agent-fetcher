/**
 * robots.txt, per RFC 9309.
 *
 * by design: an unreachable robots.txt (5xx, timeout, connection failure) is
 * treated as a COMPLETE DISALLOW, which is what RFC 9309 section 2.3.1.4
 * specifies. The original design had it allow-and-continue; that is more
 * convenient but it made the compliance section's claim of full adherence false.
 * A convenient deviation dressed as compliance is worse than a documented
 * inconvenience, and `--ignore-robots` remains the explicit override.
 *
 * by design: we match our own product token, and the token we match is the token
 * we would send. Impersonating a browser at the TLS layer and then claiming a
 * custom token in robots matching would be self-contradictory, so the group we
 * honour is `*` unless a site addresses us specifically.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join as nodeJoin } from 'node:path';

export const PRODUCT_TOKEN = 'agent-fetcher';

export type RobotsDecision = 'allow' | 'deny' | 'unknown_unreachable' | 'not_checked';

export interface RobotsVerdict {
  decision: RobotsDecision;
  /** The rule that decided it, for provenance. */
  matched_rule: string | null;
  source: 'robots.txt' | 'status_4xx_unrestricted' | 'unreachable' | 'override' | 'not_fetched';
  /** Seconds. Feeds the per-host limiter as a floor when present. */
  crawl_delay: number | null;
  group: string | null;
}

interface Rule {
  type: 'allow' | 'disallow';
  path: string;
  /** Specificity for longest-match resolution. */
  length: number;
}

interface Group {
  agents: string[];
  rules: Rule[];
  crawlDelay: number | null;
}

/**
 * Parse robots.txt into agent groups.
 *
 * Consecutive `user-agent` lines share one group; any other directive closes the
 * agent list. Unknown directives are ignored rather than treated as errors, per
 * the RFC's forward-compatibility requirement.
 */
export function parseRobots(text: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let expectingAgents = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      if (!expectingAgents || !current) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
        expectingAgents = true;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    expectingAgents = false;

    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow means "allow everything" and carries no path.
      if (field === 'disallow' && value === '') continue;
      current.rules.push({ type: field, path: value, length: value.length });
    } else if (field === 'crawl-delay') {
      const n = Number.parseFloat(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
  }
  return groups;
}

/** Pick the group addressing us most specifically: exact token beats `*`. */
export function selectGroup(groups: Group[], token = PRODUCT_TOKEN): Group | null {
  const lower = token.toLowerCase();
  const exact = groups.find((g) => g.agents.includes(lower));
  if (exact) return exact;
  return groups.find((g) => g.agents.includes('*')) ?? null;
}

/**
 * RFC 9309 wildcard matching: `*` matches any run, `$` anchors the end.
 */
export function pathMatches(pattern: string, path: string): boolean {
  if (pattern === '') return false;
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg === '') continue;
    if (i === 0) {
      if (!path.startsWith(seg)) return false;
      pos = seg.length;
    } else {
      const at = path.indexOf(seg, pos);
      if (at < 0) return false;
      pos = at + seg.length;
    }
  }
  if (anchored) {
    const last = parts[parts.length - 1] ?? '';
    return last === '' ? pos === path.length : path.endsWith(last) && pos === path.length;
  }
  return true;
}

/**
 * Decide for one path against a parsed robots.txt.
 *
 * by design: longest match wins, and Allow wins an exact-length tie. That is the
 * RFC's rule and it is also the one that avoids surprising a site owner who wrote
 * a narrow Allow inside a broad Disallow.
 */
export function evaluate(text: string, path: string, token = PRODUCT_TOKEN): RobotsVerdict {
  const groups = parseRobots(text);
  const group = selectGroup(groups, token);
  if (!group) {
    return {
      decision: 'allow',
      matched_rule: null,
      source: 'robots.txt',
      crawl_delay: null,
      group: null,
    };
  }
  let best: Rule | null = null;
  for (const r of group.rules) {
    if (!pathMatches(r.path, path)) continue;
    if (!best || r.length > best.length || (r.length === best.length && r.type === 'allow')) {
      best = r;
    }
  }
  return {
    decision: best ? (best.type === 'allow' ? 'allow' : 'deny') : 'allow',
    matched_rule: best ? `${best.type}: ${best.path}` : null,
    source: 'robots.txt',
    crawl_delay: group.crawlDelay,
    group: group.agents.join(','),
  };
}

/** Map an HTTP status to the RFC's three regimes. */
export function verdictForStatus(status: number): RobotsVerdict | null {
  if (status >= 200 && status < 300) return null; // caller parses the body
  if (status >= 400 && status < 500) {
    return {
      decision: 'allow',
      matched_rule: null,
      source: 'status_4xx_unrestricted',
      crawl_delay: null,
      group: null,
    };
  }
  // 5xx and anything else: "unavailable" means complete disallow.
  return {
    decision: 'unknown_unreachable',
    matched_rule: null,
    source: 'unreachable',
    crawl_delay: null,
    group: null,
  };
}

export interface RobotsFetcher {
  (robotsUrl: string): Promise<{ status: number; body: string } | null>;
}

/**
 * Per-host cache so one document fetch plus N asset fetches do not each pull
 * robots.txt. Keyed by origin, not by full URL.
 */
export class RobotsService {
  private readonly cache = new Map<string, { verdict: RobotsVerdict; body: string | null; at: number }>();

  constructor(
    private readonly fetcher: RobotsFetcher,
    private readonly ttlSeconds = 3600,
    private readonly diskDir?: string,
  ) {}

  private diskPath(origin: string): string | null {
    if (!this.diskDir) return null;
    const key = createHash('sha1').update(origin).digest('hex').slice(0, 16);
    return nodeJoin(this.diskDir, key + '.json');
  }

  private async readDisk(origin: string): Promise<{ body: string | null; verdict: RobotsVerdict; at: number } | null> {
    const p = this.diskPath(origin);
    if (!p) return null;
    try {
      const e = JSON.parse(await readFile(p, 'utf8')) as { body: string | null; verdict: RobotsVerdict; at: number };
      if ((Date.now() - e.at) / 1000 > this.ttlSeconds) return null;
      return e;
    } catch {
      return null;
    }
  }

  private async writeDisk(origin: string, body: string | null, verdict: RobotsVerdict, at: number): Promise<void> {
    const p = this.diskPath(origin);
    if (!p) return;
    try {
      await mkdir(this.diskDir as string, { recursive: true });
      const tmp = p + '.' + String(process.pid) + '.tmp';
      await writeFile(tmp, JSON.stringify({ body, verdict, at }), 'utf8');
      await rename(tmp, p);
    } catch {
      /* a cache miss next time is the only cost */
    }
  }

  async check(targetUrl: string, opts?: { ignore?: boolean; token?: string }): Promise<RobotsVerdict> {
    if (opts?.ignore) {
      return { decision: 'allow', matched_rule: null, source: 'override', crawl_delay: null, group: null };
    }
    let u: URL;
    try {
      u = new URL(targetUrl);
    } catch {
      return { decision: 'allow', matched_rule: null, source: 'not_fetched', crawl_delay: null, group: null };
    }
    const origin = u.origin;
    const hit = this.cache.get(origin) ?? (await this.readDisk(origin));
    if (hit && (Date.now() - hit.at) / 1000 < this.ttlSeconds) {
      this.cache.set(origin, hit);
      return hit.body === null ? hit.verdict : evaluate(hit.body, u.pathname + u.search, opts?.token);
    }

    const now = Date.now();
    const res = await this.fetcher(`${origin}/robots.txt`);
    if (res === null) {
      const v = verdictForStatus(0)!;
      this.cache.set(origin, { verdict: v, body: null, at: now });
      await this.writeDisk(origin, null, v, now);
      return v;
    }
    const statusVerdict = verdictForStatus(res.status);
    if (statusVerdict) {
      this.cache.set(origin, { verdict: statusVerdict, body: null, at: now });
      await this.writeDisk(origin, null, statusVerdict, now);
      return statusVerdict;
    }
    const permissive: RobotsVerdict = { decision: 'allow', matched_rule: null, source: 'robots.txt', crawl_delay: null, group: null };
    this.cache.set(origin, { verdict: permissive, body: res.body, at: now });
    await this.writeDisk(origin, res.body, permissive, now);
    return evaluate(res.body, u.pathname + u.search, opts?.token);
  }
}
