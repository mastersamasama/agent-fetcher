/**
 * Transport client: runs one HTTP fetch in a child process and returns its result.
 *
 * The parent NEVER imports `@teng-lin/agent-fetch`, so the native teardown crash
 * documented in worker.ts cannot reach it and `af`'s exit codes stay trustworthy.
 *
 * by design: the child's exit STATUS is deliberately ignored. It aborts at teardown on
 * Windows through no fault of ours, and its stdout is written before that happens, so
 * the payload is what we read. Treating its status as meaningful would reintroduce the
 * exact bug this indirection removes.
 *
 * Cost: one Node startup (~80ms) per fetch. Cheap next to a network round trip, and it
 * buys a hard process-level timeout boundary as a side effect.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { WorkerRequest, WorkerResponse } from './worker.js';

export type { WorkerRequest };

/** Mirrors the fields of the upstream FetchResult that this codebase consumes. */
export interface TransportResult {
  success: boolean;
  url: string;
  statusCode: number | null;
  rawHtml: string | null;
  /** Upstream's extracted content HTML, so the parent never needs the extractor itself. */
  content: string | null;
  extractionMethod: string | null;
  title: string | null;
  byline: string | null;
  lang: string | null;
  markdown: string | null;
  declaredWordCount: number | null;
  extractedWordCount: number | null;
  isAccessibleForFree: boolean | null;
  error: string | null;
  hint: string | null;
  /**
   * True when `rawHtml` came from the salvage request rather than the original response.
   *
   * by design: reported rather than hidden. The body is real, but it cost a second
   * request to the same host — which matters to a caller reasoning about rate limits —
   * and it was fetched WITHOUT upstream's extraction, so `content` is still empty for it.
   */
  rawHtmlSalvaged: boolean;
}

function workerPath(): string {
  // dist/transport/client.js -> dist/transport/worker.js
  return join(dirname(fileURLToPath(import.meta.url)), 'worker.js');
}

const EMPTY: TransportResult = {
  success: false,
  url: '',
  statusCode: null,
  rawHtml: null,
  content: null,
  extractionMethod: null,
  title: null,
  byline: null,
  lang: null,
  markdown: null,
  declaredWordCount: null,
  extractedWordCount: null,
  isAccessibleForFree: null,
  error: 'transport_unavailable',
  hint: null,
  rawHtmlSalvaged: false,
};

/**
 * Fetch a body as BYTES.
 *
 * by design: a separate function, not a flag on transportFetch. The two return genuinely
 * different things — one an extracted document, the other raw bytes — and a single function
 * whose return type depended on a boolean would push that branch into every caller.
 */

/** One child process, one JSON line. Shared so both entry points behave identically. */
async function runWorker(req: WorkerRequest): Promise<string> {
  const payload = Buffer.from(JSON.stringify(req), 'utf8').toString('base64');
  // The wall clock allows for Node startup on top of the request's own timeout.
  const hardLimit = req.timeout + 10_000;

  return new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [workerPath(), payload], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish();
    }, hardLimit);
    timer.unref();

    child.stdout.on('data', (d) => (out += String(d)));
    // `close` rather than `exit`: it fires after stdout has been fully consumed, which
    // matters because the child aborts immediately after writing.
    child.on('close', finish);
    child.on('error', finish);
  });

}

export async function transportFetchBinary(
  req: Omit<WorkerRequest, 'binary' | 'includeRawHtml'>,
): Promise<{ ok: boolean; bytes: Buffer; contentType: string | null; status: number | null; error: string | null }> {
  const stdout = await runWorker({ ...req, binary: true });
  if (!stdout.trim()) return { ok: false, bytes: Buffer.alloc(0), contentType: null, status: null, error: 'transport_no_output' };
  let parsed: WorkerResponse;
  try {
    parsed = JSON.parse(stdout) as WorkerResponse;
  } catch {
    return { ok: false, bytes: Buffer.alloc(0), contentType: null, status: null, error: 'transport_bad_output' };
  }
  if (!parsed.ok || !parsed.bodyBase64) {
    return { ok: false, bytes: Buffer.alloc(0), contentType: null, status: parsed.status ?? null, error: parsed.threw ?? 'transport_failed' };
  }
  return {
    ok: true,
    bytes: Buffer.from(parsed.bodyBase64, 'base64'),
    contentType: parsed.contentType ?? null,
    status: parsed.status ?? null,
    error: null,
  };
}

export async function transportFetch(req: WorkerRequest): Promise<TransportResult> {
  const stdout = await runWorker(req);

  if (!stdout.trim()) return { ...EMPTY, url: req.url, error: 'transport_no_output' };

  let parsed: WorkerResponse;
  try {
    parsed = JSON.parse(stdout) as WorkerResponse;
  } catch {
    return { ...EMPTY, url: req.url, error: 'transport_bad_output' };
  }
  if (!parsed.ok || !parsed.result) {
    return { ...EMPTY, url: req.url, error: parsed.threw ?? 'transport_failed' };
  }

  const r = parsed.result;
  return {
    success: Boolean(r.success),
    url: r.url ?? req.url,
    statusCode: r.statusCode ?? null,
    // The salvaged body only ever FILLS a gap; it never overwrites what upstream kept.
    rawHtml: r.rawHtml ?? parsed.salvagedHtml ?? null,
    content: r.content ?? null,
    extractionMethod: r.extractionMethod ?? null,
    title: r.title ?? null,
    byline: r.byline ?? null,
    lang: r.lang ?? null,
    markdown: r.markdown ?? null,
    declaredWordCount: r.declaredWordCount ?? null,
    extractedWordCount: r.extractedWordCount ?? null,
    isAccessibleForFree: r.isAccessibleForFree ?? null,
    error: r.error ?? null,
    hint: r.hint ?? null,
    rawHtmlSalvaged: Boolean(parsed.salvagedHtml) && !r.rawHtml,
  };
}
