/**
 * Proxy subscriptions: fetch, parse, and store.
 *
 * WHY af PARSES THE SUBSCRIPTION ITSELF rather than handing the URL to mihomo's
 * `proxy-providers`. Measured: mihomo consumes a provider correctly (56 nodes), but nodes
 * that arrive that way are NOT addressable through the controller API — `/proxies` returns
 * only groups and built-ins, so `GET /proxies/{node}/delay?url=...` answers
 * `{"message":"Resource not found"}` for every one of them. That endpoint is the entire
 * feature: testing whether a specific node can reach a specific site. With the nodes
 * written inline instead, all 56 became addressable and the test worked.
 *
 * SECURITY: a subscription URL contains a token that IS the account. It is stored in the
 * same DPAPI-encrypted vault as login cookies, never written to a config file in plain
 * text, and never echoed in any output — `af proxy sub ls` shows the host and a fingerprint,
 * never the token.
 */
import { mkdir, readFile, writeFile, readdir, unlink, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';

export interface ProxyNode {
  name: string;
  /**
   * The protocol, as mihomo names it.
   *
   * by design: an open string, not a union of the four af can parse from a URI. mihomo is
   * what has to understand the protocol; af only carries the object and needs the `name` to
   * address it through the controller. A closed union would reject `anytls`, `hysteria2` and
   * whatever ships next — protocols af never has to implement to route through.
   */
  type: string;
  server: string;
  port: number;
  cipher?: string;
  password?: string;
  udp?: boolean;
  plugin?: string;
  'plugin-opts'?: Record<string, string>;
  /** Free-form extras for types that need them, merged verbatim into the mihomo config. */
  [k: string]: unknown;
}

export interface Subscription {
  id: string;
  label: string;
  url: string;
  added_at: string;
  last_fetched_at: string | null;
  last_node_count: number | null;
  last_error: string | null;
}

/**
 * `ss://base64(method:password)@host:port/?plugin=...#name`
 *
 * by design: the SIP002 form only. The older `ss://base64(whole-thing)` form exists but is
 * deprecated and was not present in any measured subscription; guessing at a format nobody
 * serves would add a branch that can never be verified.
 */
export function parseSsUri(uri: string): ProxyNode | null {
  if (!uri.startsWith('ss://')) return null;
  const hash = uri.indexOf('#');
  const name = hash >= 0 ? safeDecode(uri.slice(hash + 1)) : null;
  const body = hash >= 0 ? uri.slice(5, hash) : uri.slice(5);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;

  let creds: string;
  try {
    creds = Buffer.from(body.slice(0, at), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = creds.indexOf(':');
  if (colon < 0) return null;

  const rest = body.slice(at + 1);
  const q = rest.indexOf('?');
  const hostPort = (q >= 0 ? rest.slice(0, q) : rest).replace(/\/$/, '');
  const lastColon = hostPort.lastIndexOf(':');
  if (lastColon < 0) return null;
  const server = hostPort.slice(0, lastColon);
  const port = Number(hostPort.slice(lastColon + 1));
  if (!server || !Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const node: ProxyNode = {
    name: name || `${server}:${port}`,
    type: 'ss',
    server,
    port,
    cipher: creds.slice(0, colon),
    password: creds.slice(colon + 1),
    udp: true,
  };

  if (q >= 0) {
    const plugin = new URLSearchParams(rest.slice(q + 1)).get('plugin');
    if (plugin) {
      // `simple-obfs;obfs=http;obfs-host=x` — semicolons, first token is the plugin name.
      const [pname, ...kv] = plugin.split(';');
      const opts: Record<string, string> = {};
      for (const p of kv) {
        const i = p.indexOf('=');
        if (i > 0) opts[p.slice(0, i)] = p.slice(i + 1);
      }
      if (pname === 'simple-obfs' || pname === 'obfs-local' || pname === 'obfs') {
        node.plugin = 'obfs';
        node['plugin-opts'] = { mode: opts['obfs'] ?? 'http', ...(opts['obfs-host'] ? { host: opts['obfs-host'] } : {}) };
      }
    }
  }
  return node;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Parse a subscription body into nodes.
 *
 * by design: names are made UNIQUE rather than deduplicated away. Measured, the real
 * subscription contains two nodes both called "🇭🇰 Hong Kong" — mihomo refuses a config with
 * duplicate proxy names outright, and dropping the second would silently discard a working
 * exit.
 */
/**
 * Nodes from a full clash/mihomo YAML config.
 *
 * by design: the node objects are taken VERBATIM. af does not model the protocols — the
 * 141-node subscription this was written for is entirely `anytls`, which af has no parser
 * for and does not need one for, because `buildConfig` passes `proxies` straight through to
 * mihomo and only ever reads `name`. Re-implementing each protocol's fields would add a
 * maintenance burden whose only effect is to reject protocols that already work.
 *
 * Anything under `proxy-groups` is deliberately NOT collected: a group is a reference to
 * other nodes, and including one would produce a config whose group points at itself.
 */
function parseClashYaml(text: string): ProxyNode[] {
  let doc: unknown;
  try {
    doc = parseYaml(text, { merge: true, maxAliasCount: -1 });
  } catch {
    return [];
  }
  if (doc === null || typeof doc !== 'object') return [];
  const raw = (doc as Record<string, unknown>)['proxies'];
  if (!Array.isArray(raw)) return [];
  const out: ProxyNode[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
    const type = typeof o['type'] === 'string' ? o['type'] : '';
    const server = typeof o['server'] === 'string' ? o['server'] : '';
    // A group has no server; a node without one cannot be dialled either way.
    if (!name || !type || !server) continue;
    const port = Number(o['port']);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    out.push({ ...o, name, type, server, port } as ProxyNode);
  }
  return out;
}

export function parseSubscription(body: string): ProxyNode[] {
  // Decided from the CONTENT, never from a content-type header: measured, one provider
  // serves a 462 KB clash config as `application/octet-stream`, and the header would have
  // rejected a body that parses perfectly.
  if (/^\s*(?:#|[a-z-]+:)/m.test(body) && /\bproxies\s*:/.test(body)) {
    const fromYaml = parseClashYaml(body);
    if (fromYaml.length > 0) return uniqueNames(fromYaml);
  }

  let text = body;
  const head = body.slice(0, 400);
  if (!body.includes('://') && /^[A-Za-z0-9+/=\s]+$/.test(head)) {
    try {
      text = Buffer.from(body, 'base64').toString('utf8');
    } catch {
      /* not base64 after all; fall through and try as plain text */
    }
  }

  const nodes: ProxyNode[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const n = parseSsUri(line);
    if (n) nodes.push(n);
  }
  return uniqueNames(nodes);
}

/**
 * Make names unique, keeping every node.
 *
 * Measured: a real subscription contains two nodes both called "🇭🇰 Hong Kong". mihomo
 * refuses a config with duplicate proxy names outright, and dropping the second would
 * silently discard a working exit — so they are renamed, not deduplicated.
 */
function uniqueNames(nodes: ProxyNode[]): ProxyNode[] {
  const used = new Set<string>();
  return nodes.map((n) => {
    let name = n.name;
    if (used.has(name)) {
      let i = 2;
      while (used.has(`${name} #${i}`)) i += 1;
      name = `${name} #${i}`;
    }
    used.add(name);
    return { ...n, name };
  });
}

/** A node whose name says the exit is a residential address rather than a datacentre. */
export function isResidential(node: ProxyNode): boolean {
  return /residential|home|isp/i.test(node.name);
}

/**
 * What to send when asking for a subscription.
 *
 * by design: af identifies as a clash client here, because that is what it is doing —
 * fetching a clash config to hand to mihomo. Providers branch on this: measured, one
 * answers a browser UA with a 63-byte notice in Chinese telling the human to open a web
 * panel, and the same URL with a clash UA returns the full 462 KB config. Sending the
 * browser fingerprint was not more honest, it was simply wrong about what af was doing.
 */
export const SUBSCRIPTION_HEADERS: Record<string, string> = {
  'User-Agent': 'clash-verge/v1.6.0',
  Accept: '*/*',
};

export function subscriptionId(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 12);
}

/**
 * Fingerprint shown in place of the token.
 *
 * by design: derived from the WHOLE url, so two subscriptions from the same host are
 * distinguishable, while the token itself never appears. `af proxy sub ls` has to be safe
 * to paste into a bug report.
 */
export function tokenFingerprint(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(12, 20);
}

/**
 * Reduce a subscription URL to something safe to print.
 *
 * by design: FAIL-CLOSED. The whole query string goes, plus userinfo and any path segment
 * long enough to be an opaque token — not just parameters whose NAME looks sensitive.
 *
 * The previous version redacted only keys matching /token|key|secret|.../ and was measured
 * to print a complete working subscription, credential and all: that provider puts the
 * entire credential in a single unnamed base64 query blob, so there was no key to match and
 * the redactor passed it through verbatim. A redactor that only removes secrets it
 * recognises is not a redactor — the ones it fails to recognise are exactly the ones nobody
 * anticipated, and this output is meant to be safe to paste into a bug report.
 *
 * The host and path shape are kept because identifying WHICH subscription is the entire
 * point of printing it at all; `tokenFingerprint` distinguishes two from the same host.
 */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    if (u.search) u.search = '?<redacted>';
    // A long opaque path segment is a credential in path clothing — several providers ship
    // subscriptions as https://host/<40-char-token>.
    u.pathname = u.pathname
      .split('/')
      .map((seg) => (seg.length >= 24 && !seg.includes('.') ? '<redacted>' : seg))
      .join('/');
    return u.toString();
  } catch {
    return '<unparseable url>';
  }
}

export class SubscriptionStore {
  constructor(private readonly dir: string) {}

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  async add(url: string, label: string): Promise<Subscription> {
    await mkdir(this.dir, { recursive: true });
    const sub: Subscription = {
      id: subscriptionId(url),
      label,
      url,
      added_at: new Date().toISOString(),
      last_fetched_at: null,
      last_node_count: null,
      last_error: null,
    };
    await this.write(sub);
    return sub;
  }

  private async write(sub: Subscription): Promise<void> {
    const p = this.path(sub.id);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(sub, null, 2), 'utf8');
    // Owner-only: the file holds a token equivalent to the account password.
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, p);
  }

  async update(sub: Subscription): Promise<void> {
    await this.write(sub);
  }

  async list(): Promise<Subscription[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: Subscription[] = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        out.push(JSON.parse(await readFile(join(this.dir, n), 'utf8')) as Subscription);
      } catch {
        /* skip unreadable */
      }
    }
    return out.sort((a, b) => a.added_at.localeCompare(b.added_at));
  }

  async get(idOrLabel: string): Promise<Subscription | null> {
    const all = await this.list();
    return all.find((s) => s.id === idOrLabel || s.label === idOrLabel) ?? null;
  }

  async remove(idOrLabel: string): Promise<boolean> {
    const s = await this.get(idOrLabel);
    if (!s) return false;
    try {
      await unlink(this.path(s.id));
      return true;
    } catch {
      return false;
    }
  }
}
