/**
 * Office readers: docx, xlsx, pptx.
 *
 * by design: THREE different libraries rather than one that claims all of them. The
 * formats share only a zip container; what a reader must do with each is unrelated —
 * docx is a flowing document with inline images, xlsx is a grid whose value is the
 * numbers, pptx is a sequence of slides. A single "office parser" necessarily reduces all
 * three to a text blob, which is precisely the loss this project exists to avoid.
 *
 * Measured on a real 1.3 MB docx: mammoth returned 9257 characters AND the bytes of 4
 * embedded images. That image capability is the deciding factor — a text-only reader would
 * silently drop every diagram in every specification document.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AssetRecord } from '../transform/assets.js';
import type { ReadOutcome, ReaderContext } from './types.js';
import { extractLinks } from '../transform/links.js';

function assetFrom(
  buf: Buffer,
  contentType: string,
  order: number,
  alt: string,
  sourceUrl: string,
  dir: string,
): { record: AssetRecord; file: string } {
  const id = createHash('sha256').update(buf).digest('hex').slice(0, 12);
  const ext = contentType.includes('png') ? 'png' : contentType.includes('gif') ? 'gif' : contentType.includes('svg') ? 'svg' : 'jpg';
  const file = join(dir, `${id}.${ext}`);
  return {
    file,
    record: {
      id,
      kind: 'img',
      // Embedded in the document; there is no URL to re-request and inventing one would
      // be replayed by the asset fetcher and 404.
      fetch_url: null,
      id_url: `${sourceUrl}#embedded=${id}`,
      alt,
      caption: null,
      positions: [{ order }],
      width: null,
      height: null,
      size_source: 'downloaded',
      bytes: buf.length,
      status: 'downloaded',
      status_reason: null,
      local_path: file,
      replay_unsafe: false,
    },
  };
}

export async function readDocx(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  const mammoth = await import('mammoth');
  const TurndownService = (await import('turndown')).default;
  // @ts-expect-error -- no bundled types, same as transform/extract.ts
  const { gfm } = await import('turndown-plugin-gfm');

  await mkdir(ctx.assetsDir, { recursive: true });
  const assets: AssetRecord[] = [];

  const result = await mammoth.convertToHtml(
    { buffer: bytes },
    {
      // The whole reason mammoth was chosen: it hands over the image BYTES, so a figure in
      // a spec document survives into the markdown instead of becoming a hole.
      convertImage: mammoth.images.imgElement(async (image) => {
        const buf = Buffer.from(await image.read('base64'), 'base64');
        // mammoth's Image type omits altText although the value is present at runtime;
        // an alt that reads "embedded image 3" is far worse than the document's own.
        const alt = (image as unknown as { altText?: string }).altText ?? `embedded image ${assets.length + 1}`;
        const { record, file } = assetFrom(buf, image.contentType ?? 'image/png', assets.length, alt, ctx.sourceUrl, ctx.assetsDir);
        await writeFile(file, buf);
        assets.push(record);
        // The af:// placeholder is the same contract the HTML path stakes, so downstream
        // asset handling needs no notion of where the document came from.
        return { src: `af://img/${record.id}`, alt };
      }),
    },
  );

  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  td.use(gfm);
  const markdown = td.turndown(result.value);
  const text = result.value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  return {
    format: 'docx',
    reader: 'mammoth',
    markdown,
    assets,
    links: extractLinks(result.value, ctx.sourceUrl),
    title: null,
    lang: null,
    byline: null,
    meta: {
      images: assets.length,
      text_chars: text.length,
      // Surfaced rather than swallowed: mammoth reports unsupported constructs, and a
      // document full of them has silently lost content the reader should know about.
      conversion_warnings: result.messages.length,
    },
    emptyReason: text.length < 20 && assets.length === 0 ? 'no_text_layer' : null,
  };
}

/**
 * xlsx.
 *
 * by design: emitted as GFM tables, one per sheet, with the FORMULA RESULT rather than the
 * formula. A caller reading a spreadsheet wants the numbers; `=SUM(B2:B40)` is not an
 * answer. The formula is still noted in the cell when it produced no cached value, because
 * that means the file was never opened by a spreadsheet application and nobody can supply
 * the number without evaluating it.
 */
