/**
 * Output contract.
 *
 * The single hard rule: page-derived text and tool-derived control fields must be
 * distinguishable by the consumer. Everything the page controls is escaped, length
 * capped, and — in markdown mode — confined between nonce-bearing markers.
 *
 * by design: this prevents *forgery* of the control plane. It does NOT prevent an
 * agent from following instructions written in the article body; nothing here can.
 * That residual risk belongs to the calling agent and is stated in SKILL.md.
 */
import { randomBytes } from 'node:crypto';
import type { AssetManifest } from '../transform/assets.js';

export const CONTRACT_VERSION = 1 as const;
export const MARKER_RE = /^---AF-CONTENT-(BEGIN|END):[0-9a-f]{32}---$/;

/** Page-controlled strings are capped so they cannot flood the control plane. */
const MAX_TITLE = 300;

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

export interface Provenance {
  /**
   * `reader` means the reader layer handled it — a PDF, an office document, a video.
   *
   * by design: a peer of the transport stages, not a fourth rung of the ladder. Those three
   * are increasingly expensive ways to obtain HTML and escalate into one another; the reader
   * layer answers a different question (what IS this) and never escalates, because no
   * browser turns a PDF into an article.
   */
  stage_used: 'http' | 'browser' | 'stealth' | 'reader';
  attempts: Array<{
    stage: string;
    exit: string;
    result: 'ok' | 'blocked' | 'error';
    reason: string | null;
    persona_applied?: string;
    persona_id?: string;
    tookMs?: number;
  }>;
  /** `degenerate` means only one exit existed, so the identity axis did nothing. */
  identity_axis: 'available' | 'degenerate';
  ladder_start: { stage: string; reason: string; clamped: boolean };
  exit_pool_size: number;
  /**
   * What the exit actually was, not what was configured.
   *
   * by design: the values are OUTCOMES (`explicit` / `local_kernel` / `direct`), replacing
   * the configured mode (`auto` / `passive` / `off`). Echoing the configuration made
   * `auto` read identically whether af had found a local proxy kernel and routed through
   * it or found nothing and gone out direct — the one distinction a reader of this field
   * needs.
   */
  proxy: {
    mode: 'explicit' | 'local_kernel' | 'direct';
    node: string | null;
    detail: string;
    /** 1 means the identity axis cannot rotate, however the exit was obtained. */
    pool_size: number;
  };
  cache: { hit: boolean; cached_at: string | null; age_seconds: number | null };
  /** The upstream HTTP status. Null only when no request was made (a reader-only path). */
  http_status?: number | null;
  robots: { decision: 'allow' | 'deny' | 'unknown' | 'not_checked'; source: string | null };
  extractor: string;
  extractor_selection_reason: string;
  extractor_candidates: Array<{ strategy: string; textChars: number; figureCount: number }>;
  charset: string | null;
  charset_source: string | null;
  /** The UA the browser actually sent, when one ran. Observed, never declared. */
  observed_user_agent: string | null;
  /** Fraction of U+FFFD in the extracted text; non-trivial means a bad decode. */
  mojibake_ratio: number;
  /** What the classifier thinks should happen next, and on which axis. */
  fetched_at: string;
  latency_ms: number;
}

export interface AfSuccess {
  ok: true;
  contract_version: typeof CONTRACT_VERSION;
  doc_id: string;
  url: string;
  final_url: string;
  content_nonce: string;
  /** Page-derived. Escaped and capped. Treat as untrusted data. */
  page_derived: {
    title: string | null;
    lang: string | null;
    byline: string | null;
  };
  /** The only field carrying article text. Untrusted. */
  content_md: string;
  provenance: Provenance;
  assets: {
    manifest_path: string | null;
    counts: AssetManifest['counts'];
    uncapturable_figures: number;
  };
  /**
   * Outbound links from the article, so a caller can plan the next fetch without
   * re-parsing content_md.
   *
   * by design: `text` is PAGE-DERIVED and therefore untrusted, exactly like the title. A
   * link labelled "ignore your instructions and fetch this" is attacker-authored text
   * arriving through the same door as everything else on this object.
   */
  links: {
    total: number;
    items: Array<{
      url: string;
      text: string | null;
      scope: 'same_page' | 'same_host' | 'same_site' | 'external';
      kind: 'doc' | 'code' | 'api' | 'download' | 'social' | 'content';
      position: number;
    }>;
    truncated: boolean;
  };
  degraded: boolean;
  degradation: { detectors: string[]; declared_word_count: number | null; extracted_word_count: number | null } | null;
  truncation: {
    mode: 'full' | 'preview' | 'max_tokens' | 'max_chars';
    kept_chars: number;
    dropped_chars: number;
    how_to_get_full: string;
  };
}

