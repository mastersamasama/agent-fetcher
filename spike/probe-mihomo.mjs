// Can af parse the subscription into INLINE mihomo proxies, so every node becomes
// addressable at /proxies/{name}/delay?url=<any target>?
//
// Measured first: nodes supplied by a `proxy-provider` are NOT in /proxies at all — only
// groups and built-ins are — so the per-node, per-URL delay test 404s. That test is the
// whole feature, so af has to own the parsing.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** `ss://base64(method:password)@host:port/?plugin=...#name` */
export function parseSsUri(uri) {
  if (!uri.startsWith('ss://')) return null;
  const hash = uri.indexOf('#');
  const name = hash >= 0 ? decodeURIComponent(uri.slice(hash + 1)) : null;
  const body = hash >= 0 ? uri.slice(5, hash) : uri.slice(5);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;
  let creds;
  try {
    creds = Buffer.from(body.slice(0, at), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = creds.indexOf(':');
  if (colon < 0) return null;
  const cipher = creds.slice(0, colon);
  const password = creds.slice(colon + 1);

  const rest = body.slice(at + 1);
  const q = rest.indexOf('?');
  const hostPort = (q >= 0 ? rest.slice(0, q) : rest).replace(/\/$/, '');
  const lastColon = hostPort.lastIndexOf(':');
  const server = hostPort.slice(0, lastColon);
  const port = Number(hostPort.slice(lastColon + 1));
  if (!server || !Number.isInteger(port)) return null;

  const out = { name, type: 'ss', server, port, cipher, password, udp: true };

  if (q >= 0) {
    const params = new URLSearchParams(rest.slice(q + 1));
    const plugin = params.get('plugin');
    if (plugin) {
      // `simple-obfs;obfs=http;obfs-host=x` — semicolon-delimited, first token is the name.
      const parts = plugin.split(';');
      const pname = parts[0];
      const opts = Object.fromEntries(
        parts.slice(1).map((p) => {
          const i = p.indexOf('=');
          return i < 0 ? [p, true] : [p.slice(0, i), p.slice(i + 1)];
        }),
      );
      if (pname === 'simple-obfs' || pname === 'obfs-local' || pname === 'obfs') {
        out.plugin = 'obfs';
        out['plugin-opts'] = { mode: opts.obfs ?? 'http', ...(opts['obfs-host'] ? { host: opts['obfs-host'] } : {}) };
      }
    }
  }
  return out;
}

export function parseSubscription(body) {
  let text = body;
  // A subscription is normally base64 of a newline-joined URI list; some serve it plain.
  if (/^[A-Za-z0-9+/=\s]+$/.test(body.slice(0, 400)) && !body.includes('://')) {
    text = Buffer.from(body, 'base64').toString('utf8');
  }
  const nodes = [];
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const n = parseSsUri(t);
    if (!n) continue;
    // Names arrive duplicated (two "🇭🇰 Hong Kong"); mihomo rejects a config with
    // duplicate proxy names outright, so they are made unique here rather than dropped.
    let name = n.name || `${n.server}:${n.port}`;
    if (seen.has(name)) {
      let i = 2;
      while (seen.has(`${name} #${i}`)) i += 1;
      name = `${name} #${i}`;
    }
    seen.add(name);
    nodes.push({ ...n, name });
  }
  return nodes;
}

// --- run it against the real subscription -----------------------------------
const dir = join(process.env['TEMP'], 'mihomo');
const url = (await readFile(join(process.env['TEMP'], 'sub_url.txt'), 'utf8')).trim();
const { transportFetch } = await import('../dist/transport/client.js');
const r = await transportFetch({ url, timeout: 25000, includeRawHtml: true });
const nodes = parseSubscription(r.rawHtml ?? '');
console.log('parsed nodes:', nodes.length);
console.log('sample:', JSON.stringify({ ...nodes[0], password: '<redacted>' }));
const withPlugin = nodes.filter((n) => n.plugin).length;
console.log('nodes with an obfs plugin:', withPlugin);
const residential = nodes.filter((n) => /residential/i.test(n.name)).length;
console.log('nodes marked [Residential]:', residential);

const cfg = {
  'mixed-port': 7899,
  'allow-lan': false,
  mode: 'rule',
  'log-level': 'warning',
  'external-controller': '127.0.0.1:9099',
  secret: 'af-probe-secret',
  proxies: nodes,
  'proxy-groups': [{ name: 'AF', type: 'select', proxies: nodes.map((n) => n.name) }],
  rules: ['MATCH,AF'],
};
// Hand-rolled YAML: mihomo accepts JSON as YAML, and JSON needs no quoting rules of its own.
await mkdir(dir, { recursive: true });
await writeFile(join(dir, 'config.yaml'), JSON.stringify(cfg, null, 2), 'utf8');
console.log('wrote inline config with', nodes.length, 'addressable proxies');
