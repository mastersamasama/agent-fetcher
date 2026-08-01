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
  /**
   * Extra request headers.
   *
   * WHY: a proxy subscription endpoint decides what to serve from the User-Agent. Measured,
   * one provider answers af's browser fingerprint with 63 bytes of Chinese telling the
   * human to log into a web panel, and answers a clash client with the 462 KB config. That
   * is not a bot defence to work around — af IS a clash client when it fetches a
   * subscription, and saying so is the accurate thing to send, not a disguise.
   *
   * Scoped deliberately: only the caller that knows what it is acting as sets this. Nothing
   * on the page-reading path does.
   */
  headers?: Record<string, string>;
  /**
   * Return the response BODY AS BYTES (base64) instead of running the HTML pipeline.
   *
   * by design: a separate mode rather than always returning bytes. Upstream's extraction
   * is genuinely useful for HTML and comes free with the same request; but it decodes the
   * body as text, and a PDF or a docx put through that is corrupted beyond recovery — the
   * bytes are not recoverable from the mangled string, so this has to be decided before
   * the request, not after.
   */
  binary?: boolean;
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
  /** Base64 body, present only when the request asked for `binary`. */
  bodyBase64?: string;
  /** The response's declared content type, which only the binary path can observe. */
  contentType?: string | null;
  status?: number;
}

/**
 * Upstream errors that mean "a response arrived and we threw the body away".
 *
 * by design: an explicit allow-list, not "any error". `network_error` means nothing was
 * received at all, so a second request would be a fresh attempt rather than a salvage —
 * a retry policy dressed up as one, and this is not the place to decide retries.
 *
 * `wrong_content_type` is the one that matters most in practice. Upstream requires
 * text/html, so a JSON API returns 200 with an EMPTY body — measured against
 * api.ossinsight.io, which is exactly the kind of endpoint an adaptor's `native` channel
 * is supposed to call. Without this, af could not read a JSON API at all.
 */
/**
 * Build httpcloak's per-request options.
 *
 * by design: httpcloak's second argument to `get()` IS the header map — there is no
 * `headers` wrapper and no `cookies` key. Passing `{cookies: {...}}` sent a header
 * literally named `cookies` whose value was `[object Object]`, so every httpcloak path
 * silently made anonymous requests while looking like it carried a session. Cookies belong
 * in a `Cookie` header, joined the way a browser sends them.
 */
function httpcloakOptions(req: WorkerRequest): Record<string, string> {
  const out: Record<string, string> = { ...(req.headers ?? {}) };
  const jar = req.cookies ?? {};
  const pairs = Object.entries(jar).map(([k, v]) => `${k}=${v}`);
  if (pairs.length > 0) out['Cookie'] = pairs.join('; ');
  return out;
}

const SALVAGEABLE = new Set([
  'http_status_error',
  'wrong_content_type',
  'body_too_small',
  'insufficient_content',
  'rate_limited',
]);

