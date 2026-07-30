/**
 * Result merging.
 *
 * Two claims the original design made about this step were false and are corrected
 * here:
 *
 * 1. "We do not re-rank." An array has an order whether or not you choose one, and
 *    LLMs have a strong position bias, so an unspecified order IS a ranking — just
 *    an accidental one. This applies agreement-count fusion and says so.
 * 2. "Both channels found it, therefore it is corroborated." Only true across
 *    distinct indexes. A site-scoped Google query and a general Google query agree
 *    by construction, so `found_by` counts index FAMILIES, not channels.
 */
import { dedupUrl, indexFamily, isUnknownFamily } from './canonicalize.js';

export type ChannelStatus = 'ok' | 'degraded' | 'failed';

export interface RawResult {
  url: string;
  title: string;
  snippet: string;
  /** 1-based position within its channel. */
  rank: number;
  /** SearXNG's per-result engine when known; drives the index family. */
  engine?: string;
}

export interface ChannelReport {
  name: string;
  kind: string;
  status: ChannelStatus;
  /** Declaration order. The merge sort uses this, never completion order. */
  declarationIndex: number;
  tookMs: number;
  error: string | null;
  /** Engines SearXNG reported as unresponsive, so an empty channel is explicable. */
  unresponsiveEngines?: string[];
  results: RawResult[];
}

export interface MergedResult {
  url: string;
  dedup_url: string;
  title: string;
  snippet: string;
  /** Channel names that returned this URL. */
  found_by: string[];
  /** Distinct index families behind those channels. */
  index_families: string[];
  /**
   * Corroboration strength = number of DISTINCT families, excluding unknowns.
   * 1 means "one index says so", not "one channel says so".
   */
  corroboration: number;
  rank_by_channel: Record<string, number>;
}

export interface MergeOutput {
  merged: MergedResult[];
  channels: Array<Omit<ChannelReport, 'results'> & { result_count: number }>;
  note: string;
}

/**
 * Deterministic ordering.
 *
 * Sort key, in order:
 *   1. corroboration, descending
 *   2. the smallest DECLARATION INDEX among discovering channels, ascending
 *   3. that channel's own rank, ascending
 *   4. dedup url, lexicographic — a total order so the result is bit-stable
 *
 * by design: key 2 is declaration index, not "first channel to return it".
 * Channels run in parallel, so completion order varies between identical runs and
 * would make the stability requirement fail for reasons unrelated to merging.
 */
export function mergeResults(reports: ChannelReport[], limit?: number): MergeOutput {
  const byDedup = new Map<
    string,
    {
      url: string;
      title: string;
      snippet: string;
      found: Map<string, { rank: number; declIndex: number; family: string }>;
    }
  >();

  for (const rep of reports) {
    for (const r of rep.results) {
      const key = dedupUrl(r.url);
      const family = indexFamily(r.engine ?? (rep.kind === 'native' ? `native:${rep.name}` : rep.name));
      const existing = byDedup.get(key);
      if (existing) {
        // Keep the first non-empty title/snippet we saw, in declaration order.
        if (!existing.title && r.title) existing.title = r.title;
        if (!existing.snippet && r.snippet) existing.snippet = r.snippet;
        if (!existing.found.has(rep.name)) {
          existing.found.set(rep.name, { rank: r.rank, declIndex: rep.declarationIndex, family });
        }
      } else {
        byDedup.set(key, {
          url: r.url,
          title: r.title,
          snippet: r.snippet,
          found: new Map([[rep.name, { rank: r.rank, declIndex: rep.declarationIndex, family }]]),
        });
      }
    }
  }

  const merged: MergedResult[] = [...byDedup.entries()].map(([key, v]) => {
    const families = [...new Set([...v.found.values()].map((f) => f.family))].sort();
    const known = families.filter((f) => !isUnknownFamily(f));
    return {
      url: v.url,
      dedup_url: key,
      title: v.title,
      snippet: v.snippet,
      found_by: [...v.found.keys()].sort(),
      index_families: families,
      // Unknown families cannot be shown to be independent, so they contribute at
      // most the single vote they actually represent rather than inflating the count.
      corroboration: known.length > 0 ? known.length : 1,
      // by design: keys sorted. JSON.stringify preserves insertion order, so an
      // unsorted map made the serialised output depend on which channel returned
      // first — breaking the bit-stability guarantee this module claims.
      rank_by_channel: Object.fromEntries(
        [...v.found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([n, f]) => [n, f.rank]),
      ),
    };
  });

  const minDecl = (m: MergedResult): number =>
    Math.min(...Object.keys(m.rank_by_channel).map((n) => reports.find((r) => r.name === n)?.declarationIndex ?? 1e9));

  merged.sort((a, b) => {
    if (b.corroboration !== a.corroboration) return b.corroboration - a.corroboration;
    const da = minDecl(a);
    const db = minDecl(b);
    if (da !== db) return da - db;
    const ra = Math.min(...Object.values(a.rank_by_channel));
    const rb = Math.min(...Object.values(b.rank_by_channel));
    if (ra !== rb) return ra - rb;
    return a.dedup_url < b.dedup_url ? -1 : a.dedup_url > b.dedup_url ? 1 : 0;
  });

  return {
    merged: typeof limit === 'number' ? merged.slice(0, limit) : merged,
    channels: reports
      .slice()
      .sort((a, b) => a.declarationIndex - b.declarationIndex)
      .map(({ results, ...rest }) => ({ ...rest, result_count: results.length })),
    note:
      'merged[] applies agreement-count fusion over distinct index families; this IS a re-rank, chosen because it is deterministic and source-agnostic. Per-channel original ranks are preserved so the caller can ignore the fusion.',
  };
}
