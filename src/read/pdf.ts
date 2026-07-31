/**
 * PDF reader, built on mupdf.
 *
 * WHY mupdf AND NOT THE UPSTREAM PATH: `@teng-lin/agent-fetch` reports
 * `extractionMethod: pdf-parse` and recovers ZERO text — measured on four PDFs (arxiv
 * 1706.03762, arxiv 2005.11401, w3.org/TR/PNG, pdfobject sample), where it emits only
 * `-- 1 of 15 --` page markers. mupdf recovered 8938 characters from the first three pages
 * of the first of those. That is not a tuning difference; the two are on opposite sides of
 * "works".
 *
 * WHY FIGURES ARE RENDERED, NOT EXTRACTED: the obvious approach is to pull embedded image
 * objects out of the PDF. Measured on the same paper, that finds the wrong things — a
 * scientific figure is normally a VECTOR drawing (paths and text, no raster object at
 * all), so an extract-embedded-images pass returns nothing for exactly the figures a
 * reader cares about. mupdf's structured text reports `image` BLOCKS with bounding boxes
 * whether the content is raster or vector, so rendering that rectangle captures the figure
 * as drawn. Verified by rendering the Transformer architecture diagram out of page 3.
 *
 * by design: the page's blocks are walked IN ORDER, so a figure is emitted between the
 * paragraphs it sits between. Collecting all text then appending all images would produce
 * a document where no caption is next to its figure — the exact failure this project
 * already measured and fixed on the HTML path.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AssetRecord } from '../transform/assets.js';
import type { ReadOutcome, ReaderContext } from './types.js';

/** Below this, a "figure" is a rule, a bullet glyph or a logo — not content. */
const MIN_FIGURE_W = 60;
const MIN_FIGURE_H = 60;

/**
 * Render scale.
 *
 * by design: 2x. A figure in a paper is typically 200-400pt wide; at 1x the rendered PNG is
 * too coarse to read axis labels, which is most of what a caller wants from a chart. 2x
 * measured at 436x644 and 68 KB for a full-column diagram — cheap enough to always do.
 */
const FIGURE_SCALE = 2;

interface Block {
  type: string;
  bbox: { x: number; y: number; w: number; h: number };
  lines?: Array<{ text?: string; spans?: Array<{ text?: string }> }>;
}

function blockText(b: Block): string {
  if (!b.lines) return '';
  return b.lines
    .map((l) => l.text ?? (l.spans ?? []).map((s) => s.text ?? '').join(''))
    .join('\n')
    .trim();
}

/**
 * Is this line a heading?
 *
 * by design: a deliberately conservative heuristic, and it only ever ADDS a `##`. Getting
 * it wrong costs a wrongly-styled line; trying to reconstruct the real outline from font
 * sizes across arbitrary PDFs is a much larger problem that would fail silently and often.
 */
function looksLikeHeading(text: string): boolean {
  if (text.length > 90 || text.includes('\n')) return false;
  // "3 Model Architecture", "3.2 Attention", "Abstract", "References"
  return (
    /^\d+(\.\d+)*\s+\S/.test(text) ||
    /^(abstract|introduction|references|acknowledg|conclusion|appendix|related work)\b/i.test(text)
  );
}

