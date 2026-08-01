/**
 * The reader layer: one output contract for every format.
 *
 * WHY A LAYER RATHER THAN BRANCHES IN get.ts: af already had two special cases bolted on —
 * JSON (`json_passthrough`) and PDF (a refusal) — and each arrived as a separate patch to
 * the same function. A third and fourth (docx, xlsx) would have made the shape of `af get`
 * depend on which format it happened to receive, and the properties that make the output
 * usable (the nonce boundary, truncation, provenance, the exit-code contract) are asserted
 * ONCE at the end of that function. So every reader lands on the same shape, and the
 * pipeline after it stays format-blind.
 *
 * by design: a reader returns MARKDOWN plus POSITIONED assets, not raw text. The whole
 * measured value of this project is that figures survive extraction at their place in the
 * prose; a reader that returned a text blob and a pile of images would throw that away for
 * every non-HTML format, which is most of what research actually reads.
 */
import type { AssetRecord } from '../transform/assets.js';
import type { OutboundLink } from '../transform/links.js';

export type ReaderFormat =
  | 'html'
  | 'json'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'csv'
  | 'xml'
  | 'epub'
  | 'media'
  | 'text';

export interface ReadOutcome {
  format: ReaderFormat;
  /** Names the concrete implementation, e.g. `mupdf`, `mammoth`. Lands in provenance. */
  reader: string;
  markdown: string;
  /** Same records the HTML path emits, so download/manifest code is shared verbatim. */
  assets: AssetRecord[];
  links: OutboundLink[];
  title: string | null;
  lang: string | null;
  byline: string | null;
  /**
   * Structure a caller may want without re-parsing: page count, sheet names, duration.
   * Free-form ON PURPOSE — pinning a schema across seven formats would either be so loose
   * it says nothing or force every reader to lie about fields it has no notion of.
   */
  meta: Record<string, string | number | boolean | null>;
  /**
   * Set when the format was recognised but its text could not be recovered — a scanned
   * PDF, a spreadsheet of nothing but images.
   *
   * by design: SEPARATE from returning nothing. "I know what this is and it has no text
   * layer" and "I could not read this" need different next actions, and OCR (the answer to
   * the first) is deliberately not built — so the caller is told plainly rather than handed
   * an empty string to interpret.
   */
  emptyReason: 'no_text_layer' | 'unsupported_variant' | null;
}

export interface ReaderContext {
  /** Absolute URL or file path the bytes came from; used to resolve links and name assets. */
  sourceUrl: string;
  /** Where a reader may write extracted media. Created on demand. */
  assetsDir: string;
  /** Wall-clock ceiling for the whole read. */
  deadlineMs: number;
  /** Proxy for readers that must reach the network (media). */
  proxy?: string | undefined;
  /**
   * Cache root, for readers that need a tool af fetches for itself.
   *
   * by design: passed explicitly rather than derived from `assetsDir`, which is separately
   * configurable — deriving it would put downloaded executables somewhere the operator
   * redirected for images.
   */
  cacheDir?: string | undefined;
}

export class ReaderUnavailable extends Error {
  constructor(
    readonly what: string,
    readonly remediation: string,
  ) {
    super(`${what} is not available: ${remediation}`);
    this.name = 'ReaderUnavailable';
  }
}
