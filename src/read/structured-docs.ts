/**
 * CSV, XML and EPUB.
 *
 * These three were named as gaps and they are tractable; the two that are NOT here —
 * legacy `.doc` and `.xls` — are named at the bottom with the reason, because a reader
 * that silently produces garbage for them would be worse than one that refuses.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AssetRecord } from '../transform/assets.js';
import type { ReadOutcome, ReaderContext } from './types.js';

/**
 * RFC 4180 CSV, plus the delimiters people actually use.
 *
 * by design: a hand-written parser rather than a dependency. The whole grammar is quoting
 * and one escape rule, and the failure this must not have — splitting on a comma inside a
 * quoted field — is exactly what a naive `split(',')` does and what a parser fixes in
 * twenty lines. A library would be more code to audit than the thing it replaces.
 */
export function parseDelimited(text: string, delimiter?: string): string[][] {
  const d = delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        // `""` inside a quoted field is a literal quote, not the end of it.
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
    } else if (c === d) {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

/**
 * Guess the delimiter from the header line.
 *
 * by design: decided on the FIRST line only, and by which candidate appears most. A file
 * whose data contains semicolons but whose header is comma-separated must still parse as
 * commas, and counting over the whole file would let the data outvote the structure.
 */
export function sniffDelimiter(text: string): string {
  const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
  const counts = [',', '\t', ';', '|'].map((d) => ({ d, n: firstLine.split(d).length - 1 }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0]!.n > 0 ? counts[0]!.d : ',';
}

const MAX_ROWS = 500;
const MAX_COLS = 40;

export async function readCsv(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  const text = bytes.toString('utf8').replace(/^﻿/, '');
  const rows = parseDelimited(text);
  if (rows.length === 0) {
    return blank('csv', 'delimited', ctx);
  }

  const widest = Math.min(Math.max(...rows.map((r) => r.length)), MAX_COLS);
  const esc = (v: string): string => v.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 200);
  const pad = (r: string[]): string =>
    `| ${[...r.slice(0, widest), ...Array(Math.max(0, widest - r.length)).fill('')].map(esc).join(' | ')} |`;

  const shown = rows.slice(0, MAX_ROWS);
  const parts = [pad(shown[0]!), `|${' --- |'.repeat(widest)}`, ...shown.slice(1).map(pad)];
  if (rows.length > MAX_ROWS) parts.push(`\n_${rows.length - MAX_ROWS} further rows not shown; use --full._`);
  if (Math.max(...rows.map((r) => r.length)) > MAX_COLS) {
    parts.push(`\n_${Math.max(...rows.map((r) => r.length)) - MAX_COLS} further columns not shown._`);
  }

  return {
    format: 'csv',
    reader: 'delimited',
    markdown: parts.join('\n'),
    assets: [],
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: { rows: rows.length, columns: Math.max(...rows.map((r) => r.length)), delimiter: sniffDelimiter(text) },
    emptyReason: null,
  };
}

/**
 * Plain text that is not prose: YAML, TOML, INI, .txt, a log.
 *
 * WHY THIS EXISTS: these used to fall through to the HTML pipeline, which found no article
 * and reported EXTRACTION_EMPTY with the message "the served HTML assembles its body with
 * JavaScript". Measured on an OpenAPI spec at developers.forem.com — a 200 response, plainly
 * readable, and the diagnosis was not merely unhelpful but FALSE: it sent the caller up the
 * full browser ladder, ~12s, chasing client-side rendering on a document that has no script
 * in it. A wrong explanation costs more than no explanation, because it is actionable.
 *
 * by design: emitted inside a fence, unmodified. YAML is whitespace-significant, so
 * reflowing it as prose would change what it means; and the caller asked for the document,
 * not for a summary of it.
 */
export async function readText(bytes: Buffer, ctx: ReaderContext, hint: string): Promise<ReadOutcome> {
  const text = bytes.toString('utf8').replace(/^\ufeff/, '');
  if (text.trim().length === 0) return blank('text', 'plain', ctx);
  const lines = text.split(/\r?\n/);
  const shown = lines.slice(0, MAX_TEXT_LINES).join('\n');
  const parts = [`\`\`\`${hint}`, shown, '\`\`\`'];
  if (lines.length > MAX_TEXT_LINES) {
    parts.push(`\n_${lines.length - MAX_TEXT_LINES} further lines not shown; use --full._`);
  }
  return {
    format: 'text',
    reader: 'plain',
    markdown: parts.join('\n'),
    assets: [],
    links: [],
    // The first `# heading`-ish or `title:` line, if the document offers one; never invented.
    title: firstTitleLine(lines),
    lang: null,
    byline: null,
    meta: { lines: lines.length, bytes: bytes.length, syntax: hint || 'plain' },
    emptyReason: null,
  };
}

/** How many lines of a plain document to show before pointing at `--full`. */
const MAX_TEXT_LINES = 4000;

function firstTitleLine(lines: string[]): string | null {
  for (const l of lines.slice(0, 40)) {
    const md = /^#\s+(.{1,120})$/.exec(l.trim());
    if (md) return md[1]!.trim();
    const yaml = /^(?:title|name)\s*:\s*["']?(.{1,120}?)["']?\s*$/i.exec(l);
    if (yaml) return yaml[1]!.trim();
  }
  return null;
}

/**
 * XML as an indented outline.
 *
 * by design: NOT converted to a table or to prose. An arbitrary XML document has no
 * guaranteed record shape — it may be a config, a feed, a SOAP envelope or a sitemap — and
 * forcing one onto it invents structure that is not there. An outline preserves exactly
 * what the document says about itself: nesting, names, attributes and text.
 *
 * by design: a hand-written walker rather than a DOM. These files reach hundreds of
 * megabytes (a sitemap index, an OpenStreetMap export), and building a tree for a document
 * that is read once, top to bottom, costs memory for nothing.
 */
export async function readXml(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  const text = bytes.toString('utf8');
  const parts: string[] = [];
  let depth = 0;
  let elements = 0;
  let truncated = false;
  const MAX_LINES = 2000;

  const tokens = text.matchAll(/<([!?/]?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g);
  for (const m of tokens) {
    if (parts.length >= MAX_LINES) {
      truncated = true;
      break;
    }
    const [, prefix, name, attrs, selfClose, textRun] = m;
    if (textRun !== undefined) {
      const t = textRun.replace(/\s+/g, ' ').trim();
      if (t) parts.push(`${'  '.repeat(depth)}${decodeEntities(t).slice(0, 300)}`);
      continue;
    }
    if (prefix === '!' || prefix === '?') continue; // comments, doctype, declaration
    if (prefix === '/') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    elements += 1;
    const attrText = (attrs ?? '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 160);
    parts.push(`${'  '.repeat(depth)}- **${name}**${attrText ? ` _${attrText}_` : ''}`);
    if (!selfClose) depth += 1;
  }
  if (truncated) parts.push(`\n_Outline truncated at ${MAX_LINES} lines._`);

  return {
    format: 'xml',
    reader: 'outline',
    markdown: parts.join('\n'),
    assets: [],
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: { elements, truncated },
    emptyReason: elements === 0 ? 'unsupported_variant' : null,
  };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * EPUB — a zip of XHTML plus a manifest.
 *
 * by design: chapters are emitted in SPINE order, which is the reading order the book
 * declares. The zip's own file order is arbitrary and routinely alphabetical, so
 * `chapter10` lands before `chapter2` — a book delivered in the wrong order is not a book.
 */
export async function readEpub(bytes: Buffer, ctx: ReaderContext): Promise<ReadOutcome> {
  const JSZip = (await import('jszip')).default;
  const TurndownService = (await import('turndown')).default;
  const zip = await JSZip.loadAsync(bytes);

  // container.xml names the OPF, which names everything else. Fixed by the standard.
  const container = await zip.files['META-INF/container.xml']?.async('string');
  const opfPath = container?.match(/full-path="([^"]+)"/)?.[1];
  if (!opfPath || !zip.files[opfPath]) return blank('epub', 'epub', ctx);
  const opf = await zip.files[opfPath]!.async('string');
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  const title = opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/)?.[1]?.trim() ?? null;
  const author = opf.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/)?.[1]?.trim() ?? null;
  const lang = opf.match(/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/)?.[1]?.trim() ?? null;

  // by design: attributes are read ORDER-INDEPENDENTLY. XML places no constraint on
  // attribute order, and a regex requiring `id` before `href` matched zero items in a real
  // Project Gutenberg epub — which writes `<item href="..." id="..."/>` — producing a book
  // with a title, an author and no chapters at all.
  const attr = (tag: string, name: string): string | null =>
    tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;

  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = attr(m[0], 'id');
    const href = attr(m[0], 'href');
    if (id && href) manifest.set(id, href);
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*>/g)]
    .map((m) => attr(m[0], 'idref'))
    .filter((x): x is string => x !== null);

  const td = new TurndownService({ headingStyle: 'atx' });
  const parts: string[] = [];
  if (title) parts.push(`# ${title}`);
  if (author) parts.push(`_${author}_`);

  const assets: AssetRecord[] = [];
  await mkdir(ctx.assetsDir, { recursive: true });
  let chapters = 0;
  let textChars = 0;

  for (const id of spine) {
    const href = manifest.get(id);
    if (!href) continue;
    const file = zip.files[baseDir + href] ?? zip.files[href];
    if (!file) continue;
    const html = await file.async('string');
    // The body only: an epub chapter is a full XHTML document, and its head carries
    // stylesheet links that turndown would render as stray text.
    const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
    const md = td.turndown(body).trim();
    if (!md) continue;
    chapters += 1;
    textChars += md.length;
    parts.push(md);
  }

  // Cover and illustrations, collected once — the manifest does not say which chapter an
  // image belongs to without following every chapter's own markup.
  for (const [i, name] of Object.keys(zip.files).filter((n) => /\.(png|jpe?g|gif)$/i.test(n)).entries()) {
    const buf = Buffer.from(await zip.files[name]!.async('nodebuffer'));
    if (buf.length < 8192) continue;
    const idHash = createHash('sha256').update(buf).digest('hex').slice(0, 12);
    const ext = /\.png$/i.test(name) ? 'png' : /\.gif$/i.test(name) ? 'gif' : 'jpg';
    const out = join(ctx.assetsDir, `${idHash}.${ext}`);
    await writeFile(out, buf);
    assets.push({
      id: idHash,
      kind: 'img',
      fetch_url: null,
      id_url: `${ctx.sourceUrl}#embedded=${idHash}`,
      alt: `illustration ${i + 1}`,
      caption: null,
      positions: [{ order: assets.length }],
      width: null,
      height: null,
      size_source: 'downloaded',
      bytes: buf.length,
      status: 'downloaded',
      status_reason: null,
      local_path: out,
      replay_unsafe: false,
    });
  }
  if (assets.length > 0) {
    parts.push('## Illustrations');
    parts.push(assets.map((a) => `![${a.alt}](af://img/${a.id})`).join('\n\n'));
  }

  return {
    format: 'epub',
    reader: 'epub',
    markdown: parts.join('\n\n'),
    assets,
    links: [],
    title,
    lang,
    byline: author,
    meta: { chapters, images: assets.length, text_chars: textChars },
    emptyReason: chapters === 0 ? 'unsupported_variant' : null,
  };
}

function blank(format: ReadOutcome['format'], reader: string, _ctx: ReaderContext): ReadOutcome {
  return {
    format,
    reader,
    markdown: '',
    assets: [],
    links: [],
    title: null,
    lang: null,
    byline: null,
    meta: {},
    emptyReason: 'unsupported_variant',
  };
}

/**
 * WHY LEGACY `.doc` AND `.xls` ARE NOT HERE.
 *
 * They are not zips and not text: they are OLE2 compound files, a small filesystem holding
 * binary streams whose record formats were reverse-engineered over years. The npm options
 * are unmaintained, and a half-working reader is worse than none for exactly the reason
 * that drives the rest of this file — it would return plausible fragments of a document and
 * the caller could not tell the fragments from the whole.
 *
 * The honest advice, and what the error says: open it once and save as .docx or .xlsx,
 * which af reads properly. That is one action for the user, against a parser this project
 * cannot validate.
 */
export const LEGACY_OLE_ADVICE =
  'Legacy .doc/.xls are OLE2 binaries, not zips; af does not read them. Open the file once and save it as .docx/.xlsx, which af reads fully.';
