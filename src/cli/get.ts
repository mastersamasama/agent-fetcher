/**
 * `af get <url>` — acquire one document.
 *
 * Stream discipline (hard rule): stdout carries only the payload, stderr only
 * diagnostics. An agent parses stdout and never has to filter log noise out of it.
 *
 * Pipeline order and why:
 *   robots -> limiter -> cache -> acquire(matrix) -> classify -> assets -> render
 * robots first because a disallowed fetch must not consume a rate-limit slot; the
 * limiter before the cache because a cache hit never reaches the network and releases
 * its slot immediately.
 *
 * The acquisition matrix itself lives in acquire/orchestrate.ts — this file owns the
 * contract, not the ladder.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { transportFetch, transportFetchBinary } from '../transport/client.js';
import { downloadAssets } from '../transform/download.js';
import { countsOf, docId, type AssetManifest } from '../transform/assets.js';
import { rankForCrawl } from '../transform/links.js';
import { detectStructured, renderStructured } from '../transform/structured.js';
import { needsBinaryFetch, isMediaUrl, mediaCapability } from '../read/index.js';
import { buildRegistry } from '../retrieve/store.js';
import { declaredCharset, suspectsLegacyMisdecode, mojibakeRatio } from '../transform/charset.js';
import { acquire } from '../acquire/orchestrate.js';
import { ExitPool } from '../acquire/persona.js';
import { resolveProxy } from '../acquire/localproxy.js';
import { BrowserSession, profileDir } from '../acquire/browser.js';
import { LadderMemory, type StageClass } from '../acquire/ladder.js';
import { RobotsService, type RobotsVerdict } from '../acquire/robots.js';
import { HostLimiter, DEFAULT_POLICY } from '../acquire/limiter.js';
import { DocumentCache, ANONYMOUS } from '../store/cache.js';
import type { ExtractOutcome } from '../transform/extract.js';

/**
 * What a cache entry holds.
 *
 * `outcome` is optional so entries written before extraction was cached still serve —
 * they re-extract, which is exactly the old behaviour, rather than forcing a refetch.
 */
interface CachedPage {
  html: string;
  finalUrl: string;
  status: number | null;
  outcome?: ExtractOutcome | null;
}
import { SessionVault } from '../store/sessions.js';
import { EXIT, afError, type ExitName } from '../contract/errors.js';
import {
  CONTRACT_VERSION,
  newNonce,
  renderMarkdown,
  sanitisePageString,
  contentCollidesWithMarker,
  type AfSuccess,
} from '../contract/output.js';
import { loadConfig } from '../config.js';
import type { Classification } from '../acquire/detect.js';

export interface GetFlags {
  json: boolean;
  full: boolean;
  images: 'caption' | 'path';
  maxChars?: number | undefined;
  proxy?: string | undefined;
  deadlineMs?: number | undefined;
  cache: 'use' | 'refresh' | 'off';
  maxAgeSeconds?: number | undefined;
  ignoreRobots: boolean;
  /** One compact JSON object per line. Implies --json. */
  jsonl: boolean;
  /** How many ranked links to emit. 0 omits the list but keeps the total. */
  linkLimit: number;
  /** Preferred subtitle languages for the media reader, most wanted first. */
  langs?: string[] | undefined;
  /** 0 disables the comment fetch, which is the slowest part of a media read. */
  maxComments?: number | undefined;
  sessionId?: string | undefined;
  /** Ceiling on the transport axis. `http` pins the cheap stage. */
  stage: 'auto' | 'http' | 'browser' | 'stealth';
  /** Gate for the stealth stage. Never inferred — attempting a challenge is a human call. */
  allowChallenge: boolean;
  /**
   * Emit the SERVED BODY verbatim instead of extracted content.
   *
   * WHY THIS EXISTS, when `--raw` was deliberately withheld for years for lack of defined
   * semantics: adaptor authoring needs it, and two independent first-time authors hit the
   * same wall. Writing a `native` channel means matching CSS selectors against markup that
   * no af output shows; and the highest-signal way to find a site's search backend is to
   * look at what its own search page calls — measured on dev.to, whose `/search` page
   * embeds a public Algolia key that reaches a full-text index of 3,875 hits for a query
   * where the documented REST endpoint is far weaker. Neither is reachable through
   * extracted prose, so both authors had to guess.
   *
   * The semantics that were missing are now exactly pinned: raw is the body as served,
   * after the same robots check, proxy, rate limiter and transport ladder as any other
   * read. It changes what is PRINTED, never what is FETCHED — so it cannot become a way to
   * slip past a policy the normal path would have honoured.
   */
  raw: boolean;
}

