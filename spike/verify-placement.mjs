// Verify the readability path preserves figures AT POSITION with their alt text,
// and identify which raw <img> are content figures vs site chrome.
import { httpFetch } from '@teng-lin/agent-fetch';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

const URL_ = process.argv[2] ?? 'https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html';
const r = await httpFetch(URL_, { timeout: 30000, includeRawHtml: true });
const raw = r.rawHtml ?? '';

const { document } = parseHTML(raw);

// every raw img with its ancestor chain, so we can see what is chrome vs body
const allImgs = [...document.querySelectorAll('img')].map((el) => {
  const chain = [];
  let n = el.parentElement;
  for (let i = 0; i < 4 && n; i++, n = n.parentElement) {
    chain.push(n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).split(/\s+/)[0] : ''));
  }
  return { src: (el.getAttribute('src') || '').slice(0, 70), alt: el.getAttribute('alt') || '', chain: chain.join(' < ') };
});

const art = new Readability(parseHTML(raw).document, { charThreshold: 100 }).parse();
const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
td.use(gfm);
const md = art?.content ? td.turndown(art.content) : '';

// pull the markdown image lines with surrounding context to prove positional fidelity
const lines = md.split('\n');
const imgLines = [];
lines.forEach((l, i) => {
  const m = l.match(/!\[([^\]]*)\]\(([^)]+)\)/);
  if (m) {
    imgLines.push({
      line: i,
      alt: m[1],
      src: m[2].slice(0, 62),
      prev_text: (lines.slice(Math.max(0, i - 3), i).find((x) => x.trim() && !x.startsWith('!')) || '').slice(0, 70),
      next_text: (lines.slice(i + 1, i + 4).find((x) => x.trim() && !x.startsWith('!')) || '').slice(0, 70),
    });
  }
});

console.log(
  JSON.stringify(
    {
      raw_img_total: allImgs.length,
      raw_img_inventory: allImgs,
      readability_md_images: imgLines.length,
      md_image_placement: imgLines,
      md_total_chars: md.length,
      md_heading_count: (md.match(/^#{1,4} /gm) || []).length,
    },
    null,
    2,
  ),
);
