// Compare extraction strategies on image survival vs text completeness.
// Hypothesis: text-density wins the "most text" contest but strips <img>;
// readability / selector paths preserve them. If true, strategy selection must be
// image-aware, not text-length-only.
import { httpFetch, extractFromHtml, htmlToMarkdown } from '@teng-lin/agent-fetch';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

const URL_ = process.argv[2] ?? 'https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html';
const r = await httpFetch(URL_, { timeout: 30000, includeRawHtml: true });
const raw = r.rawHtml ?? '';

const cnt = (h, re) => (h?.match(re) || []).length;
const IMG = /<img\b/gi;
const MDIMG = /!\[[^\]]*\]\([^)]+\)/g;

const rows = [];

function record(name, contentHtml, markdown, extra = {}) {
  rows.push({
    strategy: name,
    content_html_bytes: contentHtml?.length ?? 0,
    text_chars: contentHtml ? contentHtml.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().length : 0,
    content_imgs: cnt(contentHtml, IMG),
    md_chars: markdown?.length ?? 0,
    md_inline_imgs: (markdown?.match(MDIMG) || []).length,
    ...extra,
  });
}

// 1. default multi-strategy (whatever wins)
const def = await extractFromHtml(raw, URL_);
record(`default(${def?.method})`, def?.content ?? '', def?.markdown ?? '');

// 2. forced selector extraction on the article container
for (const sel of ['.vp-page-content', '[vp-content]', '.vp-post-content', 'main', 'article']) {
  try {
    const e = await extractFromHtml(raw, URL_, { targetSelector: sel });
    record(`selector:${sel} -> ${e?.method}`, e?.content ?? '', e?.markdown ?? '', {
      media_images: (e?.media ?? []).filter((m) => m.type === 'image').length,
    });
  } catch (err) {
    rows.push({ strategy: `selector:${sel}`, error: String(err).slice(0, 120) });
  }
}

// 3. Mozilla Readability directly (the library agent-fetch already depends on)
try {
  const { document } = parseHTML(raw);
  const reader = new Readability(document, { charThreshold: 100 });
  const art = reader.parse();
  const rHtml = art?.content ?? '';
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  td.use(gfm);
  const rMd = rHtml ? td.turndown(rHtml) : '';
  record('readability(direct)+turndown', rHtml, rMd);
} catch (err) {
  rows.push({ strategy: 'readability(direct)', error: String(err).slice(0, 200) });
}

// 4. htmlToMarkdown applied to the RAW article region (no extraction at all)
try {
  const { document } = parseHTML(raw);
  const node =
    document.querySelector('[vp-content]') ||
    document.querySelector('.vp-page-content') ||
    document.querySelector('main');
  const h = node?.innerHTML ?? '';
  const m = h ? await htmlToMarkdown(h, URL_) : '';
  record('raw-region+htmlToMarkdown', h, typeof m === 'string' ? m : (m?.markdown ?? ''));
} catch (err) {
  rows.push({ strategy: 'raw-region+htmlToMarkdown', error: String(err).slice(0, 200) });
}

console.log(JSON.stringify({ url: URL_, raw_imgs: cnt(raw, IMG), rows }, null, 2));
