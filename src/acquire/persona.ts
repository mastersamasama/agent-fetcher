/**
 * Persona: the atomic unit of identity.
 *
 * WHY THIS IS ONE OBJECT: a fetch identity is a tuple, and mixing components across
 * requests is itself the detection signal. Cloudflare and Akamai correlate
 * (JA4, User-Agent, header order) across IPs, so rotating the exit while keeping the
 * rest identical is MORE suspicious than not rotating at all — the same fingerprint
 * appearing from three addresses within seconds is a pattern nothing legitimate
 * produces.
 *
 * Two rules follow, and they are the whole point of the module:
 *  1. ANY axis movement mints a new persona. Not just transport — exit changes too.
 *  2. IP-bound cookies never survive a persona change. A clearance cookie is bound
 *     to the IP *and* the UA that solved the challenge, so replaying it under either
 *     change invalidates it and advertises the swap.
 */
import { createHash, randomInt } from 'node:crypto';

/** Fields we CHOOSE. Only meaningful at the HTTP stage. */
export interface DeclaredIdentity {
  /** httpcloak preset name, e.g. `chrome-143`. */
  tlsProfile: string;
  userAgent: string;
  acceptLanguage: string;
  timezone: string;
  /**
   * Client Hints, derived from the UA rather than picked independently.
   *
   * by design: a request claiming to be Chrome with absent or inconsistent
   * Sec-CH-UA headers is a first-order detection signal, so these are computed, never
   * configured.
   */
  clientHints: Record<string, string>;
}

/** Fields the BROWSER decides. We read and record them; overriding is what gets flagged. */
export interface ObservedIdentity {
  userAgent: string | null;
  viewport: { width: number; height: number } | null;
}

export interface ExitIdentity {
  /** Opaque label. `direct` when no proxy is configured. */
  id: string;
  /** Proxy URL, or null for a direct connection. */
  url: string | null;
  /**
   * Two-letter region for this exit, when the operator declared it.
   *
   * by design: locale and timezone are derived from this. Rotating from a Taiwan
   * exit to a Japan exit while still sending zh-TW and Asia/Taipei is a geo/locale
   * mismatch — a standard first-order check — so the "cheap" identity axis would
   * actively raise the score it exists to lower.
   */
  region: string | null;
}

export interface Persona {
  id: string;
  host: string;
  exit: ExitIdentity;
  declared: DeclaredIdentity;
  observed: ObservedIdentity;
  /** Cookie names that must be dropped on any persona change. */
  cookies: Record<string, string>;
  createdAt: number;
}

export const DIRECT_EXIT: ExitIdentity = { id: 'direct', url: null, region: null };

/**
 * Cookies bound to the IP and/or UA that obtained them.
 *
 * by design: these are dropped on ANY persona change while ordinary login cookies
 * survive — otherwise the session dimension would break every time the identity
 * axis moved, and rotating with a stale clearance is worse than not rotating.
 */
export const IDENTITY_BOUND_COOKIES = [/^cf_clearance$/i, /^__cf_bm$/i, /^__cflb$/i, /^incap_ses/i, /^visid_incap/i, /^_abck$/i, /^bm_sz$/i];

export function isIdentityBound(name: string): boolean {
  return IDENTITY_BOUND_COOKIES.some((re) => re.test(name));
}

/** Region-coherent locale and timezone. Falls back to a neutral pair when unknown. */
const REGION_LOCALE: Record<string, { lang: string; tz: string }> = {
  TW: { lang: 'zh-TW,zh;q=0.9,en;q=0.8', tz: 'Asia/Taipei' },
  CN: { lang: 'zh-CN,zh;q=0.9,en;q=0.8', tz: 'Asia/Shanghai' },
  HK: { lang: 'zh-HK,zh;q=0.9,en;q=0.8', tz: 'Asia/Hong_Kong' },
  JP: { lang: 'ja-JP,ja;q=0.9,en;q=0.8', tz: 'Asia/Tokyo' },
  KR: { lang: 'ko-KR,ko;q=0.9,en;q=0.8', tz: 'Asia/Seoul' },
  SG: { lang: 'en-SG,en;q=0.9', tz: 'Asia/Singapore' },
  US: { lang: 'en-US,en;q=0.9', tz: 'America/New_York' },
  GB: { lang: 'en-GB,en;q=0.9', tz: 'Europe/London' },
  DE: { lang: 'de-DE,de;q=0.9,en;q=0.8', tz: 'Europe/Berlin' },
};
const NEUTRAL = { lang: 'en-US,en;q=0.9', tz: 'UTC' };

/** Chrome UA strings paired with their httpcloak preset, so the two never disagree. */
const CHROME_BUILDS: Array<{ preset: string; major: number; ua: string }> = [
  {
    preset: 'chrome-143',
    major: 143,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  },
  {
    preset: 'chrome-142',
    major: 142,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  },
  {
    preset: 'chrome-141',
    major: 141,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  },
];

/** Derived from the UA, never chosen separately — inconsistency here is detectable. */
export function clientHintsFor(major: number, platform = '"Windows"'): Record<string, string> {
  const brands = `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="24"`;
  return {
    'sec-ch-ua': brands,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': platform,
    'sec-ch-ua-full-version-list': `"Chromium";v="${major}.0.0.0", "Google Chrome";v="${major}.0.0.0", "Not?A_Brand";v="24.0.0.0"`,
  };
}

