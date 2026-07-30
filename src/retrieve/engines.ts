/**
 * Keyless search engines — no API key, no self-hosted service.
 *
 * Every selector here was derived from MEASUREMENT, not from documentation or guesswork
 * (spike/probe-engines.mjs, spike/probe-inner.mjs, 2026-07-30). What was measured:
 *
 *   engine       plain query        site: query        notes
 *   brave        200, 20 results    200, 20 results    site: works; rank 1 was the target
 *   ddg-lite     200, 10 results    202, EMPTY body    throttled on site:
 *   marginalia   200                200                independent index, tiny coverage
 *   mojeek       403                403                blocked outright
 *   startpage    empty              empty              Google proxy, refuses
 *   searx.be     empty              empty              public instance refuses (see the
 *                                                      dual-403 pitfall in the KB)
 *
 * Consequences baked into the defaults below: Brave is the only keyless engine whose
 * `site:` support survived measurement, so it owns source-scoped search; DDG owns plain
 * queries. They also sit on DIFFERENT indexes, which is what makes cross-engine
 * agreement a real signal rather than the tautology it would be across two Google
 * proxies.
 *
 * by design: Google and Bing have no HTTP engine here — over plain HTTP both refuse,
 * and the measurement above shows even a Google front end (Startpage) returns nothing.
 * They are reachable only through `browserEngineSearch`, deliberately, and never as a
 * default. What driving them through a real headed Chrome actually measured:
 *
 *   google  fresh profile  -> redirected to /sorry/index (automated-traffic block)
 *   google  warm profile   -> 5 correct results, but 123s
 *   bing    one run        -> 488 KB result page in 10s
 *   bing    another run    -> navigation timeout
 *
 * So it works sometimes, depending on how established the browser profile is, at
 * roughly twelve times the cost of a keyless engine, and it is flaky between runs. That
 * combination is why it is opt-in: a default has to be predictable, and this is not.
 */
import { parseHTML } from 'linkedom';
import type { RawResult, ChannelStatus } from './merge.js';

export type EngineId = 'brave' | 'ddg' | 'marginalia';

export interface EngineFetcher {
  (url: string): Promise<{ status: number; html: string } | null>;
}

export interface EngineOutput {
  results: RawResult[];
  status: ChannelStatus;
  error: string | null;
  /** Which index family answered — feeds cross-source corroboration. */
  engine: EngineId | string;
}

interface Node {
  getAttribute(n: string): string | null;
  querySelector(s: string): Node | null;
  querySelectorAll(s: string): Iterable<Node>;
  readonly textContent: string | null;
  readonly tagName: string;
  readonly parentElement: Node | null;
}

