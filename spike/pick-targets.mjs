// Choose the validation targets by MEASUREMENT: run candidates through af's own
// classifier and keep the ones that actually exhibit the behaviour each slot needs.
// A target list filled in by guesswork verifies nothing.
import { transportFetch } from '../dist/transport/client.js';
import { extract } from '../dist/transform/extract.js';
import { classify } from '../dist/acquire/detect.js';

const CANDIDATES = {
  'P2 challenge': [
    'https://nopecha.com/demo/cloudflare',
    'https://www.g2.com/products/asana/reviews',
  ],
  'P1 hard login wall': [
    'https://www.linkedin.com/feed/',
    'https://x.com/home',
    'https://www.instagram.com/explore/',
  ],
  'P7 soft paywall / truncation': [
    'https://medium.com/@karpathy/software-2-0-a64152b37c35',
    'https://blog.csdn.net/qq_35128926/article/details/111150210',
    'https://www.economist.com/leaders',
  ],
  'P4 canvas / interactive figures': [
    'https://echarts.apache.org/examples/en/editor.html?c=line-simple',
    'https://plotly.com/javascript/line-charts/',
    'https://observablehq.com/@observablehq/plot',
  ],
  'P6 forum with its own search': [
    'https://discuss.pytorch.org/t/how-to-debug-nan-loss/74294',
    'https://news.ycombinator.com/item?id=24107038',
  ],
};

for (const [slot, urls] of Object.entries(CANDIDATES)) {
  console.log(`\n### ${slot}`);
  for (const url of urls) {
    try {
      const r = await transportFetch({ url, timeout: 20000, includeRawHtml: true });
      const raw = r.rawHtml ?? '';
      const out = raw
        ? await extract(raw, r.url, {
            contentHtml: r.content,
            method: r.extractionMethod,
            title: r.title,
            lang: r.lang,
            byline: r.byline,
            declaredWordCount: r.declaredWordCount,
            isAccessibleForFree: r.isAccessibleForFree,
          })
        : null;
      const text = out?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';
      const cls = classify({
        status: r.statusCode ?? 0,
        headers: {},
        rawHtml: raw,
        extractedText: text,
        declaredWordCount: out?.declaredWordCount ?? r.declaredWordCount,
        extractedWordCount: r.extractedWordCount,
        isAccessibleForFree: out?.isAccessibleForFree ?? r.isAccessibleForFree,
      });
      const detail =
        cls.kind === 'challenge'
          ? `vendor=${cls.vendor}`
          : cls.kind === 'soft_degraded' || cls.kind === 'auth_required'
            ? cls.detectors.join('+')
            : '';
      console.log(
        `  ${String(r.statusCode ?? '-').padStart(3)}  raw=${String(raw.length).padStart(7)}  text=${String(text.length).padStart(6)}  ` +
          `figs=${String(out?.assets.length ?? 0).padStart(2)}  uncap=${String(out?.uncapturableFigures ?? 0).padStart(2)}  ` +
          `-> ${cls.kind.padEnd(13)} ${detail}\n       ${url}`,
      );
    } catch (e) {
      console.log(`  ERR  ${url} :: ${String(e).slice(0, 80)}`);
    }
  }
}
