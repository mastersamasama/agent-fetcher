/**
 * `af get <url>` — acquire one document.
 *
 * Stream discipline (hard rule): stdout carries only the payload, stderr only
 * diagnostics. An agent parses stdout and never has to filter log noise out of it.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { httpFetch } from '@teng-lin/agent-fetch';
import { extract } from '../transform/extract.js';
import { downloadAssets } from '../transform/download.js';
import { countsOf, docId, type AssetManifest } from '../transform/assets.js';
import { EXIT, afError, pickExit, type ExitName } from '../contract/errors.js';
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

export async function runGet(url: string, flags: GetFlags): Promise<number> {
  const cfg = await loadConfig();
  const started = Date.now();
  const canonical = canonicaliseForFetch(url);
  const id = docId(canonical);

  let fr;
  try {
    fr = await httpFetch(url, {
      timeout: flags.deadlineMs ?? cfg.defaults.deadlineMs,
      includeRawHtml: true,
      ...(flags.proxy ? { proxy: flags.proxy } : {}),
    });
  } catch (e) {
    const err = afError('NETWORK', 'Transport failed before any response was received.', { detail: String(e) }, {
      human: 'Check connectivity, then retry.',
      agent: 'No response was received. This is a transport-level failure, not a site decision. Backoff and retry is appropriate.',
    });
    process.stdout.write(JSON.stringify(err, null, 2) + '\n');
    return EXIT.NETWORK;
  }

  if (!fr.success) {
    const conditions: ExitName[] = [];
    if (fr.error === 'rate_limited') conditions.push('RATE_LIMITED');
    if (fr.error === 'network_error') conditions.push('NETWORK');
    if (fr.error === 'http_status_error') {
      conditions.push((fr.statusCode ?? 0) === 403 ? 'BLOCKED' : 'NOT_FOUND');
    }
    if (fr.error === 'insufficient_content' || fr.error === 'body_too_small' || fr.error === 'extraction_failed') {
      conditions.push('EXTRACTION_EMPTY');
    }
    const code = pickExit(conditions.length ? conditions : ['NOT_FOUND']);
    const err = afError(
      code,
      `Upstream fetch did not yield usable content (${fr.error ?? 'unknown'}).`,
      { upstream_error: fr.error ?? null, status: fr.statusCode ?? null, upstream_hint: fr.hint ?? null },
      {
        human: `Inspect ${url} in a browser.`,
        agent:
          code === 'EXTRACTION_EMPTY'
            ? 'The page responded but no article body was recoverable from the served HTML. This is typically client-side rendering; a browser-capable stage would be required.'
            : 'The site did not return usable content at this stage.',
      },
    );
    process.stdout.write(JSON.stringify(err, null, 2) + '\n');
    return EXIT[code];
  }

  const raw = fr.rawHtml ?? '';
  const outcome = await extract(raw, fr.url ?? url);
  if (!outcome || !outcome.markdown.trim()) {
    const err = afError('EXTRACTION_EMPTY', 'Fetched successfully but no extractor produced content.', {
      raw_bytes: raw.length,
    }, {
      human: 'Try a different selector or inspect the page.',
      agent: 'The response body was retrieved but contained no extractable article. Escalating to a browser-capable stage is the usual remedy.',
    });
    process.stdout.write(JSON.stringify(err, null, 2) + '\n');
    return EXIT.EXTRACTION_EMPTY;
  }

  // --- assets ---
  const assetsDir = join(cfg.assetsDir, id);
  const manifest: AssetManifest = {
    schema_version: 1,
    doc_id: id,
    source_url: url,
    final_url: fr.url ?? url,
    fetch_context: { referer: fr.url ?? url, user_agent: null, proxy: flags.proxy ?? null },
    assets: outcome.assets,
    counts: countsOf(outcome.assets),
  };

  if (flags.images === 'path') {
    // by design: `path` mode implies the download. Emitting file:// URIs for files
    // that do not exist would be worse than not offering the mode at all.
    await downloadAssets(manifest, {
      outDir: assetsDir,
      referer: fr.url ?? url,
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

  const degradeDetectors: string[] = [];
  if (outcome.isAccessibleForFree === false) degradeDetectors.push('json_ld_not_free');
  if (
    outcome.declaredWordCount !== null &&
    outcome.declaredWordCount > 0 &&
    (fr.extractedWordCount ?? 0) / outcome.declaredWordCount < 0.7
  ) {
    degradeDetectors.push('word_count_shortfall');
  }

  const manifestPath = join(assetsDir, 'assets.json');
  await mkdir(assetsDir, { recursive: true });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  const res: AfSuccess = {
    ok: true,
    contract_version: CONTRACT_VERSION,
    doc_id: id,
    url,
    final_url: fr.url ?? url,
    content_nonce: nonce,
    page_derived: {
      title: sanitisePageString(outcome.title ?? fr.title ?? null),
      lang: sanitisePageString(outcome.lang ?? fr.lang ?? null, 20),
      byline: sanitisePageString(outcome.byline ?? fr.byline ?? null, 120),
    },
    content_md: text,
    provenance: {
      stage_used: 'http',
      attempts: [{ stage: 'http', exit: 'default', result: 'ok', reason: null }],
      proxy: { mode: flags.proxy ? 'passive' : cfg.proxy.mode, node: null },
      cache: { hit: false, cached_at: null, age_seconds: null },
      robots: { decision: 'not_checked', source: null },
      extractor: outcome.strategy,
      extractor_selection_reason: outcome.selection_reason,
      extractor_candidates: outcome.candidates,
      charset: null,
      fetched_at: new Date(started).toISOString(),
      latency_ms: Date.now() - started,
    },
    assets: {
      manifest_path: manifestPath,
      counts: manifest.counts,
      uncapturable_figures: outcome.uncapturableFigures,
    },
    degraded: degradeDetectors.length > 0,
    degradation: degradeDetectors.length
      ? {
          detectors: degradeDetectors,
          declared_word_count: outcome.declaredWordCount,
          extracted_word_count: fr.extractedWordCount ?? null,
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
  // by design: SOFT_DEGRADED is success-with-warning — the payload IS on stdout.
  return res.degraded ? EXIT.SOFT_DEGRADED : EXIT.OK;
}
