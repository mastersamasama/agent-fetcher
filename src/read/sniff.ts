/**
 * Format detection.
 *
 * by design: MAGIC BYTES first, URL and content-type second. Both of the softer signals
 * are routinely wrong in the cases that matter — arxiv serves papers at `/pdf/<id>` with no
 * extension, plenty of APIs label JSON as `text/plain`, and a download endpoint commonly
 * says `application/octet-stream` for everything. The bytes do not lie, and every format
 * here has an unambiguous signature.
 *
 * by design: the OOXML formats share one signature (they are all zips), so the container is
 * opened far enough to read the part names. `word/`, `xl/` and `ppt/` are fixed by the
 * standard, so this is a lookup rather than a guess.
 */
import type { ReaderFormat } from './types.js';

/** The pathname, or the whole string if it will not parse — never throws mid-sniff. */
function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
import { wellKnownMedia } from './capability.js';

export interface Sniffed {
  format: ReaderFormat;
  /** How it was decided, so a wrong answer can be traced rather than re-guessed. */
  via: 'magic' | 'ooxml_part' | 'content_type' | 'url' | 'body_shape' | 'default';
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const PDF = [0x25, 0x50, 0x44, 0x46]; // %PDF

function startsWith(b: Uint8Array, sig: number[]): boolean {
  if (b.length < sig.length) return false;
  return sig.every((v, i) => b[i] === v);
}

/**
 * Fast, offline media check.
 *
 * by design: this is a SHORTCUT over `read/capability.ts`, not the authority. It used to be
 * the whole answer — a list of four YouTube hostnames — which said no to bilibili, vimeo,
 * niconico and the ~1750 other sites yt-dlp handles. The real decision now comes from
 * yt-dlp's own extractor table, and this only exists so the common hosts skip a subprocess
 * on a cold cache. If the two ever disagree, yt-dlp is right and this list is the bug.
 */
export function isMediaUrl(url: string): boolean {
  return wellKnownMedia(url);
}

export async function sniff(bytes: Uint8Array, url: string, contentType?: string | null): Promise<Sniffed> {
  if (isMediaUrl(url)) return { format: 'media', via: 'url' };
  if (/\.(ya?ml|toml|ini|log|conf|cfg)(?:$|[?#])/i.test(safePath(url))) return { format: 'text', via: 'url' };

  if (startsWith(bytes, PDF)) return { format: 'pdf', via: 'magic' };

  if (startsWith(bytes, ZIP)) {
    // An OOXML file names its parts in the central directory; reading them is decisive
    // where the extension may be absent or wrong.
    try {
      const JSZip = (await import('jszip')).default;
      const zip = await JSZip.loadAsync(Buffer.from(bytes));
      const names = Object.keys(zip.files);
      if (names.some((n) => n.startsWith('word/'))) return { format: 'docx', via: 'ooxml_part' };
      if (names.some((n) => n.startsWith('xl/'))) return { format: 'xlsx', via: 'ooxml_part' };
      if (names.some((n) => n.startsWith('ppt/'))) return { format: 'pptx', via: 'ooxml_part' };
      // An epub is a zip whose mimetype part says so — checked here because it shares the
      // signature with the OOXML formats and would otherwise fall through to HTML.
      if (names.includes('META-INF/container.xml') || names.includes('mimetype')) {
        const mt = await zip.files['mimetype']?.async('string').catch(() => '');
        if (names.includes('META-INF/container.xml') || (mt ?? '').includes('epub')) {
          return { format: 'epub', via: 'ooxml_part' };
        }
      }
    } catch {
      // A zip we cannot open is not an office document as far as this is concerned.
    }
  }

  const head = Buffer.from(bytes.slice(0, 512)).toString('utf8').trimStart();
  if (/^<(!doctype html|html)/i.test(head)) return { format: 'html', via: 'body_shape' };
  // XML before HTML: `<?xml` also opens an XHTML page, so the ROOT ELEMENT decides. An
  // xhtml root belongs on the HTML path, which knows how to find an article in it.
  if (/^<\?xml/i.test(head)) {
    return /<html[\s>]/i.test(head) ? { format: 'html', via: 'body_shape' } : { format: 'xml', via: 'body_shape' };
  }
  if (/^[[{]/.test(head)) {
    // Confirmed by parsing rather than by the first character: `{` also opens plenty of
    // template languages, and calling a page JSON routes it away from extraction entirely.
    try {
      JSON.parse(Buffer.from(bytes).toString('utf8'));
      return { format: 'json', via: 'body_shape' };
    } catch {
      /* not json after all */
    }
  }

  if (contentType) {
    const ct = contentType.toLowerCase();
    if (ct.includes('pdf')) return { format: 'pdf', via: 'content_type' };
    if (ct.includes('json')) return { format: 'json', via: 'content_type' };
    if (ct.includes('html')) return { format: 'html', via: 'content_type' };
    if (ct.includes('wordprocessingml')) return { format: 'docx', via: 'content_type' };
    if (ct.includes('spreadsheetml')) return { format: 'xlsx', via: 'content_type' };
    if (ct.includes('presentationml')) return { format: 'pptx', via: 'content_type' };
    if (ct.includes('epub')) return { format: 'epub', via: 'content_type' };
    if (ct.includes('csv') || ct.includes('tab-separated')) return { format: 'csv', via: 'content_type' };
    if (ct.includes('xml')) return { format: 'xml', via: 'content_type' };
    // Checked AFTER the body-shape pass, which already claimed anything that parses as JSON
    // — plenty of APIs label JSON `text/plain`, and reading those as flat text would throw
    // away the structured rendering.
    if (ct.includes('yaml') || ct.includes('toml') || ct.includes('text/plain') || ct.includes('markdown')) {
      return { format: 'text', via: 'content_type' };
    }
    if (ct.startsWith('text/')) return { format: 'text', via: 'content_type' };
  }

  try {
    const p = new URL(url).pathname.toLowerCase();
    if (p.endsWith('.pdf')) return { format: 'pdf', via: 'url' };
    if (p.endsWith('.docx')) return { format: 'docx', via: 'url' };
    if (p.endsWith('.xlsx') || p.endsWith('.xlsm')) return { format: 'xlsx', via: 'url' };
    if (p.endsWith('.pptx')) return { format: 'pptx', via: 'url' };
    if (p.endsWith('.epub')) return { format: 'epub', via: 'url' };
    if (p.endsWith('.csv') || p.endsWith('.tsv')) return { format: 'csv', via: 'url' };
    if (p.endsWith('.xml')) return { format: 'xml', via: 'url' };
  } catch {
    /* not a url */
  }

  // HTML is the default because it is what the rest of the pipeline was built for, and the
  // HTML path degrades gracefully on things that are not HTML — whereas routing a web page
  // to a binary reader fails outright.
  return { format: 'html', via: 'default' };
}