/** Conservative canonicalisation for identity: never merges distinct resources. */
export function canonicaliseForFetch(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    const drop = [/^utm_/i, /^fbclid$/i, /^gclid$/i];
    const keep: [string, string][] = [];
    for (const [k, v] of u.searchParams.entries()) if (!drop.some((re) => re.test(k))) keep.push([k, v]);
    u.search = '';
    for (const [k, v] of keep) u.searchParams.append(k, v);
    // by design: the mobile subdomain and the trailing slash are PRESERVED here.
    // They routinely address different content, so folding them (which is correct
    // for de-duplicating search results) would make the cache serve the wrong page.
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Is this a PDF whose text we could not recover?
 *
 * by design: BOTH the format signal and the emptiness are required. If a PDF ever does
 * yield real text — a better upstream, a different file — this must not reject it, so the
 * test is "we got a PDF and got nothing from it", never "the URL ends in .pdf".
 *
 * The page-marker strip is what makes the emptiness check honest: upstream emits
 * `-- 1 of 15 --` per page, so a 293-character response that contains no words at all
 * would otherwise look like recovered content.
 */
export function isUnreadablePdf(url: string, extractionMethod: string | null, extractedText: string): boolean {
  // `/pdf/<id>` is included because arxiv — the single most common PDF an agent doing
  // research will hit — serves papers at arxiv.org/pdf/1706.03762 with no extension at
  // all, so an extension-only test misses the main case.
  const looksPdf =
    extractionMethod === 'pdf-parse' || /\.pdf(?:$|[?#])/i.test(url) || /\/pdf\/[\w.-]+$/i.test(new URL(url).pathname);
  if (!looksPdf) return false;
  const withoutPageMarkers = extractedText.replace(/--\s*\d+\s*of\s*\d+\s*--/g, '').replace(/\s+/g, '').trim();
  return withoutPageMarkers.length < 200;
}

/**
 * Default budget for a media read.
 *
 * by design: three minutes, against 20 seconds for HTTP. yt-dlp spawns a Python process,
 * negotiates with the site, downloads every requested subtitle track and then pages through
 * comments; on a real bilibili video that is well over a minute before anything is written.
 * Sharing the HTTP deadline made every media read fail with an error that named the tool.
 */
export const MEDIA_DEADLINE_MS = 180_000;

export function truncateAtBlock(md: string, limit: number): { text: string; dropped: number } {
  if (md.length <= limit) return { text: md, dropped: 0 };
  // Cut on a blank line so fenced code and table rows are never split.
  const blocks = md.split(/\n{2,}/);
  const head: string[] = [];
  let used = 0;
  for (const b of blocks) {
    if (used + b.length > limit && head.length > 0) break;
    head.push(b);
    used += b.length + 2;
  }
  const text = head.join('\n\n');
  return { text, dropped: md.length - text.length };
}

/**
 * Emit one result object.
 *
 * by design: `--jsonl` exists because batch mode writes one object PER URL, and with
 * pretty-printing that is several concatenated multi-line JSON documents, which cannot be
 * read without a streaming parser or counting braces. The primary consumer of this tool is
 * a program, and the recommended way to fetch several URLs is one batched invocation — so
 * the recommended path must not be the hardest one to parse. One compact object per line
 * makes the single and the batch case the same line loop.
 */
function emit(obj: unknown, jsonl = false): void {
  process.stdout.write(jsonl ? JSON.stringify(obj) + '\n' : JSON.stringify(obj, null, 2) + '\n');
}

/** Map a classification onto the failure contract. */
function failureFor(c: Classification, url: string, extraEvidence: Record<string, unknown>) {
  switch (c.kind) {
    case 'challenge':
      return afError(
        'BLOCKED',
        `Anti-bot challenge detected (${c.vendor}).`,
        { challenge_vendor: c.vendor, challenge_evidence: c.evidence, ...extraEvidence },
        {
          human: `Open ${url} in a browser to see the challenge.`,
          agent:
            'A challenge page was served, not the article. Authentication does not resolve this — challenges are independent of login state. Pass rate on managed challenges is dominated by exit-IP reputation rather than browser fingerprint, so a different exit is the variable that matters.',
        },
      );
    case 'auth_required':
      return afError(
        'AUTH_REQUIRED',
        'Response matches login-wall signals and carries no article body.',
        { detectors: c.detectors, ...extraEvidence },
        {
          human: `A human must sign in first: af login ${url} --i-am-a-human`,
          agent:
            'The body was NOT returned because it is a login page. A human must establish a session before this URL can be fetched. Retrying without one produces the same result.',
        },
      );
    case 'client_rendered':
      return afError(
        'EXTRACTION_EMPTY',
        'The served HTML assembles its body with JavaScript, so no article was present to extract.',
        { detectors: c.detectors, ...extraEvidence },
        {
          human: 'Retry with a browser-capable stage; this page is not asking you to sign in.',
          agent:
            'This is a CAPABILITY gap, not an access one. Do NOT call af login and do NOT report this as requiring credentials — the page may well be public. Retry once with the browser stage permitted; if that also yields no body, the ladder is exhausted.',
        },
      );
    case 'empty':
      return afError('EXTRACTION_EMPTY', 'No extractor recovered an article body.', extraEvidence, {
        human: 'Inspect the page; it is probably client-rendered.',
        agent:
          'No article was present in any response obtained. If the transport axis was pinned to http, one retry with a browser-capable stage is worth attempting; otherwise the ladder is already exhausted.',
      });
    default:
      return null;
  }
}

export async function runGet(url: string, flags: GetFlags, shared?: BrowserSession): Promise<number> {
  // Bound once so no call site can forget the flag and silently emit the wrong shape.
  const emitFlagged = (obj: unknown): void => emit(obj, flags.jsonl);
  const cfg = await loadConfig();
  const started = Date.now();
  const canonical = canonicaliseForFetch(url);
  const id = docId(canonical);
  const deadline = flags.deadlineMs ?? cfg.defaults.deadlineMs;
  const sessionKey = flags.sessionId ?? ANONYMOUS;

  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    emitFlagged(
      afError('USAGE_ERROR', 'Not a valid absolute URL.', { url }, {
        human: 'Pass an absolute http(s) URL.',
        agent: 'The argument was not parseable as a URL; no request was attempted.',
      }),
    );
    return EXIT.USAGE_ERROR;
  }

  // ---- robots -------------------------------------------------------------
  // by design: fetched over the cheap stage with the current exit, so "disallowed"
  // stays distinguishable from "blocked" without pulling robots.txt through a browser.
  const robots = new RobotsService(async (robotsUrl) => {
    try {
      const r = await transportFetch({
        url: robotsUrl,
        timeout: Math.min(8000, deadline),
        includeRawHtml: true,
        ...(flags.proxy ? { proxy: flags.proxy } : {}),
      });
      return { status: r.statusCode ?? (r.success ? 200 : 0), body: r.rawHtml ?? '' };
    } catch {
      return null;
    }
  }, 3600, join(cfg.cacheDir, 'robots'));

  let robotsVerdict: RobotsVerdict = {
    decision: 'not_checked',
    matched_rule: null,
    source: 'not_fetched',
    crawl_delay: null,
    group: null,
  };
  try {
    // The flag wins over the configured default; the default exists so an operator who
    // has already made the call once does not restate it per invocation.
    const ignoreRobots = flags.ignoreRobots || cfg.robots.policy === 'ignore';
    robotsVerdict = await robots.check(url, { ignore: ignoreRobots });
  } catch {
    /* leave as not_checked */
  }
  if (robotsVerdict.decision === 'deny' || robotsVerdict.decision === 'unknown_unreachable') {
    emitFlagged(
      afError(
        'ROBOTS_DISALLOWED',
        robotsVerdict.decision === 'deny'
          ? 'robots.txt disallows this path.'
          : 'robots.txt was unreachable, which RFC 9309 treats as a complete disallow.',
        { robots: robotsVerdict },
        {
          human: 'Pass --ignore-robots if you have authorisation for this content.',
          agent:
            'The site machine-readable policy forbids this path (or could not be read, which the standard treats the same way). This is a policy decision, not a transient failure; retrying unchanged will not help.',
        },
      ),
    );
    return EXIT.ROBOTS_DISALLOWED;
  }

  // ---- limiter ------------------------------------------------------------
  const policy = {
    ...DEFAULT_POLICY,
    maxConcurrency: cfg.defaults.maxConcurrencyPerHost,
    // A Crawl-delay directive becomes a rate floor rather than being ignored.
    ...(robotsVerdict.crawl_delay && robotsVerdict.crawl_delay > 0
      ? { rps: Math.min(DEFAULT_POLICY.rps, 1 / robotsVerdict.crawl_delay) }
      : {}),
  };
  const limiter = new HostLimiter(join(cfg.cacheDir, 'limiter'), policy);
  // Resolved before the reader branch as well as the ladder: a document behind a
  // geo-restriction needs the same exit an article would.
  const resolvedProxyForReader = await resolveProxy({
    mode: cfg.proxy.mode,
    mixedPort: cfg.proxy.mixedPort,
    explicit: flags.proxy,
  });

  const slot = await limiter.acquire(host, Math.min(deadline, 10_000), deadline + 5000);
  if (!slot.ok) {
    emitFlagged(
      afError(
        'RATE_LIMITED',
        `Local rate limiter refused (${slot.reason}).`,
        { reason: slot.reason, retry_after: slot.retryAfterSeconds, attempts_made: 0, policy },
        {
          human: `Wait ${slot.retryAfterSeconds}s, or lower concurrency.`,
          agent: `This limit is enforced locally across af processes, not by the site. retry_after is ${slot.retryAfterSeconds}s. No request reached the network.`,
        },
      ),
    );
    return EXIT.RATE_LIMITED;
  }

  // ---- reader layer ------------------------------------------------------
  //
  // by design: BEFORE the cache and the acquisition ladder. Those two exist to obtain and
  // re-obtain HTML; a PDF has no client-rendered variant to escalate to and a YouTube page
  // has no article, so putting a document through the ladder spends the browser and stealth
  // stages to arrive at the same bytes. Measured before this branch existed: a PDF fetch
  // opened a real Chrome window on the way to failing.
  //
  // by design: the format is decided from the URL here, not from the bytes, because the
  // TEXT transport corrupts a binary body irreversibly — there is no recovering it after
  // the fact, so the choice has to be made before the request.
  // Media detection: the adaptor's declaration wins, then yt-dlp's own extractor table.
  // The well-known-host shortcut only avoids a subprocess on a cold cache — it is not the
  // authority, because a hostname list says no to the ~1750 sites yt-dlp already knows.
  const adaptorForUrl = (await buildRegistry()).registry.forUrl(url);
  const media = isMediaUrl(url)
    ? { isMedia: true, via: 'cache' as const, extractor: null }
    : await mediaCapability(url, { cacheDir: cfg.cacheDir, adaptorDeclares: adaptorForUrl.reads?.media });

  const isMediaUrlFinal = media.isMedia;
  if (needsBinaryFetch(url) || media.isMedia) {
    // A PDF behind a login is as common as an article behind one, so the stored session
    // is applied here too rather than only on the HTML path.
    let readerCookies: Record<string, string> | undefined;
    if (flags.sessionId) {
      const stored = await new SessionVault(join(cfg.cacheDir, 'sessions')).load(flags.sessionId);
      if (stored) readerCookies = SessionVault.cookiesForHost(stored, host);
    }
    const readerCtx = {
      sourceUrl: url,
      assetsDir: join(cfg.assetsDir, id),
      // by design: a media read gets its OWN budget, not the transport deadline. Measured:
      // the 20s HTTP default killed yt-dlp mid-run on every bilibili video — it has to start
      // Python, resolve formats, then fetch subtitle tracks and comments, which is a
      // different cost class from one HTTP request. The failure surfaced as "yt-dlp
      // returned nothing", which reads as a broken dependency rather than a stopwatch.
      //
      // An explicit --deadline still wins, in both directions.
      deadlineMs: isMediaUrlFinal ? (flags.deadlineMs ?? MEDIA_DEADLINE_MS) : deadline,
      proxy: resolvedProxyForReader?.url ?? undefined,
      // Where a reader may keep a tool af downloads for itself. Media is the only one that
      // needs it today; it is on the shared context so the next one does not re-derive it.
      cacheDir: cfg.cacheDir,
    };
    try {
      let outcome;
      if (media.isMedia) {
        const { readMedia } = await import('../read/media.js');
        outcome = await readMedia(readerCtx, {
          langs: flags.langs ?? adaptorForUrl.reads?.langs ?? ['en'],
          maxComments: flags.maxComments ?? 50,
          // The same stored session an article would use. YouTube rate-limits anonymous
          // requests hard enough that this is the difference between working and not.
          ...(readerCookies ? { cookies: readerCookies } : {}),
        });
      } else {
        const bin = await transportFetchBinary({
          url,
          timeout: deadline,
          ...(readerCtx.proxy ? { proxy: readerCtx.proxy } : {}),
          ...(readerCookies && Object.keys(readerCookies).length ? { cookies: readerCookies } : {}),
        });
        if (!bin.ok || bin.bytes.length === 0) {
          emitFlagged(
            afError('NETWORK', 'The document could not be fetched.', { status: bin.status, detail: bin.error }, {
              human: 'Check the URL and try again.',
              agent: 'No bytes were received, so no format could be determined. This is a transport failure, not an extraction one.',
            }),
          );
          return EXIT.NETWORK;
        }
        const { read } = await import('../read/index.js');
        outcome = await read(bin.bytes, readerCtx, bin.contentType);
      }

      if (outcome.emptyReason === 'no_text_layer') {
        emitFlagged(
          afError(
            'UNSUPPORTED_FORMAT',
            `This ${outcome.format} has no text layer, so there is nothing to extract.`,
            { format: outcome.format, reader: outcome.reader, ...outcome.meta },
            {
              human: 'It is probably a scan or an image-only file. Open it in a viewer.',
              agent:
                'The format was read correctly and contains no text — a scan, or a deck of pictures. OCR is deliberately not built into af, so retrying with any flag produces the same result. Report it and move on.',
            },
          ),
        );
        return EXIT.UNSUPPORTED_FORMAT;
      }

      const truncated = flags.full
        ? { text: outcome.markdown, dropped: 0 }
        : truncateAtBlock(outcome.markdown, flags.maxChars ?? cfg.defaults.previewChars);
      const nonce = newNonce();
      const manifest: AssetManifest = {
        schema_version: 1,
        doc_id: id,
        source_url: url,
        final_url: url,
        fetch_context: { referer: url, user_agent: null, proxy: readerCtx.proxy ?? null },
        assets: outcome.assets,
        counts: countsOf(outcome.assets),
      };
      let manifestPath: string | null = null;
      if (outcome.assets.length > 0) {
        await mkdir(join(cfg.assetsDir, id), { recursive: true });
        manifestPath = join(cfg.assetsDir, id, 'assets.json');
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      }

      const res: AfSuccess = {
        ok: true,
        contract_version: CONTRACT_VERSION,
        doc_id: id,
        url,
        final_url: url,
        content_nonce: nonce,
        page_derived: {
          title: sanitisePageString(outcome.title),
          lang: sanitisePageString(outcome.lang, 20),
          byline: sanitisePageString(outcome.byline, 120),
        },
        content_md: truncated.text,
        provenance: {
          stage_used: 'reader',
          attempts: [
            {
              stage: 'reader' as const,
              exit: 'direct',
              result: 'ok' as const,
              reason: outcome.reader,
              persona_applied: 'none' as const,
              persona_id: 'reader',
              tookMs: Date.now() - started,
            },
          ],
          identity_axis: 'degenerate',
          exit_pool_size: 1,
          ladder_start: { stage: 'http', reason: 'reader_layer', clamped: false },
          proxy: {
            mode: resolvedProxyForReader?.mode ?? 'direct',
            node: resolvedProxyForReader?.url ?? null,
            detail: resolvedProxyForReader?.detail ?? 'reader layer',
            pool_size: 1,
          },
          cache: { hit: false, cached_at: null, age_seconds: null },
          robots: { decision: robotsVerdict.decision, source: robotsVerdict.source },
          // The concrete implementation, so a caller can tell mupdf output from mammoth
          // output without inspecting the markdown.
          extractor: `${outcome.format}:${outcome.reader}`,
          extractor_selection_reason: 'format_dispatch',
          extractor_candidates: [],
          charset: null,
          charset_source: null,
          mojibake_ratio: 0,

          // No browser ran, so there is no UA to observe. Reported as null rather than as a
          // fabricated string, since this field exists to record what was actually sent.
          observed_user_agent: null,
          fetched_at: new Date(started).toISOString(),
          latency_ms: Date.now() - started,
        },
        assets: {
          manifest_path: manifestPath,
          counts: manifest.counts,
          uncapturable_figures: 0,
        },
        links: {
          total: outcome.links.length,
          items: rankForCrawl(outcome.links)
            .slice(0, flags.linkLimit)
            .map((l) => ({ url: l.url, text: sanitisePageString(l.text), scope: l.scope, kind: l.kind, position: l.position })),
          truncated: outcome.links.length > flags.linkLimit,
        },
        degraded: false,
        degradation: null,
        truncation: {
          mode: flags.full ? 'full' : flags.maxChars ? 'max_chars' : 'preview',
          kept_chars: truncated.text.length,
          dropped_chars: truncated.dropped,
          how_to_get_full: `af get ${url} --full`,
        },
      };
      process.stdout.write(
        flags.jsonl ? JSON.stringify(res) + '\n' : flags.json ? JSON.stringify(res, null, 2) + '\n' : renderMarkdown(res),
      );
      return EXIT.OK;
    } catch (e) {
      const un = e as { name?: string; what?: string; remediation?: string };
      if (un?.name === 'ReaderUnavailable') {
        emitFlagged(
          afError('TIER_UNAVAILABLE', `Cannot read this: ${un.what}.`, { detail: un.remediation ?? null }, {
            human: un.remediation ?? 'Install the missing dependency.',
            agent:
              'A reader dependency or the exit IP prevented this read. evidence.detail names which; retrying unchanged will not help.',
          }),
        );
        return EXIT.TIER_UNAVAILABLE;
      }
      emitFlagged(
        afError('EXTRACTION_EMPTY', 'The reader failed on this document.', { detail: String(e).slice(0, 200) }, {
          human: 'The file may be corrupt or an unsupported variant.',
          agent: 'The format was recognised but its reader threw. Do not retry with a different stage; the bytes are the same.',
        }),
      );
      return EXIT.EXTRACTION_EMPTY;
    }
  }

  const cache = new DocumentCache(join(cfg.cacheDir, 'docs'), cfg.defaults.htmlTtlSeconds);

  try {
    // ---- session --------------------------------------------------------
    // by design: only this host's cookies. Sending the whole jar would hand one
    // site's credentials to every other site the tool touches.
    let sessionCookies: Record<string, string> | undefined;
    if (flags.sessionId) {
      const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
      const stored = (await vault.load(flags.sessionId)) ?? (await vault.forHost(host));
      if (stored) sessionCookies = SessionVault.cookiesForHost(stored, host);
    }

    const maxStage: StageClass = flags.stage === 'auto' ? 'stealth' : (flags.stage as StageClass);
    // Resolved ONCE per invocation. `auto` consults the local proxy kernel here; before
    // this existed, `auto` was the default and did nothing at all — see acquire/localproxy.ts.
    const resolvedProxy = await resolveProxy({
      mode: cfg.proxy.mode,
      mixedPort: cfg.proxy.mixedPort,
      explicit: flags.proxy,
    });
    // The POOL still wins over a single exit: it is the only thing that makes the identity
    // axis wider than one cell, and rotating is what a challenge actually responds to.
    const exitPool = new ExitPool(
      cfg.proxy.pool.length > 0 ? cfg.proxy.pool : resolvedProxy.url ? [resolvedProxy.url] : [],
    );
    const ladder = new LadderMemory(join(cfg.cacheDir, 'ladder'));

    // ---- cache ----------------------------------------------------------
    // Keyed per stage class; a browser-stage body is not interchangeable with an
    // http-stage one, and a session-scoped entry never serves an anonymous caller.
    let cachedHtml: string | null = null;
    let cacheAge: number | null = null;
    let cachedAt: string | null = null;
    let cachedStage: StageClass = 'http';
    // by design: the EXTRACTION is cached beside the body, not re-derived from it.
    // Measured on developers.forem.com/api/v1 — a fresh fetch fell back to text-density and
    // produced 383,066 chars containing the endpoint list; every cache hit re-extracted the
    // same body, readability succeeded on its own terms, and 242,070 chars came back with
    // those lines gone. Same URL, same flags, quietly different and lesser content, with
    // nothing in the output saying so. Only the body was stored, so the ladder's decision to
    // reject readability was thrown away and silently reversed on every subsequent read.
    let cachedOutcome: ExtractOutcome | null = null;
    if (flags.cache === 'use') {
      for (const st of ['http', 'browser', 'stealth'] as StageClass[]) {
        const hit = await cache.get<CachedPage>(
          { canonicalUrl: canonical, sessionId: sessionKey, stageClass: st },
          flags.maxAgeSeconds,
        );
        if (hit) {
          cachedHtml = hit.payload.html;
          // Entries written before extraction was cached have no `outcome`; those re-extract,
          // which is the old behaviour rather than a miss, so an upgrade costs nobody a refetch.
          cachedOutcome = hit.payload.outcome ?? null;
          cacheAge = hit.ageSeconds;
          cachedAt = hit.cachedAt;
          cachedStage = st;
          break;
        }
      }
    }

    // ---- acquire --------------------------------------------------------
    const acquired = cachedHtml
      ? null
      : await acquire({
          url,
          host,
          deadlineMs: deadline,
          maxStage,
          sessionCookies,
          cacheDir: cfg.cacheDir,
          exitPool,
          ladder,
          allowChallenge: flags.allowChallenge,
          onNotice: (m) => process.stderr.write(`af: ${m}\n`),
        });

    let rawHtml: string;
    let finalUrl: string;
    let status: number | null;
    let stageUsed: StageClass;
    let outcome;
    let cls: Classification;
    let attempts;
    let identityAxis: 'available' | 'degenerate';
    let ladderStart;
    let observedUa: string | null;
    let upstreamMethod: string | null = null;

    if (cachedHtml) {
      const { extract } = await import('../transform/extract.js');
      const { classify } = await import('../acquire/detect.js');
      outcome = cachedOutcome ?? (await extract(cachedHtml, url));
      const text = outcome?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';
      cls = classify({
        status: 200,
        headers: {},
        rawHtml: cachedHtml,
        extractedText: text,
        declaredWordCount: outcome?.declaredWordCount ?? null,
        extractedWordCount: null,
        isAccessibleForFree: outcome?.isAccessibleForFree ?? null,
      });
      rawHtml = cachedHtml;
      finalUrl = url;
      status = 200;
      stageUsed = cachedStage;
      attempts = [{ stage: cachedStage, exit: 'cache', result: 'ok' as const, reason: 'cache_hit', persona_applied: 'none' as const, persona_id: 'cached', tookMs: 0 }];
      identityAxis = exitPool.degenerate() ? 'degenerate' : 'available';
      ladderStart = { stage: cachedStage, reason: 'cache_hit', clamped: false };
      observedUa = null;
    } else {
      const a = acquired!;
      rawHtml = a.rawHtml;
      finalUrl = a.finalUrl;
      status = a.status;
      stageUsed = a.stageUsed;
      outcome = a.outcome;
      cls = a.classification;
      attempts = a.attempts;
      identityAxis = a.identityAxis;
      ladderStart = a.ladderStart;
      observedUa = a.observedUserAgent;
      upstreamMethod = a.upstreamMethod;
      if (flags.cache !== 'off' && a.ok && rawHtml) {
        await cache.set<CachedPage>({ canonicalUrl: canonical, sessionId: sessionKey, stageClass: stageUsed }, {
          html: rawHtml,
          finalUrl,
          status,
          // The result the ladder actually settled on, so a hit replays it rather than
          // re-deciding. See the comment at the read site for what re-deciding cost.
          outcome: outcome ?? null,
        });
      }
    }

    if (flags.raw) {
      // Deliberately NOT wrapped in the content nonce or `page_derived`: this is a
      // developer view for writing selectors, not page text being handed to a model as
      // content. It is printed exactly as received so a selector written against it
      // matches what the channel will actually parse.
      const body = flags.maxChars && flags.maxChars > 0 ? rawHtml.slice(0, flags.maxChars) : rawHtml;
      process.stdout.write(body.endsWith('\n') ? body : body + '\n');
      if (body.length < rawHtml.length) {
        process.stderr.write(`af: truncated to ${body.length} of ${rawHtml.length} bytes (--max-chars)\n`);
      }
      process.stderr.write(`af: raw body, ${rawHtml.length} bytes, http ${status ?? '?'} via ${stageUsed}\n`);
      return status === 404 || status === 410 ? EXIT.NOT_FOUND : EXIT.OK;
    }

    const extractedText = outcome?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';
    const charset = declaredCharset(rawHtml);
    const misdecoded = suspectsLegacyMisdecode(charset, extractedText);

    const commonEvidence = {
      attempts,
      identity_axis: identityAxis,
      ladder_start: ladderStart,
      charset,
      robots: robotsVerdict,
      exit_pool: exitPool.snapshot(),
    };

    // A structured body IS the content. Synthesised into the normal outcome shape rather
    // than given its own output path, so truncation, the nonce boundary, provenance and
    // the exit code all keep working exactly as they do for an article — one output path
    // is the reason those properties hold at all.
    if (cls.kind === 'structured' && !outcome) {
      const st = detectStructured(rawHtml);
      if (st) {
        const rendered = renderStructured(st, flags.full ? Number.MAX_SAFE_INTEGER : cfg.defaults.previewChars);
        outcome = {
          strategy: 'json_passthrough',
          selection_reason: 'only_candidate' as const,
          candidates: [],
          markdown: rendered.markdown,
          assets: [],
          uncapturableFigures: 0,
          // No <title> exists in a JSON document; inventing one from a field would be a
          // guess presented as metadata.
          title: null,
          lang: null,
          byline: null,
          declaredWordCount: null,
          isAccessibleForFree: null,
          links: [],
        };
      }
    }

    // PDF: upstream reports `pdf-parse` and returns page markers with no text — measured
    // as zero recoverable characters on every PDF tried (arxiv x2, w3.org, pdfobject).
    // Passing that through would hand the caller `-- 1 of 15 --` as if it were the
    // article, so this fails deliberately, with the one next action that can work.
    if (isUnreadablePdf(url, upstreamMethod, extractedText)) {
      emitFlagged(
        afError(
          'UNSUPPORTED_FORMAT',
          'This is a PDF, and af cannot extract text from PDFs.',
          { format: 'pdf', extraction_method: upstreamMethod, recovered_chars: extractedText.length, ...commonEvidence },
          {
            human: 'Download it and open it in a PDF reader.',
            agent:
              'Do NOT retry with a different stage — rendering does not help a PDF. Look for an HTML version of the same document (arxiv.org/abs/<id> instead of /pdf/<id>, a docs page instead of a datasheet), or tell the user this source is a PDF and hand them the URL.',
          },
        ),
      );
      return EXIT.UNSUPPORTED_FORMAT;
    }

    const fail = failureFor(cls, url, commonEvidence);
    if (fail || !outcome) {
      emitFlagged(
        fail ??
          afError('EXTRACTION_EMPTY', 'No extractor produced content.', commonEvidence, {
            human: 'Inspect the page.',
            agent: 'Nothing extractable was present in any response obtained.',
          }),
      );
      return EXIT[(fail?.code ?? 'EXTRACTION_EMPTY') as ExitName];
    }

    // ---- assets ---------------------------------------------------------
    const assetsDir = join(cfg.assetsDir, id);
    const manifest: AssetManifest = {
      schema_version: 1,
      doc_id: id,
      source_url: url,
      final_url: finalUrl,
      fetch_context: { referer: finalUrl, user_agent: observedUa, proxy: flags.proxy ?? null },
      assets: outcome.assets,
      counts: countsOf(outcome.assets),
    };

    if (flags.images === 'path') {
      await downloadAssets(manifest, {
        outDir: assetsDir,
        referer: finalUrl,
        maxBytes: cfg.defaults.maxAssetBytes,
        minPx: cfg.defaults.minAssetPx,
        timeoutMs: 15000,
        proxy: flags.proxy,
      });
    }

    let md = outcome.markdown;
    if (flags.images === 'path') {
      for (const a of manifest.assets) {
        if (a.status === 'downloaded' && a.local_path) {
          const uri = 'file:///' + a.local_path.replace(/\\/g, '/').replace(/^\//, '');
          md = md.split(`af://img/${a.id}`).join(uri);
        }
        // Failed assets deliberately keep the af:// placeholder so the reader can
        // still see that a figure belongs here, and which one.
      }
    }

    const limit = flags.full ? Number.POSITIVE_INFINITY : (flags.maxChars ?? cfg.defaults.previewChars);
    const { text, dropped } = truncateAtBlock(md, limit);

    let nonce = newNonce();
    while (contentCollidesWithMarker(text, nonce)) nonce = newNonce();

    const detectors = cls.kind === 'soft_degraded' ? [...cls.detectors] : [];
    if (misdecoded) detectors.push('legacy_charset_misdecode');

    const manifestPath = join(assetsDir, 'assets.json');
    await mkdir(assetsDir, { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const res: AfSuccess = {
      ok: true,
      contract_version: CONTRACT_VERSION,
      doc_id: id,
      url,
      final_url: finalUrl,
      content_nonce: nonce,
      page_derived: {
        title: sanitisePageString(outcome.title),
        lang: sanitisePageString(outcome.lang, 20),
        byline: sanitisePageString(outcome.byline, 120),
      },
      content_md: text,
      provenance: {
        stage_used: stageUsed,
        attempts,
        identity_axis: identityAxis,
        ladder_start: ladderStart,
        exit_pool_size: exitPool.size(),
        // Reports what HAPPENED, not what was configured. The previous form echoed the
        // configured mode, so `auto` was reported identically whether a kernel was found
        // or the request went out direct.
        proxy: {
          mode: resolvedProxy.mode,
          node: resolvedProxy.url,
          detail: resolvedProxy.detail,
          pool_size: exitPool.size(),
        },
        cache: { hit: cachedHtml !== null, cached_at: cachedAt, age_seconds: cacheAge },
        // by design: the UPSTREAM STATUS is always reported. It appeared nowhere in the
        // output, so a caller handed a site's own 404 page could not tell "this endpoint does
        // not exist" from "here is the page" — measured while probing for an API base path,
        // where two non-existent endpoints came back as ordinary successful reads. The body is
        // still emitted (a 403 challenge page is worth seeing); what changes is that the
        // caller can now see what the server said.
        http_status: status,
        robots: { decision: robotsVerdict.decision, source: robotsVerdict.source },
        extractor: outcome.strategy,
        extractor_selection_reason: outcome.selection_reason,
        extractor_candidates: outcome.candidates,
        charset: charset.declared,
        charset_source: charset.source,
        mojibake_ratio: Number(mojibakeRatio(extractedText).toFixed(4)),
        observed_user_agent: observedUa,
        fetched_at: new Date(started).toISOString(),
        latency_ms: Date.now() - started,
      },
      assets: {
        manifest_path: manifestPath,
        counts: manifest.counts,
        uncapturable_figures: outcome.uncapturableFigures,
      },
      /**
       * Outbound links from the article, for planning a next fetch.
       *
       * by design: always present, and always the ARTICLE's links rather than the page's
       * — see transform/links.ts. `total` is the count before the caller's ranking, so a
       * caller can tell "this article cites nothing" from "I only looked at the top few".
       * Link text is sanitised like any other page-derived string: it is attacker-authored
       * and travels under page_derived, never as instruction.
       */
      links: {
        total: outcome.links.length,
        items: rankForCrawl(outcome.links)
          .slice(0, flags.linkLimit)
          .map((l) => ({
            url: l.url,
            text: sanitisePageString(l.text),
            scope: l.scope,
            kind: l.kind,
            position: l.position,
          })),
        truncated: outcome.links.length > flags.linkLimit,
      },
      degraded: detectors.length > 0,
      degradation: detectors.length
        ? { detectors, declared_word_count: outcome.declaredWordCount, extracted_word_count: null }
        : null,
      truncation: {
        mode: flags.full ? 'full' : flags.maxChars ? 'max_chars' : 'preview',
        kept_chars: text.length,
        dropped_chars: dropped,
        how_to_get_full: `af get ${url} --full`,
      },
    };

    // --jsonl implies --json: asking for line-delimited json and getting markdown would
    // be a silent contradiction.
    process.stdout.write(
      flags.jsonl
        ? JSON.stringify(res) + '\n'
        : flags.json
          ? JSON.stringify(res, null, 2) + '\n'
          : renderMarkdown(res),
    );
    // by design: a 404/410 exits NOT_FOUND even though the body is on stdout. The taxonomy
    // has always carried this code and nothing ever returned it, so a page that does not
    // exist was indistinguishable from one that does — measured while probing for an API
    // base path, where the site's own 404 page arrived as a perfectly ordinary exit 0.
    // Only these two codes: they are the ones that MEAN "gone". A 403 or a 401 is a refusal
    // to serve something that does exist, and both already have their own codes upstream.
    if (status === 404 || status === 410) return EXIT.NOT_FOUND;
    // by design: SOFT_DEGRADED is success-with-warning — the payload IS on stdout,
    // so a caller can use the partial article while knowing it is partial.
    return res.degraded ? EXIT.SOFT_DEGRADED : EXIT.OK;
  } finally {
    await slot.release();
  }
}


/**
 * `af get <url> [<url>...]`
 *
 * by design: a batch shares ONE browser context, so the browser stage's cold start is
 * paid once rather than per URL. This is the cheap answer to the same problem a
 * cross-invocation daemon would solve, without an IPC surface holding live sessions.
 *
 * Exit code is the worst outcome in the batch, so a caller that checks only the code
 * is never told everything succeeded when one URL did not.
 */
export async function runGetBatch(urls: string[], flags: GetFlags): Promise<number> {
  if (urls.length === 1) return runGet(urls[0]!, flags);

  const cfg = await loadConfig();
  const shared = new BrowserSession({
    userDataDir: profileDir(cfg.cacheDir, 0),
    timeoutMs: Math.max(30_000, flags.deadlineMs ?? cfg.defaults.deadlineMs),
    proxy: flags.proxy,
  });
  let worst: number = EXIT.OK;
  try {
    for (const [i, u] of urls.entries()) {
      if (!flags.json && i > 0) process.stdout.write('\n');
      process.stderr.write(`af: [${i + 1}/${urls.length}] ${u}\n`);
      const code = await runGet(u, flags, shared);
      if (code !== EXIT.OK) worst = code;
    }
  } finally {
    await shared.close();
  }
  return worst;
}
