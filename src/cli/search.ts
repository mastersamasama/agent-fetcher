/**
 * `af search <query>` — retrieve candidate URLs from one or more channels.
 *
 * by design: every title and snippet here is text a REMOTE SITE controls, and it
 * lands directly in an agent's context. The document path already confines page
 * text behind a nonce boundary; search must do the same or the injection defence
 * simply does not cover this route. So results carry their untrusted fields in a
 * dedicated sub-object (JSON) or inside the nonce block (markdown), never beside
 * control fields.
 */
import { join } from 'node:path';
import { transportFetch } from '../transport/client.js';
import { mergeResults, type ChannelReport, type RawResult } from '../retrieve/merge.js';
import { AdaptorRegistry, channelName, implicitAdaptor, type Adaptor, type SearchChannel } from '../retrieve/registry.js';
import { searxngSearch, nativeSearch, probeSearxng, emptyReport } from '../retrieve/channels.js';
import { jsonApiSearch } from '../retrieve/jsonapi.js';
import { buildRegistry } from '../retrieve/store.js';
import { SessionVault } from '../store/sessions.js';
import {
  braveSearch,
  ddgSearch,
  browserEngineSearch,
  pickKeylessEngine,
  BRAVE_URL,
  DDG_URL,
  type EngineOutput,
} from '../retrieve/engines.js';
import { BrowserSession, profileDir } from '../acquire/browser.js';
import { EXIT, afError } from '../contract/errors.js';
import { newNonce, sanitisePageString, CONTRACT_VERSION } from '../contract/output.js';
import { loadConfig } from '../config.js';

export interface SearchFlags {
  sources: string[];
  hybrid: boolean;
  limit: number;
  json: boolean;
  minResults?: number | undefined;
  /** Overrides config.search.backend for this call. */
  engine?: string | undefined;
}

/** Shared HTML fetcher for the keyless engines. */
const htmlFetcher = async (url: string): Promise<{ status: number; html: string } | null> => {
  try {
    const res = await transportFetch({ url, timeout: 20000, includeRawHtml: true });
    return { status: res.statusCode ?? (res.success ? 200 : 0), html: res.rawHtml ?? '' };
  } catch {
    return null;
  }
};

/**
 * Run a general (non-native) query on whichever backend is selected.
 *
 * by design: `auto` needs no external service. SearXNG wins when configured because a
 * self-hosted instance has no third-party terms to weigh and reaches far more indexes;
 * otherwise a keyless engine answers, chosen by query shape — Brave for `site:` because
 * DuckDuckGo was measured to return an empty 202 for that shape.
 */
export async function generalSearch(
  query: string,
  limit: number,
  backend: string,
  searxngUrl: string | null,
  cacheDir: string,
): Promise<EngineOutput> {
  const resolved =
    backend !== 'auto' ? backend : searxngUrl ? 'searxng' : pickKeylessEngine(query);

  if (resolved === 'searxng') {
    if (!searxngUrl) return { results: [], status: 'failed', error: 'searxng_not_configured', engine: 'searxng' };
    const r = await searxngSearch({ baseUrl: searxngUrl, query, limit, timeoutMs: 15000 });
    return { results: r.results, status: r.status, error: r.error, engine: 'searxng' };
  }
  if (resolved === 'brave' || resolved === 'ddg') {
    return keylessWithFailover(resolved, query, limit, backend === 'auto');
  }

  if (resolved.startsWith('browser:')) {
    const engine = resolved.slice('browser:'.length);
    const session = new BrowserSession({ userDataDir: profileDir(cacheDir, 1), timeoutMs: 45000 });
    try {
      return await browserEngineSearch(engine, query, limit, {
        fetchRendered: async (url) => {
          // by design: domcontentloaded, not networkidle. Measured: a search engine
          // holds long-lived connections open, so networkidle never fires and the
          // fetch burns the whole deadline — 135s and zero results on Google before
          // this was changed. The results are in the DOM long before the network
          // settles, and it never settles.
          const b = await session.fetch(url, 'domcontentloaded');
          return { ok: b.ok, html: b.html, error: b.error, finalUrl: b.finalUrl };
        },
      });
    } finally {
      await session.close();
    }
  }
  return { results: [], status: 'failed', error: `unknown_backend:${resolved}`, engine: resolved };
}

