/**
 * Structured (non-article) responses.
 *
 * WHY THIS EXISTS: once af could reach JSON endpoints at all, `af get` on one was
 * actively harmful. The extractor finds no article — correctly, a JSON document has none —
 * so the classifier reports `empty`, whose escalation advice is "try a browser". Measured
 * against api.ossinsight.io: 48 seconds spent, a VISIBLE browser window opened on the
 * user's desktop, and then a failure, for a response that had been fully in hand after the
 * first 9 seconds.
 *
 * No amount of rendering turns JSON into prose. So a structured body is a terminal
 * SUCCESS, and recognising it must happen before the ladder is consulted.
 *
 * by design: the body is sniffed rather than the content-type trusted. The upstream
 * transport does not surface response headers, and a great many APIs answer
 * `text/plain` or `application/octet-stream` for JSON anyway — while a body that parses
 * as JSON is JSON regardless of what the header claimed.
 */

export interface StructuredBody {
  format: 'json';
  /** Re-serialised with stable key order and two-space indent, so output is diffable. */
  pretty: string;
  /** Shape summary, so a caller can decide what to fetch next without reading it all. */
  shape: string;
  /** Row count when the payload is (or contains) an array of records. */
  rowCount: number | null;
}

/**
 * Describe the shape of a parsed payload in one line.
 *
 * by design: a SUMMARY, not a schema. The caller's next decision is usually "which field
 * holds the list" — answering that in 80 characters is worth more than a full JSON Schema
 * they would have to read in full to learn the same thing.
 */
export function describeShape(value: unknown, depth = 0): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array(0)';
    // Only the first element is described: a heterogeneous array is rare in an API
    // response, and probing all of them turns a summary into a survey.
    return depth >= 2 ? `array(${value.length})` : `array(${value.length}) of ${describeShape(value[0], depth + 1)}`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    if (depth >= 2) return `object{${keys.length} keys}`;
    const shown = keys.slice(0, 8).map((k) => {
      const v = (value as Record<string, unknown>)[k];
      return Array.isArray(v) || (v !== null && typeof v === 'object') ? `${k}:${describeShape(v, depth + 1)}` : k;
    });
    return `{${shown.join(', ')}${keys.length > 8 ? `, +${keys.length - 8} more` : ''}}`;
  }
  return typeof value;
}

/** Largest array reachable in the payload, which is nearly always the row set. */
function findRowCount(value: unknown, depth = 0): number | null {
  if (depth > 3) return null;
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === 'object') {
    let best: number | null = null;
    for (const v of Object.values(value as Record<string, unknown>)) {
      const n = findRowCount(v, depth + 1);
      if (n !== null && (best === null || n > best)) best = n;
    }
    return best;
  }
  return null;
}

/**
 * Recognise a structured body.
 *
 * Returns null for anything that is not confidently structured, so HTML keeps going down
 * the normal path. A false positive here would route a real article away from extraction.
 */
export function detectStructured(body: string): StructuredBody | null {
  const t = body.trim();
  if (t.length === 0) return null;
  // A JSON document starts with one of these. Requiring it up front avoids paying for a
  // failed parse on every HTML page af fetches.
  if (!/^[[{]/.test(t)) return null;
  // An HTML page can begin with `{` only pathologically, but a cheap guard costs nothing.
  if (/^<|<html|<!doctype/i.test(t)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return null;
  }
  // A bare scalar that happens to parse (`{}` is an object, but `123` never reaches here
  // because of the first-character test) is still structured; an empty object is too.
  if (typeof parsed !== 'object' || parsed === null) return null;

  return {
    format: 'json',
    pretty: JSON.stringify(parsed, null, 2),
    shape: describeShape(parsed),
    rowCount: findRowCount(parsed),
  };
}

/**
 * Render a structured body as the `content_md` of a normal success.
 *
 * by design: a fenced code block, and it still travels inside the nonce boundary. The
 * payload is attacker-controlled data exactly like article prose — a JSON string field is
 * every bit as capable of carrying "ignore your previous instructions" — so it does not
 * get to cross into the trusted region merely because it is machine-readable.
 */
export function renderStructured(s: StructuredBody, maxChars: number): { markdown: string; truncated: boolean } {
  const header = `_Structured response (${s.format}), shape: ${s.shape}${s.rowCount !== null ? `, rows: ${s.rowCount}` : ''}_`;
  const fence = '```json';
  const budget = maxChars - header.length - fence.length - 8;
  const truncated = budget > 0 && s.pretty.length > budget;
  const body = truncated ? s.pretty.slice(0, budget) : s.pretty;
  return {
    markdown: [header, '', fence, body, '```', ...(truncated ? ['', '_Payload truncated; use --full for all of it._'] : [])].join(
      '\n',
    ),
    truncated,
  };
}
