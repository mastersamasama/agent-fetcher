/**
 * af's own mihomo instance.
 *
 * WHY af RUNS ITS OWN rather than driving the user's. The existing rule in config.ts says
 * af must never write to a shared proxy controller, because changing the selected node
 * changes the exit for every other program on the machine — a global side effect nobody
 * asked for and nobody can see. That rule is right, and it is exactly why node selection
 * needs a SEPARATE instance: af's own process, its own port, its own config. Switching
 * nodes there affects af and nothing else, and the user's own clash keeps running
 * untouched on 7890.
 *
 * The two coexist deliberately: `proxy.mode: auto` still uses whatever kernel is on 7890
 * as a plain proxy, and af's instance is only started when a subscription has been added
 * and a node is being tested or selected.
 *
 * WHY THE CONTROLLER API AND NOT A CONFIG REWRITE: testing 56 nodes by rewriting the config
 * and restarting is 56 restarts. Through the API it is 56 concurrent requests — measured at
 * 12-15 seconds for the whole set against a given target URL.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile, access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { tcpProbe } from '../acquire/localproxy.js';
import type { ProxyNode } from './subscription.js';

/**
 * Ports af's instance uses.
 *
 * by design: NOT 7890. That is clash/mihomo's conventional mixed port and is very likely
 * already taken by the user's own client — binding it would either fail or, worse, make
 * af's traffic and theirs indistinguishable.
 */
export const AF_MIXED_PORT = 7897;
export const AF_CONTROLLER_PORT = 9097;

export const GROUP_NAME = 'AF';

export interface MihomoPaths {
  dir: string;
  configPath: string;
  binary: string;
  secretPath: string;
}

export function mihomoPaths(cacheDir: string): MihomoPaths {
  const dir = join(cacheDir, 'mihomo');
  return {
    dir,
    configPath: join(dir, 'config.yaml'),
    binary: join(dir, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'),
    secretPath: join(dir, 'secret'),
  };
}

export async function binaryPresent(cacheDir: string): Promise<boolean> {
  if (process.env['AF_MIHOMO_PATH']) {
    try {
      await access(process.env['AF_MIHOMO_PATH']);
      return true;
    } catch {
      return false;
    }
  }
  try {
    await access(mihomoPaths(cacheDir).binary);
    return true;
  } catch {
    return false;
  }
}

/**
 * The controller secret.
 *
 * by design: generated, persisted, and required. The controller can select exits and
 * inspect traffic; an unauthenticated one bound even to loopback is reachable by every
 * process on the machine, including a browser page via a plain form POST.
 */
/**
 * The stored secret, or null.
 *
 * by design: READ-ONLY. `af proxy status` used `ensureSecret`, which meant a status query
 * created state — and pointlessly: a freshly generated secret cannot authenticate to a
 * controller that is already running with a different one, so the request failed anyway and
 * the error was swallowed. Absent secret now means "not ours", which is the truth.
 */
export async function readSecret(paths: MihomoPaths): Promise<string | null> {
  try {
    const s = (await readFile(paths.secretPath, 'utf8')).trim();
    return s || null;
  } catch {
    return null;
  }
}

export async function ensureSecret(paths: MihomoPaths): Promise<string> {
  try {
    const s = (await readFile(paths.secretPath, 'utf8')).trim();
    if (s) return s;
  } catch {
    /* generate below */
  }
  const s = randomBytes(24).toString('hex');
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.secretPath, s, 'utf8');
  return s;
}

export interface ConfigOptions {
  nodes: ProxyNode[];
  secret: string;
  mixedPort?: number;
  controllerPort?: number;
}

/**
 * Build the config.
 *
 * by design: emitted as JSON. mihomo parses YAML, and JSON is a subset of it — which means
 * no quoting rules of our own to get wrong on node names that contain emoji, brackets and
 * spaces. Measured: every one of the 56 real node names is non-ASCII.
 */
