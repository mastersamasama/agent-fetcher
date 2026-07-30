/**
 * `af get <url>` — acquire one document.
 *
 * Stream discipline (hard rule): stdout carries only the payload, stderr only
 * diagnostics. An agent parses stdout and never has to filter log noise out of it.
 *
 * Pipeline order and why:
 *   robots -> limiter -> cache -> transport -> extract -> classify -> assets -> render
 * robots comes first because a disallowed fetch must not consume a rate-limit slot;
 * the limiter comes before the cache because a cache hit still counts as a request
 * only if it reaches the network, and it does not — so a hit releases immediately.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { httpFetch } from '@teng-lin/agent-fetch';
import { extract } from '../transform/extract.js';
import { downloadAssets } from '../transform/download.js';
import { countsOf, docId, type AssetManifest } from '../transform/assets.js';
import { declaredCharset, suspectsLegacyMisdecode, mojibakeRatio } from '../transform/charset.js';
import { classify, escalationAdvice, type Classification } from '../acquire/detect.js';
import { RobotsService, type RobotsVerdict } from '../acquire/robots.js';
import { HostLimiter, DEFAULT_POLICY } from '../acquire/limiter.js';
import { DocumentCache, ANONYMOUS, type StageClass } from '../store/cache.js';
import { SessionVault } from '../store/sessions.js';
import { browserFetch, browserAvailability, profileDir } from '../acquire/browser.js';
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
  sessionId?: string | undefined;
  /** `http` pins the cheap stage; `auto` lets the classifier escalate. */
  stage: 'auto' | 'http';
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

/** What we persist in the cache — the transport result, not the rendered output. */
interface CachedFetch {
  rawHtml: string;
  finalUrl: string;
  status: number | null;
  title: string | null;
  lang: string | null;
  byline: string | null;
  declaredWordCount: number | null;
  extractedWordCount: number | null;
  isAccessibleForFree: boolean | null;
}

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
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
            'A challenge page was served, not the article. Authentication does not resolve this — challenges are independent of login state. A browser-capable stage or a different exit IP would be required.',
        },
      );
    case 'auth_required':
      return afError(
        'AUTH_REQUIRED',
        'Response matches login-wall signals and carries no article body.',
        { detectors: c.detectors, session_attempted: false, ...extraEvidence },
        {
          human: `A human must sign in first: af login ${url}`,
          agent:
            'The body was NOT returned because it is a login page. A human must establish a session before this URL can be fetched. Retrying without one produces the same result.',
        },
      );
    case 'empty':
      return afError(
        'EXTRACTION_EMPTY',
        'Fetched successfully but no extractor recovered an article body.',
        extraEvidence,
        {
          human: 'Inspect the page; it is probably client-rendered.',
          agent:
            'The served HTML contained no article. This is typically client-side rendering, which a browser-capable stage would resolve; exit rotation would not, because the cause is capability rather than reputation.',
        },
      );
    default:
      return null;
  }
}