export async function readXlsx(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);

  const parts: string[] = [];
  let cells = 0;
  const sheetNames: string[] = [];
  /** Wide grids are common and a 200-column table is unreadable; the cap is reported. */
  const MAX_COLS = 40;
  const MAX_ROWS = 500;

  for (const ws of wb.worksheets) {
    sheetNames.push(ws.name);
    parts.push(`## ${ws.name}`);
    const rows: string[][] = [];
    let widest = 0;
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber > MAX_ROWS) return;
      const vals: string[] = [];
      const count = Math.min(row.cellCount, MAX_COLS);
      for (let c = 1; c <= count; c += 1) {
        const cell = row.getCell(c);
        let v = cell.value;
        if (v && typeof v === 'object') {
          const o = v as { result?: unknown; formula?: string; text?: string; richText?: Array<{ text: string }> };
          if (o.richText) v = o.richText.map((t) => t.text).join('');
          else if (o.result !== undefined) v = o.result as string;
          else if (o.formula) v = `=${o.formula}`;
          else if (o.text) v = o.text;
          else v = '';
        }
        const s = v === null || v === undefined ? '' : String(v);
        if (s) cells += 1;
        // Pipes would silently shift every later column of the emitted table.
        vals.push(s.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 200));
      }
      widest = Math.max(widest, vals.length);
      rows.push(vals);
    });

    if (rows.length === 0) {
      parts.push('_(empty sheet)_');
      continue;
    }
    const pad = (r: string[]): string => `| ${[...r, ...Array(Math.max(0, widest - r.length)).fill('')].join(' | ')} |`;
    parts.push(pad(rows[0]!));
    parts.push(`|${' --- |'.repeat(widest)}`);
    for (const r of rows.slice(1)) parts.push(pad(r));
    if (ws.rowCount > MAX_ROWS) parts.push(`\n_${ws.rowCount - MAX_ROWS} further rows not shown._`);
    if (ws.columnCount > MAX_COLS) parts.push(`\n_${ws.columnCount - MAX_COLS} further columns not shown._`);
  }

  return {
    format: 'xlsx',
    reader: 'exceljs',
    markdown: parts.join('\n\n'),
    // by design: images in a spreadsheet are ignored. They are nearly always a logo or a
    // decorative chart whose underlying numbers are already in the cells above it, so
    // extracting them adds bytes without adding information.
    assets: [],
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: { sheets: wb.worksheets.length, sheet_names: sheetNames.join(', '), non_empty_cells: cells },
    emptyReason: cells === 0 ? 'no_text_layer' : null,
  };
}

/**
 * pptx.
 *
 * by design: read straight from the OOXML rather than through a library. Every npm pptx
 * package is either unmaintained or returns a flat text blob, and the part of a deck that
 * carries meaning is its SLIDE STRUCTURE — which slide said what, in order. That is a zip
 * walk and an XML text sweep, which is less code than adapting a library that discards the
 * structure anyway.
 */
export async function readPptx(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  // mammoth ships jszip; reusing it avoids a dependency whose only job is unzipping.
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(bytes);

  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)/)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)/)?.[1] ?? 0);
      return na - nb;
    });

  const parts: string[] = [];
  const assets: AssetRecord[] = [];
  let textChars = 0;
  await mkdir(ctx.assetsDir, { recursive: true });

  for (const [i, name] of slideNames.entries()) {
    const xml = await zip.files[name]!.async('string');
    // `<a:t>` holds every run of visible text in DrawingML; anything else is geometry.
    const runs = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) =>
      m[1]!
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'"),
    );
    const text = runs.join('\n').trim();
    textChars += text.length;
    parts.push(`## Slide ${i + 1}`);
    parts.push(text || '_(no text on this slide)_');

    // Speaker notes carry the argument a slide only gestures at, and are routinely the
    // most informative part of a deck — omitting them would discard the actual content.
    const notesName = `ppt/notesSlides/notesSlide${i + 1}.xml`;
    if (zip.files[notesName]) {
      const nx = await zip.files[notesName]!.async('string');
      const notes = [...nx.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
        .map((m) => m[1]!)
        .join(' ')
        .trim();
      // The slide number is repeated in the notes part; not worth emitting on its own.
      if (notes && notes !== String(i + 1)) {
        parts.push(`> **Speaker notes:** ${notes.replace(/\s+/g, ' ')}`);
        textChars += notes.length;
      }
    }
  }

  // Media is collected once for the deck rather than per slide: the zip does not say which
  // slide a media part belongs to without following relationship files, and a wrong
  // attribution is worse than an honest "these images are in this deck".
  const mediaNames = Object.keys(zip.files).filter((n) => /^ppt\/media\/.*\.(png|jpe?g|gif)$/i.test(n));
  for (const [i, n] of mediaNames.entries()) {
    const buf = Buffer.from(await zip.files[n]!.async('nodebuffer'));
    if (buf.length < 4096) continue; // icons and bullets, not content
    const ct = /\.png$/i.test(n) ? 'image/png' : /\.gif$/i.test(n) ? 'image/gif' : 'image/jpeg';
    const { record, file } = assetFrom(buf, ct, i, `deck image ${i + 1}`, ctx.sourceUrl, ctx.assetsDir);
    await writeFile(file, buf);
    assets.push(record);
  }
  if (assets.length > 0) {
    parts.push('## Images in this deck');
    parts.push(assets.map((a) => `![${a.alt}](af://img/${a.id})`).join('\n\n'));
  }

  return {
    format: 'pptx',
    reader: 'ooxml',
    markdown: parts.join('\n\n'),
    assets,
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: { slides: slideNames.length, images: assets.length, text_chars: textChars },
    emptyReason: textChars < 20 && assets.length === 0 ? 'no_text_layer' : null,
  };
}
