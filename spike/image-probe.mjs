// The decisive M0.5 measurement: does the raw page carry figures, and does
// extraction preserve them at position? This directly tests the image differentiator.
import { httpFetch, extractFromHtml } from '@teng-lin/agent-fetch';

const URL_ = process.argv[2] ?? 'https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html';

const r = await httpFetch(URL_, { timeout: 30000, includeRawHtml: true });
const raw = r.rawHtml ?? '';

function tags(html, re) {
  return (html.match(re) || []).length;
}

// pull every img-ish tag out of raw html with its attributes
const imgTagRe = /<img\b[^>]*>/gi;
const rawImgs = raw.match(imgTagRe) || [];

function attrsOf(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-\w:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return out;
}
const rawImgAttrs = rawImgs.map(attrsOf);
const attrKeyFreq = {};
for (const a of rawImgAttrs) for (const k of Object.keys(a)) attrKeyFreq[k] = (attrKeyFreq[k] || 0) + 1;

// Which images look like content figures vs chrome/icons?
const withRealSrc = rawImgAttrs.filter((a) => a.src && !a.src.startsWith('data:'));
const dataOnly = rawImgAttrs.filter((a) => !a.src || a.src.startsWith('data:'));

// now: independently run extraction on the raw html and see each strategy's image survival
let extracted = null;
try {
  extracted = await extractFromHtml(raw, URL_);
} catch (e) {
  extracted = { _threw: String(e) };
}
const contentHtml = extracted?.content ?? '';
const md = extracted?.markdown ?? r.markdown ?? '';

const report = {
  url: URL_,
  raw_html_bytes: raw.length,
  raw_counts: {
    img: rawImgs.length,
    picture: tags(raw, /<picture\b/gi),
    figure: tags(raw, /<figure\b/gi),
    canvas: tags(raw, /<canvas\b/gi),
    svg: tags(raw, /<svg\b/gi),
    iframe: tags(raw, /<iframe\b/gi),
    srcset_attr: tags(raw, /\bsrcset\s*=/gi),
    lazy_attr: tags(raw, /\bdata-(src|original|actualsrc|lazy|lazy-src)\s*=/gi),
    noscript: tags(raw, /<noscript\b/gi),
  },
  raw_img_attr_frequency: attrKeyFreq,
  raw_img_with_real_src: withRealSrc.length,
  raw_img_data_or_missing_src: dataOnly.length,
  sample_raw_img_tags: rawImgs.slice(0, 8),

  extraction_from_raw: {
    method: extracted?.method ?? null,
    content_html_bytes: contentHtml.length,
    content_img_tags: tags(contentHtml, /<img\b/gi),
    content_figure_tags: tags(contentHtml, /<figure\b/gi),
    media_images: (extracted?.media ?? []).filter((m) => m.type === 'image').length,
    media_all: (extracted?.media ?? []).length,
    media_sample: (extracted?.media ?? []).slice(0, 8),
    markdown_inline_images: (md.match(/!\[[^\]]*\]\([^)]+\)/g) || []).length,
    declaredWordCount: extracted?.declaredWordCount ?? null,
    isAccessibleForFree: extracted?.isAccessibleForFree ?? null,
  },

  // does the article body region in RAW html contain the images?
  // find the largest <div>/<article> chunk and see
  raw_img_context_sample: rawImgs.slice(0, 3).map((t) => {
    const i = raw.indexOf(t);
    return raw.slice(Math.max(0, i - 160), i + t.length + 80).replace(/\s+/g, ' ');
  }),
};

console.log(JSON.stringify(report, null, 2));
