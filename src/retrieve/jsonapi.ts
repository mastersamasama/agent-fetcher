/**
 * Runtime for `json_api` search channels.
 *
 * by design: the response is fetched through the SAME transport as everything else, so a
 * JSON endpoint gets the TLS fingerprint, the proxy, the rate limiter and the salvage
 * path that HTML pages get. Reaching for global fetch here would have been three lines
 * shorter and would have quietly bypassed every one of those.
 */
import { transportFetch } from '../transport/client.js';
import type { JsonApiChannel } from './registry.js';
import { expandQueryTemplate } from './registry.js';
import type { RawResult } from './merge.js';

/**
 * Walk a dotted path. Numeric segments index arrays.
 *
 * by design: returns undefined rather than throwing on any miss. An API that changed
 * shape must degrade this one channel, not take down a merge that has other channels
 * still reporting — the whole point of the multi-channel design.
 */
export function pluck(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(seg);
      if (!Number.isInteger(i)) return undefined;
      cur = cur[i];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * Fill `{field}` placeholders from a row.
 *
 * by design: an unknown field leaves the placeholder VISIBLE rather than substituting an
 * empty string. A silently blank segment produces a URL that looks valid and 404s, which
 * costs a request and reads as the site's fault; a literal `{repo_name}` in the output is
 * unmistakably a broken adaptor.
 */
export function fillTemplate(
  template: string,
  row: Record<string, unknown>,
  /**
   * Percent-encode each substituted value.
   *
   * by design: an explicit parameter rather than sniffing whether the template looks like
   * a URL. Measured on the OSSInsight collection list, whose names contain spaces:
   * unencoded, `urlTemplate` produced `.../collections/Static Site Generator` — an invalid
   * URL that every consumer treats as fetchable. Encoding a TITLE instead would be just as
   * wrong in the other direction, turning a readable name into `Static%20Site%20Generator`,
   * so the two call sites genuinely need different behaviour and the caller must say which.
   */
  encode = false,
): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key: string) => {
    const v = row[key];
    if (v === null || v === undefined) return whole;
    const s = String(v);
    // encodeURIComponent would also escape `/`, which breaks the common case of a template
    // interpolating an `owner/repo` path segment. Only characters that are illegal in a
    // path are escaped.
    return encode ? s.replace(/[\s?#[\]{}|\\^"'<>`%]/g, (c) => encodeURIComponent(c)) : s;
  });
}

/** Compact rendering used when the channel declares no snippetTemplate. */
function defaultSnippet(row: Record<string, unknown>, used: Set<string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (used.has(k)) continue;
    if (v === null || v === undefined || typeof v === 'object') continue;
    parts.push(`${k}=${String(v)}`);
    if (parts.length >= 8) break;
  }
  return parts.join(' ');
}

function fieldsIn(template: string): string[] {
  return [...template.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
}

export interface JsonApiOutcome {
  status: 'ok' | 'empty' | 'failed';
  results: RawResult[];
  error: string | null;
  /** The URL actually requested, so a failure can be reproduced by hand. */
  requestedUrl: string;
}

export async function jsonApiSearch(
  ch: JsonApiChannel,
  query: string,
  limit: number,
  timeoutMs: number,
): Promise<JsonApiOutcome> {
  const url = expandQueryTemplate(ch.url, query, { limit });
  const r = await transportFetch({ url, timeout: timeoutMs, includeRawHtml: true });
  const body = r.rawHtml ?? '';

  if (!body) {
    return { status: 'failed', results: [], error: r.error ?? `http_${r.statusCode ?? 0}_no_body`, requestedUrl: url };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { status: 'failed', results: [], error: 'not_json', requestedUrl: url };
  }

  // An error payload can arrive with a 2xx, and an API that answers 500 carrying a 404
  // message means "this endpoint does not exist" — measured on api.ossinsight.io. Neither
  // is an empty result set, and calling them empty would tell a caller the thing they
  // asked about does not exist.
  const message = pluck(parsed, 'message');
  if (typeof message === 'string' && message.length > 0) {
    return { status: 'failed', results: [], error: `api_message:${message.slice(0, 120)}`, requestedUrl: url };
  }

  const rows = pluck(parsed, ch.itemsPath);
  if (!Array.isArray(rows)) {
    return { status: 'failed', results: [], error: `itemsPath_missing:${ch.itemsPath}`, requestedUrl: url };
  }
  if (rows.length === 0) return { status: 'empty', results: [], error: null, requestedUrl: url };

  const used = new Set([...fieldsIn(ch.urlTemplate), ...fieldsIn(ch.titleTemplate)]);
  const results: RawResult[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const target = fillTemplate(ch.urlTemplate, row, true);
    // A row that could not produce a usable URL is skipped rather than emitted with a
    // broken one, since every consumer treats url as fetchable.
    if (/\{[A-Za-z_]/.test(target)) continue;
    results.push({
      url: target,
      title: fillTemplate(ch.titleTemplate, row),
      snippet: ch.snippetTemplate ? fillTemplate(ch.snippetTemplate, row) : defaultSnippet(row, used),
      engine: ch.name ?? 'json_api',
      rank: results.length + 1,
    });
    if (results.length >= limit) break;
  }
  return {
    status: results.length > 0 ? 'ok' : 'empty',
    results,
    error: null,
    requestedUrl: url,
  };
}
