// M0.5 control group — measure @teng-lin/agent-fetch alone on the validation target.
// Reports format-independent retrieval metrics (per r2 finding: the gate must be
// measurable by a tool that does not emit af's own output format).
// NOTE (D-06 limitation): extractMedia / extractMediaFromElement are exported from
// dist/extract/index.js but NOT re-exported from the package root, and the "exports"
// map only exposes ".". So they are unreachable without vendoring/patching.
// httpFetch's FetchResult.media covers the need for this spike.
import { httpFetch } from '@teng-lin/agent-fetch';

const URL_ = process.argv[2] ?? 'https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html';

// crude token estimate: CJK chars ~1 token each, latin ~4 chars/token
function estTokens(s) {
  if (!s) return 0;
  const cjk = (s.match(/[㐀-鿿豈-﫿　-〿]/g) || []).length;
  const rest = s.length - cjk;
  return Math.round(cjk + rest / 4);
}

const t0 = Date.now();
let r;
try {
  r = await httpFetch(URL_, { timeout: 30000 });
} catch (e) {
  console.log(JSON.stringify({ ok: false, threw: String(e) }, null, 2));
  process.exit(1);
}
const elapsed = Date.now() - t0;

const raw = r.rawHtml ?? '';
// count <img>-like sources in the RAW page (upper bound on figures present)
const rawImgTags = (raw.match(/<img\b/gi) || []).length;
const rawPictureTags = (raw.match(/<picture\b/gi) || []).length;
const rawFigureTags = (raw.match(/<figure\b/gi) || []).length;
const rawCanvas = (raw.match(/<canvas\b/gi) || []).length;
const rawInlineSvg = (raw.match(/<svg\b/gi) || []).length;
const rawIframe = (raw.match(/<iframe\b/gi) || []).length;
const rawLazyAttrs = (raw.match(/\bdata-(src|original|actualsrc|lazy-src)\s*=/gi) || []).length;
const rawSrcset = (raw.match(/\bsrcset\s*=/gi) || []).length;

const media = r.media ?? [];
const images = media.filter((m) => m.type === 'image');
const md = r.markdown ?? '';
// how many images does the MARKDOWN itself carry inline, at position?
const mdInlineImages = (md.match(/!\[[^\]]*\]\([^)]+\)/g) || []).length;

// count <img> inside the EXTRACTED content html — tells us whether the extracted
// subtree still carries images (i.e. whether staking placeholders on it is possible)
const contentImgTags = ((r.content ?? '').match(/<img\b/gi) || []).length;

const report = {
  ok: r.success,
  url: URL_,
  status: r.statusCode ?? null,
  latency_ms: elapsed,
  error: r.error ?? null,
  suggestedAction: r.suggestedAction ?? null,
  hint: r.hint ?? null,

  extraction: {
    method: r.extractionMethod ?? null,
    title: r.title ?? null,
    lang: r.lang ?? null,
    siteName: r.siteName ?? null,
    publishedTime: r.publishedTime ?? null,
    byline: r.byline ?? null,
  },

  // --- truncation / paywall signals that already exist upstream ---
  degradation_signals: {
    isAccessibleForFree: r.isAccessibleForFree ?? null,
    declaredWordCount: r.declaredWordCount ?? null,
    extractedWordCount: r.extractedWordCount ?? null,
    ratio:
      r.declaredWordCount && r.extractedWordCount
        ? +(r.extractedWordCount / r.declaredWordCount).toFixed(3)
        : null,
  },

  sizes: {
    raw_html_bytes: raw.length,
    extracted_content_html_bytes: (r.content ?? '').length,
    text_chars: (r.textContent ?? '').length,
    markdown_chars: md.length,
    markdown_est_tokens: estTokens(md),
    raw_html_est_tokens: estTokens(raw),
    token_reduction_vs_raw:
      raw.length > 0 ? +(1 - estTokens(md) / estTokens(raw)).toFixed(3) : null,
  },

  images: {
    raw_img_tags: rawImgTags,
    raw_picture_tags: rawPictureTags,
    raw_figure_tags: rawFigureTags,
    raw_lazy_attrs: rawLazyAttrs,
    raw_srcset_attrs: rawSrcset,
    media_array_images: images.length,
    extracted_content_img_tags: contentImgTags,
    markdown_inline_images: mdInlineImages,
    first_5_media: images.slice(0, 5),
  },

  uncapturable_present_in_raw: {
    canvas: rawCanvas,
    inline_svg: rawInlineSvg,
    iframe: rawIframe,
  },

  text_head: (r.textContent ?? '').slice(0, 300),
  text_tail: (r.textContent ?? '').slice(-300),
  markdown_head: md.slice(0, 600),
};

console.log(JSON.stringify(report, null, 2));
