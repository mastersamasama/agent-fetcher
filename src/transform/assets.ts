/**
 * Asset staking: find figures in extracted content, give each a stable id, and
 * rewrite them in place as `![alt](af://img/<id>)` placeholders.
 *
 * by design: stage 1 performs ZERO network IO. Sizes are therefore often unknown
 * here (modern layouts omit width/height), which is why `width`/`height` are
 * nullable and carry a `source` discriminator — a later probe fills them in.
 */
import { createHash } from 'node:crypto';

export const PLACEHOLDER_SCHEME = 'af://img/';

/** Kinds of figure we can encounter. Only `img` is retrievable at the HTTP stage. */
export type AssetKind = 'img' | 'canvas' | 'inline_svg' | 'css_background' | 'iframe';

export type AssetStatus =
  | 'pending'
  | 'downloaded'
  | 'failed'
  | 'skipped_filter'
  | 'robots_disallowed'
  | 'uncapturable_http';

export interface AssetPosition {
  /** 0-based index among all staked placeholders, in document order. */
  order: number;
  /** by design: advisory only. Not stable across extraction strategies. */
  block?: number;
}

export interface AssetRecord {
  id: string;
  kind: AssetKind;
  /**
   * The URL to actually request. Verbatim absolute form — signature and
   * rendition params are PRESERVED here, otherwise signed CDN URLs 403 and
   * rendition directives silently resolve to full-size originals.
   */
  fetch_url: string | null;
  /** Normalised form used only to derive `id` and to de-duplicate. */
  id_url: string | null;
  alt: string;
  caption: string | null;
  /** Every position this same asset appears at. Same src => same id => many positions. */
  positions: AssetPosition[];
  width: number | null;
  height: number | null;
  size_source: 'attr' | 'probe' | 'downloaded' | null;
  bytes: number | null;
  status: AssetStatus;
  status_reason: string | null;
  local_path: string | null;
  /** True when the URL carries an expiry/signature: replaying it later may 403. */
  replay_unsafe: boolean;
}

export interface AssetManifest {
  schema_version: 1;
  doc_id: string;
  source_url: string;
  final_url: string;
  /** Replayed by `af assets fetch` so hotlink-protected CDNs still serve us. */
  fetch_context: {
    referer: string;
    user_agent: string | null;
    proxy: string | null;
  };
  assets: AssetRecord[];
  counts: {
    total: number;
    pending: number;
    downloaded: number;
    failed: number;
    skipped: number;
    uncapturable: number;
  };
}

/** Query params that identify a *request*, not a *resource*. Stripped for identity. */
const IDENTITY_STRIP_PARAMS = [
  /^utm_/i,
  /^fbclid$/i,
  /^gclid$/i,
  /^ref$/i,
  /^sign$/i,
  /^signature$/i,
  /^token$/i,
  /^expires?$/i,
  /^x-amz-/i,
  /^auth_key$/i,
];

/**
 * Params that mean "this URL carries a deadline". Their presence makes deferred
 * download unsafe regardless of how faithfully we replay the fetch context,
 * because the binding is temporal rather than identity-based.
 */
const EXPIRY_MARKERS = [/^expires?$/i, /^x-amz-expires$/i, /^sign$/i, /^signature$/i, /^auth_key$/i, /^e$/i];

/**
 * by design: rendition directives (Alibaba OSS `x-oss-process`, Qiniu
 * `imageMogr2`/`imageView2`) are NOT stripped for identity — a thumbnail and a
 * full-size render of the same source are genuinely different assets, and
 * collapsing them would make one placeholder stand for two figures.
 */
export function normaliseForIdentity(absUrl: string): string {
  let u: URL;
  try {
    u = new URL(absUrl);
  } catch {
    return absUrl;
  }
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  const keep: [string, string][] = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (!IDENTITY_STRIP_PARAMS.some((re) => re.test(k))) keep.push([k, v]);
  }
  keep.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  u.search = '';
  for (const [k, v] of keep) u.searchParams.append(k, v);
  return u.toString();
}

