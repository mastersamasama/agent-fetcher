/**
 * Reader dispatch.
 *
 * by design: the format is decided from the BYTES, and the bytes are fetched once. An
 * earlier shape fetched as text, discovered the format was binary, and refetched — which
 * doubles the request against a rate-limited host to learn something the first response
 * already contained.
 */
import { sniff, isMediaUrl } from './sniff.js';
import type { ReadOutcome, ReaderContext, ReaderFormat } from './types.js';
import { ReaderUnavailable } from './types.js';

export { sniff, isMediaUrl, ReaderUnavailable };
export { mediaCapability, wellKnownMedia, WELL_KNOWN_MEDIA_HOSTS } from './capability.js';
export type { ReadOutcome, ReaderContext, ReaderFormat };

/** Formats whose reader needs the raw bytes rather than a decoded string. */
export const BINARY_FORMATS: ReaderFormat[] = ['pdf', 'docx', 'xlsx', 'pptx', 'epub'];

/**
 * Does this URL need the binary transport?
 *
 * by design: decided BEFORE the request, from the URL alone, because the text transport
 * mangles a binary body irreversibly — there is no recovering the bytes afterwards. The
 * test is deliberately generous: a false positive costs the upstream HTML extraction (which
 * `readHtml` does not need), while a false negative corrupts the document.
 */
/** The fence label, so a reader (human or model) knows what syntax it is looking at. */
function syntaxHint(url: string, contentType?: string | null): string {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('yaml')) return 'yaml';
  if (ct.includes('toml')) return 'toml';
  if (ct.includes('markdown')) return 'markdown';
  try {
    const m = /\.(ya?ml|toml|ini|md|markdown|txt|log|conf|cfg)(?:$|[?#])/.exec(new URL(url).pathname.toLowerCase());
    if (m) {
      const ext = m[1]!;
      if (ext === 'yml') return 'yaml';
      if (ext === 'markdown') return 'md';
      if (ext === 'txt' || ext === 'log' || ext === 'conf' || ext === 'cfg') return '';
      return ext;
    }
  } catch {
    /* fall through to the unlabelled fence */
  }
  return '';
}

export function needsBinaryFetch(url: string): boolean {
  try {
    const p = new URL(url).pathname.toLowerCase();
    if (/\.(pdf|docx|xlsx|xlsm|pptx|epub|csv|tsv|xml|odt|ods|odp)(?:$|[?#])/.test(p)) return true;
    // Plain, non-prose text. Routed here so it reaches the text reader rather than the HTML
    // pipeline, which finds no article in a YAML file and then blames client-side rendering.
    if (/\.(ya?ml|toml|ini|log|conf|cfg)(?:$|[?#])/.test(p)) return true;
    // Legacy OLE2 formats: routed here so the reader can REFUSE them by name rather than
    // letting the HTML path silently produce nonsense from a binary.
    if (/\.(doc|xls|ppt)(?:$|[?#])/.test(p)) return true;
    // arxiv serves papers at /pdf/<id> with no extension at all, and it is the single most
    // common document URL in research.
    if (/\/pdf\/[\w.-]+$/.test(p)) return true;
    return false;
  } catch {
    return false;
  }
}

export async function read(bytes: Uint8Array, ctx: ReaderContext, contentType?: string | null): Promise<ReadOutcome> {
  const s = await sniff(bytes, ctx.sourceUrl, contentType);

  switch (s.format) {
    case 'pdf': {
      const { readPdf } = await import('./pdf.js');
      return readPdf(bytes, ctx);
    }
    case 'docx': {
      const { readDocx } = await import('./office.js');
      return readDocx(Buffer.from(bytes), ctx);
    }
    case 'xlsx': {
      const { readXlsx } = await import('./office.js');
      return readXlsx(Buffer.from(bytes), ctx);
    }
    case 'pptx': {
      const { readPptx } = await import('./office.js');
      return readPptx(Buffer.from(bytes), ctx);
    }
    case 'csv': {
      const { readCsv } = await import('./structured-docs.js');
      return readCsv(Buffer.from(bytes), ctx);
    }
    case 'xml': {
      const { readXml } = await import('./structured-docs.js');
      return readXml(Buffer.from(bytes), ctx);
    }
    case 'epub': {
      const { readEpub } = await import('./structured-docs.js');
      return readEpub(Buffer.from(bytes), ctx);
    }
    case 'media': {
      const { readMedia } = await import('./media.js');
      return readMedia(ctx);
    }
    case 'text': {
      const { readText } = await import('./structured-docs.js');
      return readText(Buffer.from(bytes), ctx, syntaxHint(ctx.sourceUrl, contentType));
    }
    default: {
      // A legacy OLE2 file reaches here as `html` (it matches no signature), and letting it
      // through would hand the HTML path a binary to find an article in. Refused by name.
      const head = Buffer.from(bytes.slice(0, 8));
      if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) {
        const { LEGACY_OLE_ADVICE } = await import('./structured-docs.js');
        throw new ReaderUnavailable('a legacy Office file (.doc/.xls/.ppt)', LEGACY_OLE_ADVICE);
      }
      // html / json / text stay on the existing pipeline, which is where every property
      // this project asserts about extraction was measured.
      throw new ReaderUnavailable(
        `format ${s.format}`,
        'this format is handled by the HTML pipeline, not the reader layer',
      );
    }
  }
}