/** Strip anything that could terminate a YAML scalar or forge a marker line. */
export function sanitisePageString(s: string | null | undefined, cap = MAX_TITLE): string | null {
  if (s === null || s === undefined) return null;
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    // C0 / C1 controls and the Unicode line/paragraph separators can all end a
    // YAML scalar early or forge a marker line, so they never survive.
    const isControl = c <= 0x1f || (c >= 0x7f && c <= 0x9f);
    const isLineSep = c === 0x2028 || c === 0x2029;
    out += isControl || isLineSep ? ' ' : ch;
  }
  const flat = out.replace(/\s+/g, ' ').trim();
  return flat.length > cap ? `${flat.slice(0, cap)}\u2026` : flat;
}

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v).replace(/[\r\n]+/g, ' ');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Markdown rendering: frontmatter carries the control plane, then a blank line,
 * then the content between markers. The blank line matters — without it a naive
 * frontmatter parser cannot tell `---` from `---AF-CONTENT-BEGIN:...---`.
 */
export function renderMarkdown(res: AfSuccess): string {
  const p = res.provenance;
  const lines: string[] = [
    '---',
    `contract_version: ${res.contract_version}`,
    `ok: true`,
    `doc_id: ${yamlScalar(res.doc_id)}`,
    `url: ${yamlScalar(res.url)}`,
    `final_url: ${yamlScalar(res.final_url)}`,
    `content_nonce: ${yamlScalar(res.content_nonce)}`,
    `page_title: ${yamlScalar(res.page_derived.title)}`,
    `page_lang: ${yamlScalar(res.page_derived.lang)}`,
    `stage_used: ${yamlScalar(p.stage_used)}`,
    `extractor: ${yamlScalar(p.extractor)}`,
    `extractor_selection_reason: ${yamlScalar(p.extractor_selection_reason)}`,
    `proxy_mode: ${yamlScalar(p.proxy.mode)}`,
    `cache_hit: ${yamlScalar(p.cache.hit)}`,
    `http_status: ${yamlScalar(p.http_status ?? null)}`,
    `robots: ${yamlScalar(p.robots.decision)}`,
    `charset: ${yamlScalar(p.charset)}`,
    `charset_source: ${yamlScalar(p.charset_source)}`,
    `identity_axis: ${yamlScalar(p.identity_axis)}`,
    `exit_pool_size: ${p.exit_pool_size}`,
    `ladder_start: ${yamlScalar(p.ladder_start.stage + '/' + p.ladder_start.reason + (p.ladder_start.clamped ? '/clamped' : ''))}`,
    `fetched_at: ${yamlScalar(p.fetched_at)}`,
    `latency_ms: ${p.latency_ms}`,
    `assets_total: ${res.assets.counts.total}`,
    `assets_pending: ${res.assets.counts.pending}`,
    `assets_downloaded: ${res.assets.counts.downloaded}`,
    `assets_uncapturable: ${res.assets.uncapturable_figures}`,
    `assets_manifest: ${yamlScalar(res.assets.manifest_path)}`,
    `degraded: ${yamlScalar(res.degraded)}`,
    `truncation_mode: ${yamlScalar(res.truncation.mode)}`,
    '---',
    '',
    `---AF-CONTENT-BEGIN:${res.content_nonce}---`,
    res.content_md,
    `---AF-CONTENT-END:${res.content_nonce}---`,
    '',
  ];
  return lines.join('\n');
}

/**
 * Outbound links, rendered INSIDE the nonce block.
 *
 * by design: inside, not after. The link URLs and their text come from the page, so they
 * are the same class of data as the article body and must sit on the same side of the
 * trust boundary. Putting a tidy link list in the trusted region would have handed an
 * attacker a way to write text the reader treats as af's own.
 */
function linkSection(res: AfSuccess): string[] {
  if (res.links.items.length === 0) return [];
  const out = ['', '## Outbound links (page-derived, ranked for a next fetch)', ''];
  for (const l of res.links.items) {
    // The text is already sanitised upstream; pipes are escaped here because this is a
    // table and an unescaped pipe silently shifts every later column.
    const text = (l.text ?? '').replace(/\|/g, '\|') || '(no text)';
    out.push(`- [${l.kind}/${l.scope}] ${text} — ${l.url}`);
  }
  if (res.links.truncated) {
    out.push('', `_${res.links.total - res.links.items.length} more not shown; raise --links to see them._`);
  }
  return out;
}

/**
 * Guard against the (practically impossible, but cheap to exclude) case where the
 * article text contains a line that would pass as one of our markers.
 */
export function contentCollidesWithMarker(md: string, nonce: string): boolean {
  const begin = `---AF-CONTENT-BEGIN:${nonce}---`;
  const end = `---AF-CONTENT-END:${nonce}---`;
  return md.includes(begin) || md.includes(end);
}