export function hasExpiryMarker(absUrl: string): boolean {
  try {
    const u = new URL(absUrl);
    for (const k of u.searchParams.keys()) {
      if (EXPIRY_MARKERS.some((re) => re.test(k))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function assetId(idUrl: string): string {
  return createHash('sha1').update(idUrl).digest('hex').slice(0, 12);
}

export function docId(canonicalUrl: string): string {
  return createHash('sha256').update(canonicalUrl).digest('hex').slice(0, 12);
}

/**
 * Pick the URL an `<img>` actually points at, WITHOUT a layout engine.
 *
 * by design: `currentSrc` is deliberately absent from this chain. It only exists
 * once a browser has done layout, so including it would make the same figure
 * hash differently depending on which acquisition stage served the page — and
 * asset ids must be stage-invariant.
 */
export function resolveSrc(attrs: Record<string, string | null>): string | null {
  const srcset = attrs['srcset'] ?? attrs['data-srcset'];
  if (srcset) {
    const best = pickLargestFromSrcset(srcset);
    if (best) return best;
  }
  for (const k of ['data-src', 'data-original', 'data-actualsrc', 'data-lazy-src', 'src']) {
    const v = attrs[k];
    if (v && !v.startsWith('data:')) return v;
  }
  return null;
}

/**
 * srcset candidate selection with no `sizes` evaluation available.
 * Prefers the largest `w` descriptor; falls back to largest `x`; else first entry.
 *
 * by design: parsed per the HTML srcset grammar (a URL is a run of non-whitespace
 * characters, and a trailing comma ends the candidate) rather than by splitting on
 * commas. Comma-splitting shreds `data:` URIs, which are exactly what lazy-loading
 * pages put in `srcset` alongside the real image.
 */
export function pickLargestFromSrcset(srcset: string): string | null {
  const tokens = srcset.split(/\s+/).filter(Boolean);
  const cands: Array<{ url: string; w: number | null; x: number | null }> = [];
  for (let i = 0; i < tokens.length; i++) {
    let url = tokens[i]!;
    const endsCandidate = url.endsWith(',');
    if (endsCandidate) url = url.replace(/,+$/, '');
    if (!url) continue;
    let w: number | null = null;
    let x: number | null = null;
    if (!endsCandidate) {
      const next = tokens[i + 1];
      if (next) {
        const bare = next.replace(/,+$/, '');
        const mw = /^(\d+)w$/.exec(bare);
        const mx = /^([\d.]+)x$/.exec(bare);
        if (mw?.[1]) {
          w = Number(mw[1]);
          i++;
        } else if (mx?.[1]) {
          x = Number(mx[1]);
          i++;
        }
      }
    }
    cands.push({ url, w, x });
  }
  const usable = cands.filter((c) => c.url && !c.url.startsWith('data:'));
  if (usable.length === 0) return null;
  return pickBest(usable);
}

function pickBest(cands: Array<{ url: string; w: number | null; x: number | null }>): string | null {
  if (cands.length === 0) return null;
  const withW = cands.filter((c) => c.w !== null);
  if (withW.length > 0) {
    return withW.reduce((a, b) => ((b.w ?? 0) > (a.w ?? 0) ? b : a)).url;
  }
  const withX = cands.filter((c) => c.x !== null);
  if (withX.length > 0) {
    return withX.reduce((a, b) => ((b.x ?? 0) > (a.x ?? 0) ? b : a)).url;
  }
  return cands[0]?.url ?? null;
}

export function absolutise(src: string, baseUrl: string): string | null {
  try {
    return new URL(src, baseUrl).toString();
  } catch {
    return null;
  }
}

function parseIntOrNull(v: string | null | undefined): number | null {
  if (!v) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Minimum rendered box for a non-`<img>` element to count as a *figure* rather
 * than an icon.
 *
 * by design: without this floor, `uncapturable_figures` is non-zero on nearly
 * every page, because inline `<svg>` is how modern sites draw icons. That would
 * make the HTTP stage almost never terminal and wreck the cost model.
 */
const FIGURE_MIN_W = 200;
const FIGURE_MIN_H = 150;

/** Elements whose descendants are interactive chrome, never article figures. */
const CHROME_ANCESTORS = new Set(['A', 'BUTTON', 'NAV', 'HEADER', 'FOOTER', 'ASIDE']);

function insideChrome(el: MinimalElement): boolean {
  let n = el.parentElement;
  while (n) {
    if (CHROME_ANCESTORS.has(n.tagName.toUpperCase())) return true;
    n = n.parentElement;
  }
  return false;
}

/** The slice of the DOM API this module needs — keeps it testable without a browser. */
export interface MinimalElement {
  tagName: string;
  parentElement: MinimalElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelectorAll(sel: string): Iterable<MinimalElement>;
  replaceWith(...nodes: unknown[]): void;
  readonly attributes?: ArrayLike<{ name: string; value: string }>;
}

function attrMap(el: MinimalElement): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const attrs = el.attributes;
  if (attrs) {
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i];
      if (a) out[a.name.toLowerCase()] = a.value;
    }
  }
  return out;
}

export interface StakeResult {
  assets: AssetRecord[];
  /** Number of figures we detected but cannot retrieve at the HTTP stage. */
  uncapturable: number;
}

/**
 * Walk the extracted content root, register every figure, and rewrite `<img>`
 * elements in place so that markdown conversion emits our placeholder instead of
 * the upstream URL.
 */
export function stakeAssets(root: MinimalElement, baseUrl: string, doc: { createElement(tag: string): MinimalElement }): StakeResult {
  const byId = new Map<string, AssetRecord>();
  let order = 0;

  const register = (rec: Omit<AssetRecord, 'positions'>): AssetRecord => {
    const existing = byId.get(rec.id);
    if (existing) {
      existing.positions.push({ order: order++ });
      // keep the richer alt if we had none
      if (!existing.alt && rec.alt) existing.alt = rec.alt;
      return existing;
    }
    const created: AssetRecord = { ...rec, positions: [{ order: order++ }] };
    byId.set(rec.id, created);
    return created;
  };

  // --- <img> : retrievable ---
  for (const el of root.querySelectorAll('img')) {
    const attrs = attrMap(el);
    const rawSrc = resolveSrc(attrs);
    const abs = rawSrc ? absolutise(rawSrc, baseUrl) : null;
    const idUrl = abs ? normaliseForIdentity(abs) : null;
    const id = idUrl ? assetId(idUrl) : assetId(`unresolved:${order}`);
    const alt = attrs['alt'] ?? '';
    const rec = register({
      id,
      kind: 'img',
      fetch_url: abs,
      id_url: idUrl,
      alt,
      caption: null,
      width: parseIntOrNull(attrs['width']),
      height: parseIntOrNull(attrs['height']),
      size_source: attrs['width'] || attrs['height'] ? 'attr' : null,
      bytes: null,
      status: abs ? 'pending' : 'failed',
      status_reason: abs ? null : 'unresolvable_src',
      local_path: null,
      replay_unsafe: abs ? hasExpiryMarker(abs) : false,
    });
    // Rewrite in place: turndown will now emit ![alt](af://img/<id>)
    el.setAttribute('src', `${PLACEHOLDER_SCHEME}${rec.id}`);
    el.removeAttribute('srcset');
    el.removeAttribute('data-src');
    el.removeAttribute('data-original');
    el.removeAttribute('data-actualsrc');
    if (!el.getAttribute('alt')) el.setAttribute('alt', '');
  }

  // --- figures we can see but cannot fetch over plain HTTP ---
  let uncapturable = 0;
  const markUncapturable = (el: MinimalElement, kind: AssetKind, note: string) => {
    if (insideChrome(el)) return;
    const w = parseIntOrNull(el.getAttribute('width'));
    const h = parseIntOrNull(el.getAttribute('height'));
    // Only count things big enough to be a figure. Unknown size counts as a
    // figure for canvas/iframe (they are never icons) but not for svg.
    const sizeUnknown = w === null && h === null;
    const bigEnough =
      (w !== null && w >= FIGURE_MIN_W) || (h !== null && h >= FIGURE_MIN_H) || (sizeUnknown && kind !== 'inline_svg');
    if (!bigEnough) return;
    uncapturable++;
    const id = assetId(`${kind}:${note}:${order}`);
    register({
      id,
      kind,
      fetch_url: null,
      id_url: null,
      alt: el.getAttribute('aria-label') ?? el.getAttribute('title') ?? '',
      caption: null,
      width: w,
      height: h,
      size_source: w || h ? 'attr' : null,
      bytes: null,
      status: 'uncapturable_http',
      status_reason: note,
      local_path: null,
      replay_unsafe: false,
    });
  };

  for (const el of root.querySelectorAll('canvas')) markUncapturable(el, 'canvas', 'canvas_rendered');
  for (const el of root.querySelectorAll('svg')) markUncapturable(el, 'inline_svg', 'inline_svg');
  for (const el of root.querySelectorAll('iframe')) markUncapturable(el, 'iframe', 'embedded_frame');

  void doc; // reserved: future placeholder node insertion for non-img kinds

  return { assets: [...byId.values()], uncapturable };
}

export function countsOf(assets: AssetRecord[]): AssetManifest['counts'] {
  const c = { total: assets.length, pending: 0, downloaded: 0, failed: 0, skipped: 0, uncapturable: 0 };
  for (const a of assets) {
    if (a.status === 'pending') c.pending++;
    else if (a.status === 'downloaded') c.downloaded++;
    else if (a.status === 'failed') c.failed++;
    else if (a.status === 'uncapturable_http') c.uncapturable++;
    else c.skipped++;
  }
  return c;
}