/**
 * Run a keyless engine, and fall back to the other one when the engine itself refuses.
 *
 * WHY: `pickKeylessEngine` sends `site:` queries to Brave and everything else to
 * DuckDuckGo, and with one engine per query a single 429 took out ALL general search —
 * which also takes out every `site_fallback` channel, which is the fallback the whole
 * adaptor design leans on. Found by tripping it: a run of verification queries earned an
 * http_429 from Brave and `af search` simply returned nothing, for a query DuckDuckGo
 * would have answered.
 *
 * by design: only ENGINE-LEVEL refusals fail over (429, 403, 5xx, transport errors). Zero
 * results is NOT a failure — if an engine genuinely has no match, asking a second one and
 * reporting whatever it says would quietly turn "nothing found" into a different engine's
 * unrelated guesses, and the caller could not tell which happened.
 *
 * by design: only when the backend was `auto`. Someone who named `--engine brave` asked
 * for Brave, and silently answering from DuckDuckGo would make the flag a suggestion.
 */
async function keylessWithFailover(
  first: 'brave' | 'ddg',
  query: string,
  limit: number,
  allowFailover: boolean,
): Promise<EngineOutput> {
  const run = (e: 'brave' | 'ddg'): Promise<EngineOutput> =>
    e === 'brave' ? braveSearch(query, limit, htmlFetcher) : ddgSearch(query, limit, htmlFetcher);

  const primary = await run(first);
  if (!allowFailover || primary.status !== 'failed') return primary;

  const other = first === 'brave' ? 'ddg' : 'brave';
  const backup = await run(other);
  if (backup.status === 'failed') {
    // Both refused: report the FIRST engine's error, because that is the one the routing
    // chose and the one an operator would investigate, and name both in the engine field
    // so the report does not look like a single-engine failure.
    return { ...primary, engine: `${first}+${other}(both_failed)` };
  }
  // The engine field records that a substitution happened. A caller comparing runs must be
  // able to see that the index family changed, since corroboration is counted per family.
  return { ...backup, engine: `${other}(failover_from_${first}:${primary.error ?? 'failed'})` };
}

/**
 * Cookies stored for any host this adaptor covers.
 *
 * by design: the FIRST host with a session wins rather than merging every host's jar.
 * Sending one site's credentials to another is the exact leak `cookiesForHost` exists to
 * prevent, and an adaptor listing several hosts is normally one service.
 */
async function sessionCookiesFor(adaptor: Adaptor, cacheDir: string): Promise<Record<string, string> | undefined> {
  const vault = new SessionVault(join(cacheDir, 'sessions'));
  for (const host of adaptor.hosts) {
    const stored = await vault.forHost(host);
    if (!stored) continue;
    const jar = SessionVault.cookiesForHost(stored, host);
    if (Object.keys(jar).length > 0) return jar;
  }
  return undefined;
}

/** Below this many deduped results a channel has not "produced results". */
export const DEFAULT_MIN_RESULTS = 3;

