/**
 * `af doctor` — enumerate every dependency with a probe and a remediation string.
 *
 * by design: exits 0 even when things are down. It is a diagnostic, and an agent
 * told to run it on a dependency failure must be able to read the result rather
 * than have the command itself fail.
 */
import { createConnection } from 'node:net';
import { access, mkdir } from 'node:fs/promises';
import { loadConfig, configPath } from '../config.js';
import { probeSearxng } from '../retrieve/channels.js';
import { browserAvailability } from '../acquire/browser.js';
import { EXIT } from '../contract/errors.js';

export type CheckStatus = 'ok' | 'degraded' | 'failed';

export interface Check {
  key: string;
  status: CheckStatus;
  detail: string;
  required_for: string;
  remediation: string | null;
}

function tcpProbe(port: number, host = '127.0.0.1', timeout = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ port, host });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeout);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

export async function runDoctor(asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const checks: Check[] = [];

  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    key: 'node',
    status: major >= 20 ? 'ok' : 'failed',
    detail: process.versions.node,
    required_for: 'everything',
    remediation: major >= 20 ? null : 'Install Node 20 or newer.',
  });

  // Transport is probed THROUGH the worker subprocess, never imported here.
  //
  // by design: `af doctor` is the command an agent is told to run when something is
  // wrong. Importing the transport would load the native binding whose teardown
  // aborts the process on Windows, so the diagnostic itself would return a crash
  // code — the one command that must always answer cleanly.
  let transport: CheckStatus = 'ok';
  let transportDetail = 'worker reachable (isolated in a child process)';
  try {
    const { transportFetch } = await import('../transport/client.js');
    // Any structured answer proves the worker ran; the connection failure to a dead
    // local port is expected and is not what we are testing.
    const probe = await transportFetch({ url: 'http://127.0.0.1:1/', timeout: 2000 });
    if (probe.error === 'transport_no_output' || probe.error === 'transport_bad_output') {
      transport = 'failed';
      transportDetail = `worker produced no usable output (${probe.error})`;
    }
  } catch (e) {
    transport = 'failed';
    transportDetail = String(e).slice(0, 160);
  }
  checks.push({
    key: 'transport',
    status: transport,
    detail: transportDetail,
    required_for: 'af get',
    remediation:
      transport === 'ok'
        ? null
        : 'npm i (the transport ships a native binding; a missing prebuild for this platform shows up here).',
  });

  // extraction stack
  for (const mod of ['@mozilla/readability', 'linkedom', 'turndown'] as const) {
    let st: CheckStatus = 'ok';
    let d = 'loadable';
    try {
      await import(mod);
    } catch (e) {
      st = 'failed';
      d = String(e).slice(0, 160);
    }
    checks.push({
      key: `extract:${mod}`,
      status: st,
      detail: d,
      required_for: 'af get',
      remediation: st === 'ok' ? null : `npm i ${mod}`,
    });
  }

  // proxy: absent is fine, we fall back to direct
  const proxyUp = cfg.proxy.mode === 'off' ? false : await tcpProbe(cfg.proxy.mixedPort);
  checks.push({
    key: 'proxy:mihomo-mixed-port',
    status: proxyUp ? 'ok' : 'degraded',
    // Says whether af will USE it, not merely whether it is open: the two were the same
    // sentence while `auto` silently ignored the port.
    detail: proxyUp
      ? cfg.proxy.mode === 'auto'
        ? `reachable on 127.0.0.1:${cfg.proxy.mixedPort} and af routes through it (proxy.mode=auto)`
        : `reachable on 127.0.0.1:${cfg.proxy.mixedPort} but proxy.mode=${cfg.proxy.mode}, so af does not use it`
      : `no listener on 127.0.0.1:${cfg.proxy.mixedPort}`,
    required_for: 'optional — af get falls back to a direct connection',
    remediation: proxyUp
      ? null
      : cfg.proxy.mode === 'auto'
        ? 'Nothing is listening, so af connects directly. This is the normal state and blocks nothing. To route through a proxy: add a subscription with `af proxy sub add <url>` and run `af proxy use` — af downloads its own kernel on first use, so there is nothing to install. Set AF_PROXY_MODE=off to silence this check.'
        : `proxy.mode is ${cfg.proxy.mode}, so this port would not be used even if it were open.`,
  });

  // cache dir writability
  let cacheStatus: CheckStatus = 'ok';
  let cacheDetail = cfg.cacheDir;
  try {
    await mkdir(cfg.cacheDir, { recursive: true });
    await access(cfg.cacheDir);
  } catch (e) {
    cacheStatus = 'failed';
    cacheDetail = `${cfg.cacheDir} — ${String(e).slice(0, 120)}`;
  }
  checks.push({
    key: 'cache-dir',
    status: cacheStatus,
    detail: cacheDetail,
    required_for: 'af get --images path',
    remediation: cacheStatus === 'ok' ? null : 'Set AF_CACHE_DIR to a writable location.',
  });

  // by design: display availability is checked here rather than discovered as a
  // launch crash. The browser stage needs an interactive desktop session AND real
  // Chrome, and both absences have distinct remediations.
  const browser = await browserAvailability();
  checks.push({
    key: 'browser-stage',
    status: browser === null ? 'ok' : 'degraded',
    detail:
      browser === null
        ? 'real Chrome present and an interactive desktop session is available (note: this stage opens a VISIBLE window)'
        : browser.reason,
    required_for: 'escalation for client-rendered pages and af login',
    remediation: browser?.remediation ?? null,
  });

  // by design: an actual ?format=json query, not a reachability ping. The JSON API
  // answers 403 when the format is disabled, so a ping reports healthy while every
  // search fails — and a second probe with a default user agent separates that from
  // SearXNG's own bot detection, whose fix is unrelated.
  const sx = await probeSearxng(cfg.searxng.url || null, 6000);
  checks.push({
    key: 'searxng',
    status: sx.ok ? 'ok' : sx.failure === 'not_configured' ? 'degraded' : 'failed',
    detail: `${cfg.searxng.url || '(unset)'} — ${sx.detail}`,
    required_for: 'af search only; af get is unaffected',
    remediation: sx.remediation,
  });

  checks.push({
    key: 'config',
    status: 'ok',
    detail: `defaults in effect; file (optional): ${configPath()}`,
    required_for: 'optional',
    remediation: null,
  });

  if (asJson) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: checks.every((c) => c.status !== 'failed'),
          contract_version: 1,
          checks,
          summary: {
            ok: checks.filter((c) => c.status === 'ok').length,
            degraded: checks.filter((c) => c.status === 'degraded').length,
            failed: checks.filter((c) => c.status === 'failed').length,
          },
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    for (const c of checks) {
      const mark = c.status === 'ok' ? 'ok  ' : c.status === 'degraded' ? 'warn' : 'FAIL';
      process.stdout.write(`[${mark}] ${c.key}: ${c.detail}\n`);
      if (c.remediation) process.stdout.write(`         -> ${c.remediation}\n`);
    }
  }
  return EXIT.OK;
}
