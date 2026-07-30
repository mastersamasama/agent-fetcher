#!/usr/bin/env node
/**
 * Transport worker: the ONLY place `@teng-lin/agent-fetch` (and therefore the native
 * httpcloak binding) is loaded.
 *
 * WHY THIS PROCESS EXISTS — measured on Windows 11 / Node 24, deterministic across
 * every variant tried: merely importing the transport makes the process abort at
 * teardown with STATUS_STACK_BUFFER_OVERRUN (0xC0000409). The caller then observes
 * 3221226505 instead of the exit code. `closeAllSessions()`, `process.exit()` and
 * `process.reallyExit()` were all tried and none of them prevent it, because the crash
 * happens in the native library's teardown after every JS exit path has run.
 *
 * That single upstream defect would silently destroy the exit-code contract this whole
 * tool exists to provide — an agent branching on the code would see a crash for every
 * outcome, success included. Isolating the module in a child fixes it completely: the
 * parent never loads it, so the parent's exit code is trustworthy, and the child's own
 * exit status is discarded because we read its stdout instead.
 *
 * by design: this worker writes ONE json object to stdout and nothing else. It never
 * sets an exit code, because its exit code is meaningless by construction.
 */
import type { FetchResult } from '@teng-lin/agent-fetch';

export interface WorkerRequest {
  url: string;
  timeout: number;
  includeRawHtml?: boolean;
  preset?: string;
  proxy?: string;
  cookies?: Record<string, string>;
}

export interface WorkerResponse {
  ok: boolean;
  /** Present when the transport itself threw rather than returning a result. */
  threw?: string;
  result?: FetchResult;
  /**
   * Body recovered by the salvage request below. Kept separate from `result` so the
   * parent can tell a body the extractor accepted from one it never saw.
   */
  salvagedHtml?: string;
}

/**
 * Recover the response body on a non-2xx.
 *
 * WHY: measured against Cloudflare's managed-challenge demo — upstream's validator
 * rejects any status outside 200-299 BEFORE reading the body, and `failResult` carries
 * only a status code, so `rawHtml` arrives EMPTY on exactly the responses whose body
 * decides what to do next. A 403 challenge interstitial and a 403 hard block are
 * indistinguishable without it, and af's whole challenge classification reads the body.
 * There is no upstream option to keep it.
 *
 * Cost, stated plainly: this is a SECOND request, so a blocked host is hit twice. That
 * is bounded — only on a non-2xx, and only when the caller asked for the raw body — and
 * it is the cheaper branch: the alternative is escalating blind to a browser stage that
 * measured 40-120 seconds and a visible window.
 *
 * by design: the preset comes from upstream's own `resolvePreset`, so the salvage
 * request carries the SAME TLS fingerprint as the request that was refused. A different
 * fingerprint would sometimes get a different page and make the classification a lie.
 */
async function salvageBody(req: WorkerRequest): Promise<string> {
  const { resolvePreset } = await import('@teng-lin/agent-fetch');
  const httpcloak = (await import('httpcloak')).default as {
    Session: new (o: Record<string, unknown>) => {
      get: (u: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
      close: () => void;
    };
  };
  const session = new httpcloak.Session({
    preset: req.preset ?? resolvePreset(req.url),
    ...(req.proxy ? { proxy: req.proxy } : {}),
    // httpcloak counts seconds; the rest of this codebase counts milliseconds.
    timeout: Math.max(1, Math.ceil(req.timeout / 1000)),
  });
  try {
    const res = await session.get(req.url, {
      ...(req.cookies && Object.keys(req.cookies).length ? { cookies: req.cookies } : {}),
    });
    return res.text ?? '';
  } finally {
    try {
      session.close();
    } catch {
      /* teardown of the native session is best-effort, as everywhere else here */
    }
  }
}

async function main(): Promise<void> {
  const raw = process.argv[2];
  if (!raw) {
    process.stdout.write(JSON.stringify({ ok: false, threw: 'no_request' } satisfies WorkerResponse));
    return;
  }
  let req: WorkerRequest;
  try {
    req = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as WorkerRequest;
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, threw: `bad_request:${String(e)}` } satisfies WorkerResponse));
    return;
  }

  try {
    const { httpFetch, closeAllSessions } = await import('@teng-lin/agent-fetch');
    const result = await httpFetch(req.url, {
      timeout: req.timeout,
      ...(req.includeRawHtml ? { includeRawHtml: true } : {}),
      ...(req.preset ? { preset: req.preset } : {}),
      ...(req.proxy ? { proxy: req.proxy } : {}),
      ...(req.cookies && Object.keys(req.cookies).length ? { cookies: req.cookies } : {}),
    });
    // Salvage only when the body is both MISSING and WANTED — see salvageBody.
    let salvagedHtml: string | undefined;
    const status = result.statusCode ?? 0;
    if (req.includeRawHtml && !result.rawHtml && status !== 0 && (status < 200 || status >= 300)) {
      salvagedHtml = await salvageBody(req).catch(() => undefined);
    }
    process.stdout.write(
      JSON.stringify({ ok: true, result, ...(salvagedHtml ? { salvagedHtml } : {}) } satisfies WorkerResponse),
    );
    // Politeness only: it does not prevent the teardown crash, and the parent does
    // not depend on this process exiting cleanly.
    await closeAllSessions().catch(() => {});
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, threw: String(e).slice(0, 400) } satisfies WorkerResponse));
  }
}

void main();
