/**
 * Search channel implementations.
 *
 * Three SearXNG behaviours that each look like something else and must not be
 * conflated:
 *   1. the JSON format is DISABLED by default, and the API answers 403 — not a
 *      connection error — so a reachability probe reports healthy while every
 *      search fails
 *   2. SearXNG runs its own bot detection and refuses default HTTP-client user
 *      agents even with the rate limiter off, which is a DIFFERENT 403 with a
 *      completely different fix
 *   3. when an upstream throttles it, SearXNG suspends that engine and returns
 *      HTTP 200 with an empty array — which a calling model reads as "nothing
 *      exists" rather than "the channel was down"
 */
import { parseHTML } from 'linkedom';
import type { RawResult, ChannelReport, ChannelStatus } from './merge.js';
import { expandQueryTemplate, type NativeChannel, type SearchChannel } from './registry.js';

/**
 * SearXNG rejects generic client user agents, so we must present a browser-like
 * one to our OWN instance. Configurable because a hardened instance may differ.
 */
export const SEARXNG_UA =
  process.env['AF_SEARXNG_UA'] ??
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

export type SearxngFailure = 'not_configured' | 'formats_disabled' | 'botdetection_blocked' | 'unreachable' | 'bad_payload';

export interface SearxngProbe {
  ok: boolean;
  failure: SearxngFailure | null;
  detail: string;
  remediation: string | null;
}

interface SearxngPayload {
  results?: Array<{ url?: string; title?: string; content?: string; engine?: string; engines?: string[] }>;
  unresponsive_engines?: unknown[];
}

/**
 * Distinguish the two 403s by probing twice with different user agents.
 *
 * by design: a single probe cannot tell "json not in search.formats" from
 * "bot detection refused this client", and their fixes are unrelated — naming the
 * wrong one sends the operator to edit a setting that was never the problem.
 */
export async function probeSearxng(baseUrl: string | null, timeoutMs = 8000): Promise<SearxngProbe> {
  if (!baseUrl) {
    return {
      ok: false,
      failure: 'not_configured',
      detail: 'searxng.url is empty',
      remediation: 'Set AF_SEARXNG_URL (or searxng.url in config) to your self-hosted instance.',
    };
  }
  const url = `${baseUrl.replace(/\/$/, '')}/search?q=test&format=json`;
  const attempt = async (ua: string | null): Promise<{ status: number; body: string } | null> => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: ua ? { 'user-agent': ua } : {}, signal: ac.signal });
      return { status: res.status, body: (await res.text()).slice(0, 400) };
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  const asBrowser = await attempt(SEARXNG_UA);
  if (asBrowser === null) {
    return {
      ok: false,
      failure: 'unreachable',
      detail: `no response from ${url}`,
      remediation: 'Start the SearXNG container and confirm the port.',
    };
  }
  const asDefault = await attempt(null);

  if (asBrowser.status === 200) {
    // Usable. Still worth saying whether a generic client would be refused, because an
    // operator testing with curl will otherwise conclude the instance is broken while
    // af works fine — af sends a browser-like user agent for exactly this reason.
    const genericRefused = asDefault !== null && asDefault.status === 403;
    return {
      ok: true,
      failure: null,
      detail: genericRefused
        ? 'json format enabled; botdetection refuses generic clients, so curl will 403 where af does not'
        : 'json format enabled',
      remediation: null,
    };
  }
  if (asBrowser.status === 403 && asDefault?.status === 403) {
    // Both refused. Either json is absent from search.formats or the limiter is
    // rejecting everything; the former is far more common and is checked first.
    return {
      ok: false,
      failure: 'formats_disabled',
      detail: '403 for both browser and default user agents',
      remediation: "Add 'json' to search.formats in settings.yml, then restart SearXNG.",
    };
  }
  if (asBrowser.status === 403) {
    // Only the browser-like client is refused, which is the inverse of the usual
    // pattern — a hardened instance or a proxy filtering on user agent.
    return {
      ok: false,
      failure: 'botdetection_blocked',
      detail: '403 for the browser user agent while a generic client was not refused',
      remediation: 'The instance refuses our user agent specifically; override it with AF_SEARXNG_UA.',
    };
  }
  return {
    ok: false,
    failure: 'bad_payload',
    detail: `unexpected status ${asBrowser.status}`,
    remediation: 'Check the instance logs.',
  };
}

export interface SearxngQuery {
  baseUrl: string;
  query: string;
  /** SearXNG engine filter, e.g. `google`. Omitted => instance defaults. */
  engines?: string[];
  limit: number;
  timeoutMs: number;
}