export async function readPdf(bytes: Uint8Array, ctx: ReaderContext): Promise<ReadOutcome> {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf') as {
    countPages(): number;
    loadPage(i: number): unknown;
  };

  const pageCount = doc.countPages();
  const parts: string[] = [];
  const assets: AssetRecord[] = [];
  let textChars = 0;
  const started = Date.now();
  let truncatedAtPage: number | null = null;

  await mkdir(ctx.assetsDir, { recursive: true });

  for (let i = 0; i < pageCount; i += 1) {
    // The deadline is checked per page rather than per document: a 400-page report should
    // return the pages it managed with an honest note, not nothing at all.
    if (Date.now() - started > ctx.deadlineMs) {
      truncatedAtPage = i;
      break;
    }
    const page = doc.loadPage(i) as {
      toStructuredText(opts: string): { asJSON(): string };
      run(dev: unknown, m: unknown): void;
    };

    let blocks: Block[] = [];
    try {
      blocks = (JSON.parse(page.toStructuredText('preserve-whitespace,preserve-images').asJSON()).blocks ??
        []) as Block[];
    } catch {
      continue;
    }

    for (const b of blocks) {
      if (b.type === 'text') {
        const t = blockText(b);
        if (!t) continue;
        textChars += t.length;
        parts.push(looksLikeHeading(t) ? `## ${t}` : t);
        continue;
      }
      if (b.type !== 'image') continue;
      const { x, y, w, h } = b.bbox;
      if (w < MIN_FIGURE_W || h < MIN_FIGURE_H) continue;

      try {
        const s = FIGURE_SCALE;
        const rect = [x * s, y * s, (x + w) * s, (y + h) * s];
        const px = new (mupdf as unknown as { Pixmap: new (cs: unknown, r: number[], a: boolean) => unknown }).Pixmap(
          (mupdf as unknown as { ColorSpace: { DeviceRGB: unknown } }).ColorSpace.DeviceRGB,
          rect,
          true,
        ) as { clear(v: number): void; asPNG(): Uint8Array; getWidth(): number; getHeight(): number };
        // Cleared to white first: a PDF figure normally has no background of its own, and
        // an un-cleared pixmap renders the transparent area as black, which turns a
        // line chart into an unreadable slab.
        px.clear(255);
        const dev = new (mupdf as unknown as { DrawDevice: new (m: unknown, p: unknown) => unknown }).DrawDevice(
          (mupdf as unknown as { Matrix: { scale(a: number, b: number): unknown } }).Matrix.scale(s, s),
          px,
        ) as { close(): void };
        page.run(dev, (mupdf as unknown as { Matrix: { identity: unknown } }).Matrix.identity);
        dev.close();

        const png = Buffer.from(px.asPNG());
        const id = createHash('sha256').update(png).digest('hex').slice(0, 12);
        const file = join(ctx.assetsDir, `${id}.png`);
        await writeFile(file, png);
        assets.push({
          id,
          kind: 'img',
          // The page it came from IS its provenance; a PDF figure has no src URL, and a
          // fabricated one would be replayed by `af assets fetch` and 404.
          fetch_url: null,
          id_url: `${ctx.sourceUrl}#page=${i + 1}&fig=${id}`,
          alt: `figure on page ${i + 1}`,
          caption: null,
          positions: [{ order: assets.length }],
          width: px.getWidth(),
          height: px.getHeight(),
          // Not a guess and not a probe: these bytes were rendered here, so the dimensions
          // and size are exact.
          size_source: 'downloaded',
          bytes: png.length,
          status: 'downloaded',
          status_reason: null,
          local_path: file,
          replay_unsafe: false,
        });
        // Emitted HERE, between the surrounding paragraphs — the point of walking in order.
        parts.push(`![figure on page ${i + 1}](af://img/${id})`);
      } catch {
        // A figure that will not render must not take the document down with it.
      }
    }
    parts.push(''); // page break as a blank line, so blocks never run together
  }

  const markdown = parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();

  return {
    format: 'pdf',
    reader: 'mupdf',
    markdown:
      truncatedAtPage === null
        ? markdown
        : `${markdown}\n\n_Stopped at page ${truncatedAtPage} of ${pageCount}: the deadline was reached. Raise --deadline for the rest._`,
    assets,
    // A PDF's internal links are page destinations, not URLs, and following them means
    // nothing to a crawler. Reported as none rather than as fabricated URLs.
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: { pages: pageCount, figures: assets.length, text_chars: textChars },
    // The honest signal for a scanned document. OCR is deliberately not built, so this is
    // reported to the caller instead of guessed at.
    emptyReason: textChars < 200 ? 'no_text_layer' : null,
  };
}