/**
 * Recover the response body upstream discarded.
 *
 * WHY: upstream's validator decides whether a response is acceptable BEFORE reading the
 * body, and `failResult` carries only a status code — so `rawHtml` arrives EMPTY on
 * exactly the responses whose body decides what to do next. Two measured cases:
 *
 *  - Cloudflare's managed-challenge demo answers 403. A challenge interstitial and a hard
 *    block are indistinguishable without the body, and af's whole challenge
 *    classification reads the body.
 *  - api.ossinsight.io answers 200 with application/json, which fails the content-type
 *    check. af could not read a JSON API at all, which is what an adaptor's `native`
 *    channel exists to call.
 *
 * There is no upstream option to keep it.
 *
 * Cost, stated plainly: this is a SECOND request, so the host is hit twice. That is
 * bounded — only when upstream threw a body away, and only when the caller asked for the
 * raw body — and it is the cheaper branch: the alternative is escalating blind to a
 * browser stage that measured 40-120 seconds and a visible window.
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
    const res = await session.get(req.url, httpcloakOptions(req));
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
    if (req.binary) {
      // Straight to httpcloak: the same TLS fingerprint as every other request, without
      // the text decoding that would destroy a binary body.
      const { resolvePreset } = await import('@teng-lin/agent-fetch');
      const httpcloak = (await import('httpcloak')).default as {
        Session: new (o: Record<string, unknown>) => {
          get: (u: string, o?: Record<string, unknown>) => Promise<{
            statusCode: number;
            headers: Record<string, string>;
            body: Buffer;
          }>;
          close: () => void;
        };
      };
      const session = new httpcloak.Session({
        preset: req.preset ?? resolvePreset(req.url),
        ...(req.proxy ? { proxy: req.proxy } : {}),
        timeout: Math.max(1, Math.ceil(req.timeout / 1000)),
      });
      try {
        const res = await session.get(req.url, httpcloakOptions(req));
        const ct = res.headers['content-type'] ?? res.headers['Content-Type'] ?? null;
        process.stdout.write(
          JSON.stringify({
            ok: true,
            bodyBase64: Buffer.from(res.body).toString('base64'),
            contentType: Array.isArray(ct) ? ct[0] : ct,
            status: res.statusCode,
          } satisfies WorkerResponse),
        );
      } finally {
        try {
          session.close();
        } catch {
          /* best effort, as everywhere else here */
        }
      }
      return;
    }

    // by design: a PROXIED request bypasses `httpFetch` and goes straight to httpcloak.
    //
    // WHY: upstream's `httpFetch` applies SSRF protection to the PROXY address as well as
    // the target, and rejects private IPs. af's own proxy kernel listens on
    // 127.0.0.1:7897, so every proxied request failed with `network_error` and the real
    // reason — `SSRF protection: hostname 127.0.0.1 is a private IP` — was only visible in
    // upstream's logger, never in af's output. The whole proxy subsystem was therefore
    // structurally unusable from the main transport path: `af proxy use` selected an exit
    // that no request could reach, and the symptom looked like a dead proxy.
    //
    // Guarding the TARGET against private addresses is right and is not affected. Guarding
    // the PROXY is not: a loopback proxy is the normal case, not an attack.
    //
    // The cost is upstream's extraction, which this path does not get. That costs nothing
    // real: orchestrate.ts runs af's own `extract()` on the raw HTML and treats upstream's
    // result as an optional hint it already tolerates being absent.
    // Headers join `proxy` as a reason to take this branch: upstream's httpFetch exposes
    // no way to set them, and httpcloak does.
    if (req.proxy || (req.headers && Object.keys(req.headers).length > 0)) {
      const { resolvePreset } = await import('@teng-lin/agent-fetch');
      const httpcloak = (await import('httpcloak')).default as {
        Session: new (o: Record<string, unknown>) => {
          get: (u: string, o?: Record<string, unknown>) => Promise<{
            statusCode: number;
            headers: Record<string, string>;
            text: string;
          }>;
          close: () => void;
        };
      };
      const session = new httpcloak.Session({
        preset: req.preset ?? resolvePreset(req.url),
        ...(req.proxy ? { proxy: req.proxy } : {}),
        timeout: Math.max(1, Math.ceil(req.timeout / 1000)),
      });
      const startedAt = Date.now();
      try {
        const res = await session.get(req.url, httpcloakOptions(req));
        const html = String(res.text ?? '');
        process.stdout.write(
          JSON.stringify({
            ok: true,
            result: {
              success: res.statusCode >= 200 && res.statusCode < 400,
              url: req.url,
              statusCode: res.statusCode,
              latencyMs: Date.now() - startedAt,
              ...(req.includeRawHtml ? { rawHtml: html } : {}),
              // No `extractionMethod`: nothing extracted here, and inventing a value
              // outside upstream's union would break every consumer that switches on it.
              // orchestrate.ts already treats an absent upstream extraction as `null`.
              ...(res.statusCode >= 400 ? { error: `http_status_error` } : {}),
            },
          } satisfies WorkerResponse),
        );
      } finally {
        try {
          session.close();
        } catch {
          /* best effort, as everywhere else here */
        }
      }
      return;
    }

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
    if (req.includeRawHtml && !result.rawHtml && SALVAGEABLE.has(result.error ?? '')) {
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