async function runChannel(
  adaptor: Adaptor,
  ch: SearchChannel,
  index: number,
  query: string,
  limit: number,
  searxngUrl: string | null,
  backend: string,
  cacheDir: string,
): Promise<ChannelReport> {
  const name = channelName(adaptor.id, ch, index);
  const t0 = Date.now();

  if (ch.kind === 'native') {
    if (ch.requiresSession) {
      // by design: degraded, not a hard failure — the chain should try the next
      // channel rather than failing the whole search over one gated endpoint.
      return emptyReport(name, ch.kind, index, 'degraded', 'requires_session');
    }
    const r = await nativeSearch(ch, query, limit, async (url) => {
      try {
        const res = await transportFetch({ url, timeout: 15000, includeRawHtml: true });
        return { status: res.statusCode ?? (res.success ? 200 : 0), html: res.rawHtml ?? '' };
      } catch {
        return null;
      }
    });
    return { name, kind: ch.kind, status: r.status, declarationIndex: index, tookMs: Date.now() - t0, error: r.error, results: r.results };
  }

  if (ch.kind === 'json_api') {
    // A stored session is APPLIED rather than merely required. Some endpoints work
    // anonymously until the site decides otherwise, so cookies are passed whenever they
    // exist and the channel is only refused when it says it cannot work without them.
    const cookies = await sessionCookiesFor(adaptor, cacheDir);
    if (ch.requiresSession && !cookies) {
      return emptyReport(name, ch.kind, index, 'degraded', 'requires_session: run af login for this host');
    }
    const r = await jsonApiSearch(ch, query, limit, 15000, cookies);
    return {
      name,
      kind: ch.kind,
      status: r.status === 'empty' ? 'ok' : r.status,
      declarationIndex: index,
      tookMs: Date.now() - t0,
      error: r.error,
      results: r.results,
    };
  }

  // A `searxng` channel names a specific SearXNG engine, so it genuinely requires one.
  if (ch.kind === 'searxng') {
    if (!searxngUrl) return emptyReport(name, ch.kind, index, 'failed', 'searxng_not_configured');
    const r = await searxngSearch({ baseUrl: searxngUrl, query, engines: [ch.engine], limit, timeoutMs: 15000 });
    return {
      name,
      kind: ch.kind,
      status: r.status,
      declarationIndex: index,
      tookMs: Date.now() - t0,
      error: r.error,
      ...(r.unresponsive.length ? { unresponsiveEngines: r.unresponsive } : {}),
      results: r.results,
    };
  }

  // site_fallback: an operator plus whichever general backend is available.
  const q = `${query} ${ch.operator ?? `site:${adaptor.hosts[0] ?? ''}`}`.trim();
  const r = await generalSearch(q, limit, backend, searxngUrl, cacheDir);
  return {
    name: `${name}[${r.engine}]`,
    kind: ch.kind,
    status: r.status,
    declarationIndex: index,
    tookMs: Date.now() - t0,
    error: r.error,
    results: r.results,
  };
}

function sanitiseResults(rs: RawResult[]): RawResult[] {
  return rs.map((r) => ({
    ...r,
    title: sanitisePageString(r.title, 300) ?? '',
    snippet: sanitisePageString(r.snippet, 500) ?? '',
  }));
}