function clean(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

/** Engine hosts whose own links are navigation, not results. */
const ENGINE_HOSTS = /(^|\.)(brave\.com|duckduckgo\.com|marginalia\.nu|google\.[a-z.]+|bing\.com|mojeek\.com)$/i;

function isResultLink(href: string): boolean {
  try {
    const u = new URL(href);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return !ENGINE_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- brave

export const BRAVE_URL = (q: string): string => `https://search.brave.com/search?q=${encodeURIComponent(q)}`;

/**
 * Brave. Result blocks are `.snippet[data-type="web"]`; the primary anchor carries a
 * direct URL with no redirect wrapper.
 *
 * by design: the title is recovered by subtracting the site-name and URL breadcrumb
 * from the anchor's text rather than by a class selector. Brave's markup is Svelte-
 * compiled, so its class names carry build hashes (`svelte-14r20fy`) that change
 * between deploys — selecting on them would break silently on their next release.
 */
export async function braveSearch(query: string, limit: number, fetch: EngineFetcher): Promise<EngineOutput> {
  const res = await fetch(BRAVE_URL(query));
  if (res === null) return { results: [], status: 'failed', error: 'network_error', engine: 'brave' };
  if (res.status >= 400) return { results: [], status: 'failed', error: `http_${res.status}`, engine: 'brave' };

  const { document } = parseHTML(res.html);
  const blocks = [...(document.querySelectorAll('.snippet[data-type="web"]') as unknown as Iterable<Node>)];
  const fallback = blocks.length === 0 ? [...(document.querySelectorAll('div.snippet') as unknown as Iterable<Node>)] : blocks;

  const results: RawResult[] = [];
  for (const b of fallback) {
    const a = b.querySelector('a[href^="http"]');
    const href = a?.getAttribute('href') ?? '';
    if (!href || !isResultLink(href)) continue;

    const anchorText = clean(a?.textContent);
    const siteName = clean(b.querySelector('.site-name-content')?.textContent);
    const breadcrumb = clean(b.querySelector('cite')?.textContent);
    let title = anchorText;
    for (const noise of [siteName, breadcrumb]) {
      if (noise && title.startsWith(noise)) title = title.slice(noise.length).trim();
    }

    const blockText = clean(b.textContent);
    // Whatever follows the anchor text in the block is the description.
    const desc = anchorText && blockText.includes(anchorText)
      ? clean(blockText.slice(blockText.indexOf(anchorText) + anchorText.length))
      : blockText;

    results.push({
      url: href,
      title: title || anchorText,
      snippet: desc.slice(0, 500),
      rank: results.length + 1,
      engine: 'brave',
    });
    if (results.length >= limit) break;
  }
  return {
    results,
    status: results.length > 0 ? 'ok' : 'degraded',
    error: results.length > 0 ? null : 'no_snippets_matched',
    engine: 'brave',
  };
}

// ---------------------------------------------------------------- duckduckgo

export const DDG_URL = (q: string): string => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`;

/**
 * DuckDuckGo Lite. `a.result-link` holds the title, `td.result-snippet` the
 * description, and the href is a redirect whose real target sits in `uddg`.
 *
 * by design: measured to return an EMPTY 202 for `site:`-scoped queries, so callers
 * that need source scoping are routed to Brave instead of silently getting nothing.
 */
export async function ddgSearch(query: string, limit: number, fetch: EngineFetcher): Promise<EngineOutput> {
  const res = await fetch(DDG_URL(query));
  if (res === null) return { results: [], status: 'failed', error: 'network_error', engine: 'ddg' };
  if (res.status >= 400) return { results: [], status: 'failed', error: `http_${res.status}`, engine: 'ddg' };
  if (res.status === 202 || !res.html.trim()) {
    return { results: [], status: 'degraded', error: 'throttled_or_empty', engine: 'ddg' };
  }

  const { document } = parseHTML(res.html);
  const anchors = [...(document.querySelectorAll('a.result-link') as unknown as Iterable<Node>)];
  const snippets = [...(document.querySelectorAll('td.result-snippet') as unknown as Iterable<Node>)];

  const results: RawResult[] = [];
  for (const [i, a] of anchors.entries()) {
    const raw = a.getAttribute('href') ?? '';
    const target = unwrapDdgRedirect(raw);
    if (!target || !isResultLink(target)) continue;
    results.push({
      url: target,
      title: clean(a.textContent),
      snippet: clean(snippets[i]?.textContent).slice(0, 500),
      rank: results.length + 1,
      engine: 'ddg',
    });
    if (results.length >= limit) break;
  }
  return {
    results,
    status: results.length > 0 ? 'ok' : 'degraded',
    error: results.length > 0 ? null : 'no_results_matched',
    engine: 'ddg',
  };
}

/**
 * Bing wraps every result in `bing.com/ck/a?...&u=a1<base64url>`.
 *
 * by design: unwrapped rather than filtered out. The wrapper lives on the engine's own
 * host, so a naive "ignore engine-host links" rule discards every result — measured as
 * zero results from a page that had 488 KB of them.
 */
export function unwrapBingRedirect(href: string): string | null {
  try {
    const u = new URL(href, 'https://www.bing.com');
    if (!/(^|\.)bing\.com$/i.test(u.hostname)) return href;
    const raw = u.searchParams.get('u');
    if (!raw) return null;
    // The `a1` prefix marks base64url; strip it before decoding.
    const b64 = raw.startsWith('a1') ? raw.slice(2) : raw;
    const decoded = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** Every engine-specific redirect wrapper we know how to unwrap. */
export function unwrapRedirect(href: string, base?: string): string | null {
  if (/duckduckgo\.com\/l\//i.test(href)) return unwrapDdgRedirect(href);
  if (/bing\.com\/ck\/a/i.test(href)) return unwrapBingRedirect(href);
  if (/^\/url\?/.test(href) || /google\.[a-z.]+\/url\?/i.test(href)) {
    try {
      const u = new URL(href, base ?? 'https://www.google.com');
      return u.searchParams.get('q') ?? u.searchParams.get('url');
    } catch {
      return null;
    }
  }
  return href;
}

/** `//duckduckgo.com/l/?uddg=<encoded>&rut=...` -> the real target. */
export function unwrapDdgRedirect(href: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) return uddg;
    return u.hostname.endsWith('duckduckgo.com') ? null : u.toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- generic / browser

/**
 * Markup-agnostic extraction: every off-engine link plus the nearest block of prose.
 *
 * by design: deliberately structure-blind. Engines that must be driven through a
 * browser (Google, Bing) reshuffle their result markup constantly and obfuscate class
 * names, so any selector written against today's DOM is a maintenance liability. Link
 * plus surrounding text is the one thing that stays stable, and it is all a caller
 * actually needs from a search result.
 */
export function genericResultsFromHtml(html: string, limit: number, engine: string): RawResult[] {
  const { document } = parseHTML(html);
  const seen = new Set<string>();
  const results: RawResult[] = [];

  for (const a of document.querySelectorAll('a[href]') as unknown as Iterable<Node>) {
    const raw = a.getAttribute('href') ?? '';
    if (!raw) continue;
    // Unwrap the engine's own redirect first; skipping this drops every result on
    // engines that route clicks through their own host.
    const href = unwrapRedirect(raw) ?? '';
    if (!href || !isResultLink(href)) continue;
    const title = clean(a.textContent);
    // Navigation and icon links have no readable label; results do.
    if (title.length < 8) continue;
    const key = href.split('#')[0] ?? href;
    if (seen.has(key)) continue;

    // Walk up until a block carries enough prose to be a description.
    let desc = '';
    let n: Node | null = a.parentElement;
    for (let depth = 0; depth < 4 && n; depth++, n = n.parentElement) {
      const t = clean(n.textContent);
      if (t.length > title.length + 80) {
        desc = t.includes(title) ? clean(t.slice(t.indexOf(title) + title.length)) : t;
        break;
      }
    }

    seen.add(key);
    results.push({ url: key, title, snippet: desc.slice(0, 500), rank: results.length + 1, engine });
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * Google's automated-traffic block page.
 *
 * by design: detected so the failure names the real cause. Measured 2026-07-30: a real
 * headed Chrome driven by Patchright, navigating to google.com/search, is redirected to
 * /sorry/index — while the Google HOME page loads normally in the same session, and Bing
 * serves a full 488 KB result page. So this is Google refusing automated search, not a
 * defect in the browser stage, and reporting "no results" would misdescribe it.
 */
export function isGoogleBlockPage(finalUrl: string, html: string): boolean {
  return /\/sorry\/index/i.test(finalUrl) || /unusual traffic|异常流量|\/sorry\//i.test(html.slice(0, 4000));
}

/** Search pages for engines that only work when driven by a real browser. */
export const BROWSER_ENGINES: Record<string, (q: string) => string> = {
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}&num=20`,
  bing: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=20`,
  brave: (q) => BRAVE_URL(q),
  ddg: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
};

export interface BrowserEngineDeps {
  /** Supplied by the caller so this module never imports the browser stack. */
  fetchRendered(url: string): Promise<{ ok: boolean; html: string; error: string | null; finalUrl?: string }>;
}

/**
 * Drive a search page in a real browser and take link + title + description.
 *
 * COST AND POSTURE, both stated because they decide whether this should ever be a
 * default — it should not:
 *  - a browser cold start measured 8.5s on this machine, against roughly 300ms for a
 *    keyless HTTP engine
 *  - the browser stage is headed by necessity, so every search opens a VISIBLE window
 *    on someone's desktop
 *  - Google and Bing prohibit automated access in their terms. Choosing this path is a
 *    decision about a third party's rules that only a human can make, which is why it
 *    is reachable solely by naming the engine explicitly.
 */
export async function browserEngineSearch(
  engine: string,
  query: string,
  limit: number,
  deps: BrowserEngineDeps,
): Promise<EngineOutput> {
  const build = BROWSER_ENGINES[engine];
  if (!build) {
    return { results: [], status: 'failed', error: `unknown_browser_engine:${engine}`, engine: `browser:${engine}` };
  }
  const r = await deps.fetchRendered(build(query));
  if (!r.ok || !r.html) {
    return { results: [], status: 'failed', error: r.error ?? 'browser_failed', engine: `browser:${engine}` };
  }
  if (engine === 'google' && isGoogleBlockPage(r.finalUrl ?? '', r.html)) {
    return {
      results: [],
      status: 'failed',
      error: 'google_blocked_automated_traffic',
      engine: `browser:${engine}`,
    };
  }
  const results = genericResultsFromHtml(r.html, limit, engine).map((x) => ({ ...x, engine }));
  return {
    results,
    status: results.length > 0 ? 'ok' : 'degraded',
    error: results.length > 0 ? null : 'no_links_matched',
    engine: `browser:${engine}`,
  };
}

/**
 * Pick a keyless engine for a query.
 *
 * by design: a `site:`-scoped query goes to Brave because DDG was measured to return an
 * empty 202 for exactly that shape. Getting this backwards yields zero results with a
 * 200 status — a silent failure of the kind this project exists to remove.
 */
export function pickKeylessEngine(query: string): EngineId {
  return /\bsite:/i.test(query) ? 'brave' : 'ddg';
}
