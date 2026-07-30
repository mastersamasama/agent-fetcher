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
    process.stdout.write(JSON.stringify({ ok: true, result } satisfies WorkerResponse));
    // Politeness only: it does not prevent the teardown crash, and the parent does
    // not depend on this process exiting cleanly.
    await closeAllSessions().catch(() => {});
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, threw: String(e).slice(0, 400) } satisfies WorkerResponse));
  }
}

void main();