export async function runSearch(query: string, flags: SearchFlags): Promise<number> {
  const cfg = await loadConfig();
  // buildRegistry, not `new AdaptorRegistry()`: the bare constructor sees only the
  // built-ins, so a user-added source would be silently unknown to `af search` — the one
  // command it exists for.
  const { registry } = await buildRegistry();
  const minResults = flags.minResults ?? DEFAULT_MIN_RESULTS;
  const searxngUrl = cfg.searxng.url || null;
  const backend = flags.engine ?? cfg.search.backend;

  // ---- delegate: hand the query back for the caller's own search tool ----
  //
  // by design: zero dependency and zero third-party terms to weigh. The caller of this
  // tool is normally an agent that already has a search capability, so the cheapest
  // correct answer is often to give it the exact query rather than fetch on its behalf.
  if (backend === 'delegate') {
    const queries = flags.sources.length === 0
      ? [{ source: '@general', query }]
      : flags.sources.map((label) => {
          const a = registry.byLabel(label);
          const host = a?.hosts[0] ?? label.replace(/^@/, '');
          return { source: label, query: `${query} site:${host}` };
        });
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          contract_version: CONTRACT_VERSION,
          mode: 'delegate',
          queries,
          urls: { brave: BRAVE_URL(queries[0]!.query), ddg: DDG_URL(queries[0]!.query) },
          note: 'No search was performed. Run these queries with your own search tool, then pass the URLs you choose to `af get`.',
        },
        null,
        2,
      ) + '\n',
    );
    return EXIT.OK;
  }

  // Build the channel list. Declaration order is the merge's tie-breaker, so it is
  // fixed here and never re-derived from completion order.
  const planned: Array<{ adaptor: Adaptor; ch: SearchChannel }> = [];
  if (flags.sources.length === 0) {
    // by design: a bare search is the general channel with NO site: operator.
    planned.push({
      adaptor: { schemaVersion: 1, id: 'general', label: '@general', hosts: [], source: 'implicit' },
      ch: { kind: 'site_fallback', name: 'general/web', operator: '' },
    });
  } else {
    for (const label of flags.sources) {
      let a = registry.byLabel(label);
      if (!a) {
        // by design: an unregistered label that LOOKS LIKE A HOSTNAME gets an implicit
        // adaptor whose only channel is a `site:` search. This is what makes `--source`
        // zero-configuration, and it was documented from the first version while the code
        // hard-failed instead — so the advertised "any host works without registering"
        // was reachable through `af get` and not through the one command it was for.
        //
        // by design: the hostname test is what keeps a TYPO an error. `--source @meitaun`
        // has no dot, so it is a mistyped label and still fails loudly; turning it into a
        // site: search for a host that does not exist would return zero results and look
        // like "this source has nothing", which is the wrong diagnosis entirely.
        const bare = label.replace(/^@/, '');
        if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(bare)) {
          a = implicitAdaptor(bare.toLowerCase());
        } else {
          process.stdout.write(
            JSON.stringify(
              afError(
                'CONFIG_ERROR',
                `No adaptor registered for ${label}, and it is not a hostname.`,
                { known: registry.all().map((x) => x.label) },
                {
                  // `@name` is PowerShell splatting; the shell eats the label before af
                  // sees it, and the query lands where the label should be.
                  human: `Run: af adaptor ls — or pass a hostname, which needs no registration.${label.startsWith('@') ? '' : ' If you are on PowerShell, quote the label: an unquoted @label is consumed by splatting.'}`,
                  agent:
                    'The label is neither a registered adaptor nor a hostname. evidence.known lists the registered labels; alternatively pass a bare hostname such as example.com and an implicit site:-scoped source is used.',
                },
              ),
              null,
              2,
            ) + '\n',
          );
          return EXIT.CONFIG_ERROR;
        }
      }
      for (const ch of a.search ?? [{ kind: 'site_fallback' as const }]) planned.push({ adaptor: a, ch });
    }
    if (flags.hybrid) {
      // The general channel is added exactly once, however many sources were named,
      // so a URL cannot be credited to it twice.
      planned.push({
        adaptor: { schemaVersion: 1, id: 'general', label: '@general', hosts: [], source: 'implicit' },
        ch: { kind: 'site_fallback', name: 'general/web', operator: '' },
      });
    }
  }

  const reports: ChannelReport[] = [];
  if (flags.hybrid || planned.length === 1) {
    // Parallel: hybrid explicitly overrides the short-circuit chain.
    const settled = await Promise.all(
      planned.map(({ adaptor, ch }, i) => runChannel(adaptor, ch, i, query, flags.limit, searxngUrl, backend, cfg.cacheDir)),
    );
    reports.push(...settled);
  } else {
    // Sequential with short-circuit: stop once a channel produced enough.
    for (const [i, { adaptor, ch }] of planned.entries()) {
      const rep = await runChannel(adaptor, ch, i, query, flags.limit, searxngUrl, backend, cfg.cacheDir);
      reports.push(rep);
      if (rep.status === 'ok' && rep.results.length >= minResults) break;
    }
  }

  for (const r of reports) r.results = sanitiseResults(r.results);
  const out = mergeResults(reports, flags.limit);

  const everythingFailed = reports.length > 0 && reports.every((r) => r.status === 'failed');
  if (everythingFailed && reports.some((r) => r.error === 'searxng_not_configured')) {
    const probe = await probeSearxng(searxngUrl);
    process.stdout.write(
      JSON.stringify(
        afError(
          'DEPENDENCY_DOWN',
          'No search backend is available.',
          { searxng: probe, channels: out.channels },
          {
            human: probe.remediation ?? 'Configure a SearXNG instance (AF_SEARXNG_URL).',
            agent:
              'af search requires a search backend; af get does not and is unaffected. This is a configuration state, not a transient failure.',
          },
        ),
        null,
        2,
      ) + '\n',
    );
    return EXIT.DEPENDENCY_DOWN;
  }

  // by design: EMPTY-BECAUSE-BLOCKED and EMPTY-BECAUSE-NOTHING-MATCHED get different exit
  // codes. This file's own contract says the exit code is the primary signal for an agent
  // caller and the body is secondary — but a keyless engine that rate-limited *this machine*
  // produced `ok: true`, exit 0 and `merged: []`, which reads as "the web has nothing on
  // this" and sends the caller off to rewrite a query that was never the problem. Measured:
  // one channel, `status: degraded, error: throttled_or_empty`, exit 0.
  //
  // A genuinely empty result from a channel that RAN stays exit 0 — "nothing matched" is a
  // real answer, and degrading it would teach callers to ignore code 19.
  const ranCleanly = out.channels.some((c) => c.status === 'ok');
  const unverified = out.merged.length === 0 && out.channels.length > 0 && !ranCleanly;

  const nonce = newNonce();
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          contract_version: CONTRACT_VERSION,
          query,
          content_nonce: nonce,
          channels: out.channels,
          // Control fields stay at this level; everything a remote site wrote sits
          // under `untrusted`.
          merged: out.merged.map((m) => ({
            url: m.url,
            dedup_url: m.dedup_url,
            found_by: m.found_by,
            index_families: m.index_families,
            corroboration: m.corroboration,
            rank_by_channel: m.rank_by_channel,
            untrusted: { title: m.title, snippet: m.snippet },
          })),
          note: out.note,
          // Named so a caller never has to re-derive it from the channel list: false means
          // no channel completed, so the empty result set says nothing about the query.
          verified: !unverified,
        },
        null,
        2,
      ) + '\n',
    );
    // Zero results from a channel that ran is a successful search that found nothing.
    return unverified ? EXIT.SOFT_DEGRADED : EXIT.OK;
  }

  const lines: string[] = [
    '---',
    `contract_version: ${CONTRACT_VERSION}`,
    'ok: true',
    `query: ${JSON.stringify(query)}`,
    `content_nonce: "${nonce}"`,
    `result_count: ${out.merged.length}`,
    `verified: ${!unverified}`,
    ...out.channels.map(
      (c) => `channel_${c.declarationIndex}: "${c.name} status=${c.status} n=${c.result_count}${c.error ? ` error=${c.error}` : ''}"`,
    ),
    '---',
    '',
    `---AF-CONTENT-BEGIN:${nonce}---`,
    ...out.merged.flatMap((m, i) => [
      `${i + 1}. ${m.title || '(no title)'}`,
      `   ${m.url}`,
      `   corroboration=${m.corroboration} found_by=${m.found_by.join(',')}`,
      m.snippet ? `   ${m.snippet}` : '',
      '',
    ]),
    `---AF-CONTENT-END:${nonce}---`,
    '',
  ];
  process.stdout.write(lines.filter((l) => l !== undefined).join('\n'));
  if (unverified) {
    process.stderr.write(
      'af: no channel completed — the empty result set does not mean nothing matched. Retry, or use --hybrid.\n',
    );
  }
  return unverified ? EXIT.SOFT_DEGRADED : EXIT.OK;
}