export async function searxngSearch(q: SearxngQuery): Promise<{
  results: RawResult[];
  unresponsive: string[];
  status: ChannelStatus;
  error: string | null;
}> {
  const u = new URL(`${q.baseUrl.replace(/\/$/, '')}/search`);
  u.searchParams.set('q', q.query);
  u.searchParams.set('format', 'json');
  if (q.engines?.length) u.searchParams.set('engines', q.engines.join(','));

  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), q.timeoutMs);
  try {
    const res = await fetch(u, { headers: { 'user-agent': SEARXNG_UA }, signal: ac.signal });
    if (!res.ok) {
      return { results: [], unresponsive: [], status: 'failed', error: `http_${res.status}` };
    }
    const payload = (await res.json()) as SearxngPayload;
    const unresponsive = (payload.unresponsive_engines ?? []).map((e) =>
      Array.isArray(e) ? String(e[0]) : String(e),
    );
    const results: RawResult[] = (payload.results ?? [])
      .filter((r) => typeof r.url === 'string' && r.url.length > 0)
      .slice(0, q.limit)
      .map((r, i) => ({
        url: r.url!,
        title: r.title ?? '',
        snippet: r.content ?? '',
        rank: i + 1,
        engine: r.engine ?? r.engines?.[0],
      }));
    // An empty result set with suspended engines is DEGRADED, not "no matches".
    const status: ChannelStatus = results.length === 0 && unresponsive.length > 0 ? 'degraded' : 'ok';
    return { results, unresponsive, status, error: null };
  } catch (e) {
    const msg = String(e);
    return { results: [], unresponsive: [], status: 'failed', error: msg.includes('abort') ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(t);
  }
}

/** The slice of the DOM this module needs; the package does not pull in lib.dom. */
interface RowElement {
  querySelector(sel: string): RowElement | null;
  getAttribute(name: string): string | null;
  readonly textContent: string | null;
}

/** `sel` or `sel@attr`; an empty selector reads the row itself. */
function readField(row: RowElement, sel: string, baseUrl: string): string {
  const [rawSel, attr] = sel.split('@');
  const target = rawSel ? row.querySelector(rawSel) : row;
  if (!target) return '';
  if (attr) {
    const v = target.getAttribute(attr) ?? '';
    if (attr === 'href' || attr === 'src') {
      try {
        return new URL(v, baseUrl).toString();
      } catch {
        return v;
      }
    }
    return v;
  }
  return (target.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export interface NativeFetcher {
  (url: string): Promise<{ status: number; html: string } | null>;
}

/**
 * Scrape a site's own search page.
 *
 * Failure behaviour, spelled out because it is the branch adaptor authors hit:
 *   - itemSelector matches nothing  -> status `degraded`, zero results, named reason
 *   - urlSelector empty on a row    -> that row is dropped, others survive
 *   - titleSelector empty on a row  -> row kept with an empty title
 *   - snippetSelector absent        -> first 200 chars of the row's text
 */
export async function nativeSearch(
  ch: NativeChannel,
  query: string,
  limit: number,
  fetcher: NativeFetcher,
): Promise<{ results: RawResult[]; status: ChannelStatus; error: string | null }> {
  const url = expandQueryTemplate(ch.url, query, { limit });
  const res = await fetcher(url);
  if (res === null) return { results: [], status: 'failed', error: 'network_error' };
  if (res.status >= 400) return { results: [], status: 'failed', error: `http_${res.status}` };

  const base = ch.baseUrlForRelative ?? url;
  const { document } = parseHTML(res.html);
  const rows = [...document.querySelectorAll(ch.itemSelector)];
  if (rows.length === 0) {
    return { results: [], status: 'degraded', error: `item_selector_no_match:${ch.itemSelector}` };
  }

  const results: RawResult[] = [];
  let dropped = 0;
  for (const row of rows) {
    const el = row as unknown as RowElement;
    const href = readField(el, ch.urlSelector, base);
    if (!href) {
      dropped++;
      continue;
    }
    const title = readField(el, ch.titleSelector, base);
    const snippet = ch.snippetSelector
      ? readField(el, ch.snippetSelector, base)
      : (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    results.push({ url: href, title, snippet, rank: results.length + 1 });
    if (results.length >= limit) break;
  }
  return {
    results,
    status: results.length === 0 ? 'degraded' : 'ok',
    error: dropped > 0 ? `url_selector_missing_on_${dropped}_rows` : null,
  };
}

export function emptyReport(
  name: string,
  kind: SearchChannel['kind'],
  declarationIndex: number,
  status: ChannelStatus,
  error: string | null,
): ChannelReport {
  return { name, kind, status, declarationIndex, tookMs: 0, error, results: [] };
}