export async function runGet(url: string, flags: GetFlags): Promise<number> {
  const cfg = await loadConfig();
  const started = Date.now();
  const canonical = canonicaliseForFetch(url);
  const id = docId(canonical);
  const deadline = flags.deadlineMs ?? cfg.defaults.deadlineMs;
  const sessionId = flags.sessionId ?? ANONYMOUS;
  const stageClass: StageClass = 'http';

  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    emit(
      afError('USAGE_ERROR', 'Not a valid absolute URL.', { url }, {
        human: 'Pass an absolute http(s) URL.',
        agent: 'The argument was not parseable as a URL; no request was attempted.',
      }),
    );
    return EXIT.USAGE_ERROR;
  }

  // ---- robots -------------------------------------------------------------
  // by design: checked over the same transport as the page, so "disallowed" and
  // "blocked" stay distinguishable, and always at the cheapest stage — pulling
  // robots.txt through a stealth browser would be absurd and can itself be challenged.
  const robots = new RobotsService(async (robotsUrl) => {
    try {
      const r = await httpFetch(robotsUrl, {
        timeout: Math.min(8000, deadline),
        includeRawHtml: true,
        ...(flags.proxy ? { proxy: flags.proxy } : {}),
      });
      return { status: r.statusCode ?? (r.success ? 200 : 0), body: r.rawHtml ?? '' };
    } catch {
      return null;
    }
  });
  let robotsVerdict: RobotsVerdict = { decision: 'not_checked', matched_rule: null, source: 'not_fetched', crawl_delay: null, group: null };
  try {
    robotsVerdict = await robots.check(url, { ignore: flags.ignoreRobots });
  } catch {
    /* leave as not_checked */
  }
  if (robotsVerdict.decision === 'deny' || robotsVerdict.decision === 'unknown_unreachable') {
    emit(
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
  const slot = await limiter.acquire(host, Math.min(deadline, 10_000), deadline + 5000);
  if (!slot.ok) {
    emit(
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

  const cache = new DocumentCache(join(cfg.cacheDir, 'docs'), cfg.defaults.htmlTtlSeconds);
  const keyParts = { canonicalUrl: canonical, sessionId, stageClass };

  try {
    // ---- cache ----------------------------------------------------------
    let cached: CachedFetch | null = null;
    let cacheAge: number | null = null;
    let cachedAt: string | null = null;
    if (flags.cache === 'use') {
      const hit = await cache.get<CachedFetch>(keyParts, flags.maxAgeSeconds);
      if (hit) {
        cached = hit.payload;
        cacheAge = hit.ageSeconds;
        cachedAt = hit.cachedAt;
      }
    }

    // ---- session --------------------------------------------------------
    // by design: only this host's cookies are injected. Sending the whole jar would
    // hand one site's credentials to every other site the tool touches.
    let sessionCookies: Record<string, string> | undefined;
    if (flags.sessionId) {
      const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
      const stored = (await vault.load(flags.sessionId)) ?? (await vault.forHost(host));
      if (stored) sessionCookies = SessionVault.cookiesForHost(stored, host);
    }

    // ---- transport ------------------------------------------------------
    let fetched: CachedFetch;
    let stageUsed: StageClass = 'http';
    const attempts: Array<{ stage: string; exit: string; result: 'ok' | 'blocked' | 'error'; reason: string | null }> = [];
    if (cached) {
      fetched = cached;
    } else {
      let fr;
      try {
        fr = await httpFetch(url, {
          timeout: deadline,
          includeRawHtml: true,
          ...(flags.proxy ? { proxy: flags.proxy } : {}),
          ...(sessionCookies ? { cookies: sessionCookies } : {}),
        });
      } catch (e) {
        emit(
          afError('NETWORK', 'Transport failed before any response was received.', { detail: String(e) }, {
            human: 'Check connectivity, then retry.',
            agent: 'No response was received. This is a transport-level failure rather than a site decision, so backing off and retrying is appropriate.',
          }),
        );
        return EXIT.NETWORK;
      }
      if (!fr.success && !fr.rawHtml) {
        const code: ExitName =
          fr.error === 'rate_limited'
            ? 'RATE_LIMITED'
            : fr.error === 'network_error'
              ? 'NETWORK'
              : (fr.statusCode ?? 0) === 403
                ? 'BLOCKED'
                : 'NOT_FOUND';
        emit(
          afError(
            code,
            `Upstream fetch did not yield a body (${fr.error ?? 'unknown'}).`,
            { upstream_error: fr.error ?? null, status: fr.statusCode ?? null, upstream_hint: fr.hint ?? null },
            {
              human: `Inspect ${url} in a browser.`,
              agent: 'The request completed but no response body was available to classify.',
            },
          ),
        );
        return EXIT[code];
      }
      fetched = {
        rawHtml: fr.rawHtml ?? '',
        finalUrl: fr.url ?? url,
        status: fr.statusCode ?? null,
        title: fr.title ?? null,
        lang: fr.lang ?? null,
        byline: fr.byline ?? null,
        declaredWordCount: fr.declaredWordCount ?? null,
        extractedWordCount: fr.extractedWordCount ?? null,
        isAccessibleForFree: fr.isAccessibleForFree ?? null,
      };
      attempts.push({ stage: 'http', exit: 'default', result: 'ok', reason: null });
      if (flags.cache !== 'off') await cache.set(keyParts, fetched);
    }
    if (cached) attempts.push({ stage: 'http', exit: 'cache', result: 'ok', reason: 'cache_hit' });

    // ---- extract --------------------------------------------------------
    const outcome = await extract(fetched.rawHtml, fetched.finalUrl);
    const extractedText = outcome?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';

    // ---- charset --------------------------------------------------------
    const cs = declaredCharset(fetched.rawHtml);
    const misdecoded = suspectsLegacyMisdecode(cs, extractedText);

    // ---- classify -------------------------------------------------------
    const cls = classify({
      status: fetched.status ?? 0,
      headers: {},
      rawHtml: fetched.rawHtml,
      extractedText,
      declaredWordCount: outcome?.declaredWordCount ?? fetched.declaredWordCount,
      extractedWordCount: fetched.extractedWordCount,
      isAccessibleForFree: outcome?.isAccessibleForFree ?? fetched.isAccessibleForFree,
    });

    let advice = escalationAdvice(cls, outcome?.uncapturableFigures ?? 0);
    let effectiveOutcome = outcome;
    let effectiveCls = cls;

    // ---- BROWSER escalation ---------------------------------------------
    // by design: only on the TRANSPORT axis. An empty extraction or a rendered
    // paywall is a capability gap; rotating exits would spend the cheapest variable
    // we have on a problem it cannot touch.
    if (advice.escalate && advice.axis === 'transport' && flags.stage !== 'http') {
      const unavailable = await browserAvailability();
      if (unavailable) {
        attempts.push({ stage: 'browser', exit: 'n/a', result: 'error', reason: unavailable.reason });
      } else {
        process.stderr.write(
          'af: escalating to the browser stage — this opens a VISIBLE window and is slow.\n',
        );
        const b = await browserFetch(url, {
          userDataDir: flags.sessionId ? join(cfg.cacheDir, 'profiles', 'login') : profileDir(cfg.cacheDir, 0),
          timeoutMs: Math.max(30_000, deadline),
          proxy: flags.proxy,
          waitUntil: 'networkidle',
        });
        attempts.push({
          stage: 'browser',
          exit: 'default',
          result: b.ok ? 'ok' : 'error',
          reason: b.error,
        });
        if (b.ok && b.html) {
          const bOut = await extract(b.html, b.finalUrl);
          const bText = bOut?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';
          // Only adopt the browser result if it actually recovered more.
          if (bOut && bText.length > extractedText.length) {
            stageUsed = 'browser';
            effectiveOutcome = bOut;
            fetched = { ...fetched, rawHtml: b.html, finalUrl: b.finalUrl, status: b.status ?? fetched.status };
            effectiveCls = classify({
              status: b.status ?? 0,
              headers: {},
              rawHtml: b.html,
              extractedText: bText,
              declaredWordCount: bOut.declaredWordCount,
              extractedWordCount: null,
              isAccessibleForFree: bOut.isAccessibleForFree,
            });
            advice = escalationAdvice(effectiveCls, bOut.uncapturableFigures);
          }
        }
      }
    }

    const fail = failureFor(effectiveCls, url, {
      escalation: advice,
      charset: cs,
      robots: robotsVerdict,
    });
    if (fail || !effectiveOutcome) {
      emit(
        fail ??
          afError('EXTRACTION_EMPTY', 'No extractor produced content.', { raw_bytes: fetched.rawHtml.length }, {
            human: 'Inspect the page.',
            agent: 'Nothing extractable was present in the served HTML.',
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
      final_url: fetched.finalUrl,
      fetch_context: { referer: fetched.finalUrl, user_agent: null, proxy: flags.proxy ?? null },
      assets: effectiveOutcome.assets,
      counts: countsOf(effectiveOutcome.assets),
    };

    if (flags.images === 'path') {
      // by design: `path` mode implies the download. Emitting file:// URIs for files
      // that do not exist would be worse than not offering the mode at all.
      await downloadAssets(manifest, {
        outDir: assetsDir,
        referer: fetched.finalUrl,
        maxBytes: cfg.defaults.maxAssetBytes,
        minPx: cfg.defaults.minAssetPx,
        timeoutMs: 15000,
        proxy: flags.proxy,
      });
    }

    let md = effectiveOutcome.markdown;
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

    const detectors = effectiveCls.kind === 'soft_degraded' ? [...effectiveCls.detectors] : [];
    if (misdecoded) detectors.push('legacy_charset_misdecode');

    const manifestPath = join(assetsDir, 'assets.json');
    await mkdir(assetsDir, { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const res: AfSuccess = {
      ok: true,
      contract_version: CONTRACT_VERSION,
      doc_id: id,
      url,
      final_url: fetched.finalUrl,
      content_nonce: nonce,
      page_derived: {
        title: sanitisePageString(effectiveOutcome.title ?? fetched.title),
        lang: sanitisePageString(effectiveOutcome.lang ?? fetched.lang, 20),
        byline: sanitisePageString(effectiveOutcome.byline ?? fetched.byline, 120),
      },
      content_md: text,
      provenance: {
        stage_used: stageUsed,
        attempts,
        proxy: { mode: flags.proxy ? 'passive' : cfg.proxy.mode, node: null },
        cache: { hit: cached !== null, cached_at: cachedAt, age_seconds: cacheAge },
        robots: { decision: robotsVerdict.decision, source: robotsVerdict.source },
        extractor: effectiveOutcome.strategy,
        extractor_selection_reason: effectiveOutcome.selection_reason,
        extractor_candidates: effectiveOutcome.candidates,
        charset: cs.declared,
        charset_source: cs.source,
        mojibake_ratio: Number(mojibakeRatio(extractedText).toFixed(4)),
        escalation_advice: advice,
        fetched_at: new Date(started).toISOString(),
        latency_ms: Date.now() - started,
      },
      assets: {
        manifest_path: manifestPath,
        counts: manifest.counts,
        uncapturable_figures: effectiveOutcome.uncapturableFigures,
      },
      degraded: detectors.length > 0,
      degradation: detectors.length
        ? {
            detectors,
            declared_word_count: effectiveOutcome.declaredWordCount ?? fetched.declaredWordCount,
            extracted_word_count: fetched.extractedWordCount,
          }
        : null,
      truncation: {
        mode: flags.full ? 'full' : flags.maxChars ? 'max_chars' : 'preview',
        kept_chars: text.length,
        dropped_chars: dropped,
        how_to_get_full: `af get ${url} --full`,
      },
    };

    process.stdout.write(flags.json ? JSON.stringify(res, null, 2) + '\n' : renderMarkdown(res));
    // by design: SOFT_DEGRADED is success-with-warning — the payload IS on stdout,
    // so a caller can use the partial article while knowing it is partial.
    return res.degraded ? EXIT.SOFT_DEGRADED : EXIT.OK;
  } finally {
    await slot.release();
  }
}