export interface MintOptions {
  host: string;
  exit: ExitIdentity;
  /** Deterministic selection for tests. */
  buildIndex?: number;
  /** Cookies to carry over. Identity-bound entries are dropped regardless. */
  inheritCookies?: Record<string, string>;
}

export function mintPersona(opts: MintOptions): Persona {
  const build = CHROME_BUILDS[opts.buildIndex ?? randomInt(CHROME_BUILDS.length)] ?? CHROME_BUILDS[0]!;
  const locale = (opts.exit.region && REGION_LOCALE[opts.exit.region.toUpperCase()]) || NEUTRAL;

  const cookies: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.inheritCookies ?? {})) {
    if (!isIdentityBound(k)) cookies[k] = v;
  }

  const createdAt = Date.now();
  const id = createHash('sha1')
    .update([opts.host, opts.exit.id, build.preset, locale.tz, String(createdAt)].join(' '))
    .digest('hex')
    .slice(0, 12);

  return {
    id,
    host: opts.host,
    exit: opts.exit,
    declared: {
      tlsProfile: build.preset,
      userAgent: build.ua,
      acceptLanguage: locale.lang,
      timezone: locale.tz,
      clientHints: clientHintsFor(build.major),
    },
    observed: { userAgent: null, viewport: null },
    cookies,
    createdAt,
  };
}

/**
 * Move along either axis.
 *
 * by design: both axes mint. The original design only rebuilt on transport changes,
 * which meant an exit rotation carried the cookie jar across an IP change — exactly
 * the replay the persona rules forbid on the UA side.
 */
export function rotate(prev: Persona, next: { exit?: ExitIdentity; crossTransport?: boolean }): Persona {
  const exit = next.exit ?? prev.exit;
  return mintPersona({
    host: prev.host,
    exit,
    // Crossing to the browser stage means the browser picks the UA, so nothing from
    // the declared identity survives and the jar starts empty.
    ...(next.crossTransport ? {} : { inheritCookies: prev.cookies }),
  });
}

/** Headers for the HTTP stage. Client hints are included so the claim is consistent. */
export function headersFor(p: Persona): Record<string, string> {
  return {
    'user-agent': p.declared.userAgent,
    'accept-language': p.declared.acceptLanguage,
    ...p.declared.clientHints,
  };
}

/**
 * Exit pool.
 *
 * by design: rotation happens HERE, over a caller-supplied list of proxy URLs, rather
 * than by mutating a shared proxy daemon's selected node. Writing to a shared
 * controller changes the exit for everything else on the machine — a global side
 * effect the caller never asked for and cannot see.
 *
 * The honest limitation, stated because the architecture depends on it: with a single
 * exit the identity axis is one cell wide and the matrix degenerates to a single
 * column. Zero-cost exits are datacentre or heavily-shared residential addresses,
 * which is exactly the class that fails a challenge regardless of fingerprint — so
 * this axis only helps an operator who supplies several reputable exits.
 */
export class ExitPool {
  private readonly exits: ExitIdentity[];
  /** per (host, exitId) -> consecutive failures */
  private readonly burned = new Map<string, number>();

  constructor(urls: Array<string | { url: string; region?: string }> = []) {
    this.exits =
      urls.length === 0
        ? [DIRECT_EXIT]
        : urls.map((u, i) => {
            const url = typeof u === 'string' ? u : u.url;
            const region = typeof u === 'string' ? null : (u.region ?? null);
            return { id: `e${i}`, url, region };
          });
  }

  size(): number {
    return this.exits.length;
  }

  /** True when the axis cannot actually do anything, which the caller must record. */
  degenerate(): boolean {
    return this.exits.length < 2;
  }

  private key(host: string, exitId: string): string {
    return `${host} ${exitId}`;
  }

  /** Least-failed exit for this host; ties resolve by declaration order. */
  best(host: string): ExitIdentity {
    let pick = this.exits[0]!;
    let pickScore = this.burned.get(this.key(host, pick.id)) ?? 0;
    for (const e of this.exits.slice(1)) {
      const score = this.burned.get(this.key(host, e.id)) ?? 0;
      if (score < pickScore) {
        pick = e;
        pickScore = score;
      }
    }
    return pick;
  }

  /** Next unused exit for this host, or null when the axis is exhausted. */
  next(host: string, used: Set<string>): ExitIdentity | null {
    const candidates = this.exits
      .filter((e) => !used.has(e.id))
      .sort((a, b) => (this.burned.get(this.key(host, a.id)) ?? 0) - (this.burned.get(this.key(host, b.id)) ?? 0));
    return candidates[0] ?? null;
  }

  markBlocked(host: string, exitId: string): void {
    const k = this.key(host, exitId);
    this.burned.set(k, (this.burned.get(k) ?? 0) + 1);
  }

  markOk(host: string, exitId: string): void {
    this.burned.delete(this.key(host, exitId));
  }

  snapshot(): Array<{ id: string; region: string | null; hasProxy: boolean }> {
    return this.exits.map((e) => ({ id: e.id, region: e.region, hasProxy: e.url !== null }));
  }
}
