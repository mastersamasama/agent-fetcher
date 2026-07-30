/**
 * Charset reporting and mojibake detection.
 *
 * SCOPE LIMIT (honest): the transport hands us an already-decoded string, so this
 * module cannot re-decode bytes. What it can do is (a) report what the document
 * *declared*, so provenance is not silently null, and (b) detect that decoding
 * already went wrong. Byte-level control would require owning the transport.
 *
 * This matters because the target corpus is CJK-heavy, where legacy encodings
 * still appear and a wrong decode produces a page of replacement characters — a
 * silent failure, since the caller receives well-formed markdown full of garbage.
 */

/** Where the charset claim came from. `null` source means nothing declared it. */
export type CharsetSource = 'http_header' | 'meta_charset' | 'meta_http_equiv' | 'bom' | null;

export interface CharsetInfo {
  declared: string | null;
  source: CharsetSource;
}

/**
 * Read the declared charset without a full parse.
 *
 * by design: only the first 2 KiB are scanned. Per the HTML spec a document must
 * declare its encoding within the first 1024 bytes, and scanning the whole body
 * would let a charset mentioned in article prose masquerade as a declaration.
 */
export function declaredCharset(html: string, contentType?: string | null): CharsetInfo {
  if (contentType) {
    const m = /charset\s*=\s*["']?([\w:.+-]+)/i.exec(contentType);
    if (m?.[1]) return { declared: normaliseLabel(m[1]), source: 'http_header' };
  }
  if (html.charCodeAt(0) === 0xfeff) return { declared: 'utf-8', source: 'bom' };

  const head = html.slice(0, 2048);
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w:.+-]+)/i.exec(head);
  if (meta?.[1]) return { declared: normaliseLabel(meta[1]), source: 'meta_charset' };

  const equiv = /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([\w:.+-]+)/i.exec(
    head,
  );
  if (equiv?.[1]) return { declared: normaliseLabel(equiv[1]), source: 'meta_http_equiv' };

  return { declared: null, source: null };
}

/** Fold the common aliases so provenance does not report three names for one encoding. */
export function normaliseLabel(label: string): string {
  const l = label.trim().toLowerCase();
  const aliases: Record<string, string> = {
    'utf8': 'utf-8',
    'utf-8': 'utf-8',
    'gb2312': 'gbk',
    'gb_2312': 'gbk',
    'gb18030': 'gb18030',
    'gbk': 'gbk',
    'big5': 'big5',
    'big5-hkscs': 'big5',
    'shift_jis': 'shift_jis',
    'sjis': 'shift_jis',
    'euc-kr': 'euc-kr',
    'iso-8859-1': 'windows-1252',
    'latin1': 'windows-1252',
  };
  return aliases[l] ?? l;
}

/**
 * Fraction of the text that is U+FFFD. A decode that picked the wrong encoding
 * leaves these behind, so a non-trivial ratio means the text is already garbage.
 */
export function mojibakeRatio(text: string): number {
  if (text.length === 0) return 0;
  let bad = 0;
  for (const ch of text) if (ch === '�') bad++;
  return bad / [...text].length;
}

/**
 * Threshold above which we report a decode failure rather than pretend the text
 * is usable. A handful of replacement characters can legitimately appear in a
 * document that quotes broken bytes; a percent of the body cannot.
 */
export const MOJIBAKE_THRESHOLD = 0.01;

export function decodeLooksBroken(text: string): boolean {
  return mojibakeRatio(text) > MOJIBAKE_THRESHOLD;
}

/**
 * A declared legacy encoding paired with replacement characters is the signature
 * of a transport that decoded as UTF-8 regardless of the declaration.
 */
export function suspectsLegacyMisdecode(info: CharsetInfo, text: string): boolean {
  const legacy = new Set(['gbk', 'gb18030', 'big5', 'shift_jis', 'euc-kr', 'windows-1252']);
  return info.declared !== null && legacy.has(info.declared) && decodeLooksBroken(text);
}