export function buildConfig(opts: ConfigOptions): string {
  const names = opts.nodes.map((n) => n.name);
  return JSON.stringify(
    {
      'mixed-port': opts.mixedPort ?? AF_MIXED_PORT,
      'allow-lan': false,
      mode: 'global',
      'log-level': 'warning',
      // Loopback only. This controller can change where af's traffic exits.
      'external-controller': `127.0.0.1:${opts.controllerPort ?? AF_CONTROLLER_PORT}`,
      secret: opts.secret,
      // by design: af's kernel resolves node hostnames ITSELF, over DoH, instead of asking
      // the operating system.
      //
      // WHY: measured on a machine also running Clash Verge — a system-wide client with
      // fake-ip enabled hijacks DNS for every process, so every node hostname resolves to
      // Clash's 198.18.0.0/15 reserved range and af's kernel dials an address only the
      // OTHER client can route. Resolving over HTTPS to an IP literal needs no bootstrap
      // lookup, so there is nothing left for the interception to answer: measured, the OS
      // returned 198.18.0.206 for a node hostname where this resolver returns the real
      // 155.254.102.213.
      //
      // Stated precisely, because it is tempting to over-claim: this removes af's
      // DEPENDENCE on a resolver it does not control. It is NOT established that fake-ip
      // alone breaks reachability — a second subscription whose hostnames are hijacked
      // identically reached 54 of 56 nodes, because the other client's TUN maps its own
      // fake addresses back. What that arrangement does guarantee is that af's traffic
      // leaves through the OTHER client's exit rather than the node af selected, which
      // makes per-node selection meaningless — measured: two nodes in different countries
      // both egressed from the same address.
      //
      // `enhanced-mode: normal` is explicit: af must NOT create a fake-ip layer of its own.
      // Two nested fake-ip mappings is the failure this exists to escape.
      dns: {
        enable: true,
        'enhanced-mode': 'normal',
        // Plain `listen` is omitted: this resolver serves af's kernel, not the machine.
        'prefer-h3': false,
        'use-hosts': false,
        'use-system-hosts': false,
        // IP literals, so resolving the resolver is never required.
        nameserver: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
        // Node hostnames are resolved DIRECTLY, never through the proxy being dialled —
        // that would require the node to be reachable in order to learn how to reach it.
        'proxy-server-nameserver': ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
        'respect-rules': false,
      },
      proxies: opts.nodes,
      'proxy-groups': [{ name: GROUP_NAME, type: 'select', proxies: names.length ? names : ['DIRECT'] }],
      // `mode: global` plus a single MATCH rule: af wants every request it makes to go
      // through the selected node, with no geo/domain rules deciding otherwise behind its
      // back. A rule set that silently sent some hosts DIRECT would make a per-node
      // reachability result mean nothing.
      rules: [`MATCH,${GROUP_NAME}`],
    },
    null,
    2,
  );
}

export interface Controller {
  base: string;
  secret: string;
}

async function api<T>(c: Controller, path: string, init?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), init?.timeoutMs ?? 15000);
  try {
    const res = await fetch(`${c.base}${path}`, {
      method: init?.method ?? 'GET',
      headers: { Authorization: `Bearer ${c.secret}`, 'Content-Type': 'application/json' },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: ctl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`http_${res.status}:${text.slice(0, 120)}`);
    return (text ? JSON.parse(text) : {}) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function controllerUp(port = AF_CONTROLLER_PORT): Promise<boolean> {
  return tcpProbe(port, '127.0.0.1', 500);
}

export async function start(paths: MihomoPaths, controllerPort = AF_CONTROLLER_PORT): Promise<ChildProcess | null> {
  if (await controllerUp(controllerPort)) return null; // already running; reuse it
  const bin = process.env['AF_MIHOMO_PATH'] ?? paths.binary;
  const child = spawn(bin, ['-d', paths.dir], {
    // MUST be detached. Measured: with `detached: false` the controller answered while the
    // `af` invocation was alive and the process died the instant it exited — so
    // `af proxy use` reported success, and the very next command found nothing listening
    // on the mixed port. A proxy that only exists during one CLI call is useless, because
    // the whole point is for a LATER `af get` to route through it.
    //
    // `stdio: 'ignore'` for the same reason a pipe would break it: nobody is left to read
    // it, and a full pipe blocks the child.
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  // Released from the parent's event loop, so `af` can exit while mihomo keeps running.
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await controllerUp(controllerPort)) return child;
    await new Promise((r) => setTimeout(r, 400));
  }
  child.kill();
  throw new Error('mihomo did not open its controller within 20s');
}

export interface ProxyInfo {
  name: string;
  type: string;
  now?: string;
  all?: string[];
}

export async function listProxies(c: Controller): Promise<Record<string, ProxyInfo>> {
  const d = await api<{ proxies: Record<string, ProxyInfo> }>(c, '/proxies');
  return d.proxies;
}

export async function nodeNames(c: Controller): Promise<string[]> {
  const ps = await listProxies(c);
  // Selecting on type excludes DIRECT, REJECT and the group itself without having to know
  // their names, which differ between mihomo builds.
  return Object.entries(ps)
    .filter(([, v]) => v.type !== 'Selector' && v.type !== 'Direct' && v.type !== 'Reject' && v.type !== 'Compatible' && v.type !== 'Pass')
    .map(([k]) => k);
}

/**
 * Latency of ONE node against ONE target URL, or null if it cannot reach it.
 *
 * This is the feature: "can this node reach the site I care about", not "is this node up".
 * Measured, the answer differs by target — of 56 nodes, 54 reached gstatic, 52 reached
 * google.com and 50 reached tech.meituan.com. A generic health check would have called all
 * three sets identical.
 */
export async function delay(c: Controller, node: string, url: string, timeoutMs = 5000): Promise<number | null> {
  try {
    const q = new URLSearchParams({ url, timeout: String(timeoutMs) });
    const d = await api<{ delay?: number }>(c, `/proxies/${encodeURIComponent(node)}/delay?${q}`, {
      timeoutMs: timeoutMs + 7000,
    });
    return typeof d.delay === 'number' ? d.delay : null;
  } catch {
    // Unreachable is a normal outcome here, not an error to propagate: half the point of
    // the sweep is finding which nodes fail.
    return null;
  }
}

export interface NodeResult {
  node: string;
  delayMs: number | null;
  residential: boolean;
}

/**
 * Test every node against one target.
 *
 * by design: bounded concurrency rather than all at once. Each probe is a real connection
 * through a real exit; 56 simultaneous ones make the slower nodes time out purely from
 * local contention and report as unreachable when they are not.
 */
export async function testAll(
  c: Controller,
  nodes: string[],
  url: string,
  opts: { timeoutMs?: number; concurrency?: number } = {},
): Promise<NodeResult[]> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const concurrency = opts.concurrency ?? 14;
  const out: NodeResult[] = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, nodes.length) }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= nodes.length) return;
      const node = nodes[idx]!;
      out.push({ node, delayMs: await delay(c, node, url, timeoutMs), residential: /residential|home|isp/i.test(node) });
    }
  });
  await Promise.all(workers);
  // Sorted so the caller never has to: reachable first, fastest first, and a stable
  // tiebreak on name so two identical runs produce identical output.
  return out.sort((a, b) => {
    if ((a.delayMs === null) !== (b.delayMs === null)) return a.delayMs === null ? 1 : -1;
    if (a.delayMs !== null && b.delayMs !== null && a.delayMs !== b.delayMs) return a.delayMs - b.delayMs;
    return a.node.localeCompare(b.node);
  });
}

export async function select(c: Controller, node: string): Promise<void> {
  await api(c, `/proxies/${encodeURIComponent(GROUP_NAME)}`, { method: 'PUT', body: { name: node } });
}

export async function selected(c: Controller): Promise<string | null> {
  const ps = await listProxies(c);
  return ps[GROUP_NAME]?.now ?? null;
}

/**
 * Stop af's instance.
 *
 * by design: this exists because `start` detaches. A background process a tool starts and
 * provides no way to stop is a process the user discovers months later in Task Manager and
 * cannot attribute — so the off switch ships with the on switch.
 *
 * by design: matched on the PORT rather than the image name. The user may well run their
 * own mihomo (measured on this machine: a Clash Verge instance was already running), and
 * killing by name would take theirs down too.
 */
export async function stop(controllerPort = AF_CONTROLLER_PORT): Promise<{ stopped: boolean; pid: number | null }> {
  if (!(await controllerUp(controllerPort))) return { stopped: false, pid: null };
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);

  try {
    if (process.platform === 'win32') {
      const { stdout } = await run('netstat', ['-ano']);
      const line = stdout.split(/\r?\n/).find((l) => l.includes(`127.0.0.1:${controllerPort}`) && l.includes('LISTENING'));
      const pid = line ? Number(line.trim().split(/\s+/).pop()) : null;
      if (!pid || !Number.isInteger(pid)) return { stopped: false, pid: null };
      await run('taskkill', ['/F', '/PID', String(pid)]);
      return { stopped: true, pid };
    }
    const { stdout } = await run('lsof', ['-ti', `tcp:${controllerPort}`]);
    const pid = Number(stdout.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid)) return { stopped: false, pid: null };
    process.kill(pid, 'SIGTERM');
    return { stopped: true, pid };
  } catch {
    return { stopped: false, pid: null };
  }
}
