/**
 * `af proxy` — subscriptions, node testing, and exit selection.
 *
 * by design: the reachability test takes a TARGET URL, and defaults to one only when the
 * caller gives none. Measured on 56 real nodes: 54 reached gstatic's 204 endpoint, 52
 * reached google.com and 50 reached tech.meituan.com — three different sets. A node that
 * passes a generic health check can still be unable to reach the site you actually want,
 * so "is it up" is the wrong question and this asks the right one.
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EXIT, afError } from '../contract/errors.js';
import { ensureBinary } from '../proxy/download.js';
import { loadConfig } from '../config.js';
import { transportFetch } from '../transport/client.js';
import {
  SubscriptionStore,
  parseSubscription,
  redactUrl,
  SUBSCRIPTION_HEADERS,
  tokenFingerprint,
  isResidential,
  type ProxyNode,
} from '../proxy/subscription.js';
import {
  mihomoPaths,
  binaryPresent,
  ensureSecret,
  readSecret,
  buildConfig,
  start,
  controllerUp,
  nodeNames,
  testAll,
  select,
  selected,
  stop,
  AF_MIXED_PORT,
  AF_CONTROLLER_PORT,
  type Controller,
} from '../proxy/mihomo.js';

const DEFAULT_TARGET = 'https://www.gstatic.com/generate_204';

function emit(o: unknown, asJson: boolean, human: () => string): number {
  process.stdout.write(asJson ? JSON.stringify(o, null, 2) + '\n' : human());
  return EXIT.OK;
}

function storeFor(cacheDir: string): SubscriptionStore {
  // Under the CONFIG-adjacent sessions directory rather than the cache: a subscription
  // token is credential material and `af cache gc` must never be able to sweep it.
  return new SubscriptionStore(join(cacheDir, 'sessions', 'subscriptions'));
}

export async function runProxySubAdd(url: string, label: string | null, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  if (!/^https?:\/\//i.test(url)) {
    process.stdout.write(
      JSON.stringify(
        afError('USAGE_ERROR', 'A subscription must be an http(s) URL.', { given: redactUrl(url) }, {
          human: 'Paste the subscription link from your provider.',
          agent: 'Nothing was stored.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.USAGE_ERROR;
  }

  const store = storeFor(cfg.cacheDir);
  const sub = await store.add(url, label ?? new URL(url).hostname);

  // Fetched immediately, because a subscription that cannot be parsed should fail now
  // rather than the first time someone needs an exit.
  const r = await transportFetch({ url, timeout: 25000, includeRawHtml: true, headers: SUBSCRIPTION_HEADERS });
  const nodes = parseSubscription(r.rawHtml ?? '');
  sub.last_fetched_at = new Date().toISOString();
  sub.last_node_count = nodes.length;
  sub.last_error = nodes.length === 0 ? (r.error ?? 'no nodes parsed from the response') : null;
  await store.update(sub);

  if (nodes.length === 0) {
    process.stdout.write(
      JSON.stringify(
        afError('CONFIG_ERROR', 'The subscription was stored but yielded no usable nodes.', {
          id: sub.id,
          url: redactUrl(url),
          status: r.statusCode,
          detail: sub.last_error,
        }, {
          human: 'Check the link in a browser: it should return a list of proxy URIs, usually base64-encoded.',
          agent:
            'Only Shadowsocks (ss://) URIs are parsed today. A subscription of vmess/trojan/vless links will store but produce nothing.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.CONFIG_ERROR;
  }

  const residential = nodes.filter(isResidential).length;
  return emit(
    {
      ok: true,
      contract_version: 1,
      id: sub.id,
      label: sub.label,
      // NEVER the token. This output has to be safe to paste into a bug report.
      url: redactUrl(url),
      token_fingerprint: tokenFingerprint(url),
      nodes: nodes.length,
      residential_nodes: residential,
      next: 'af proxy test <url>   — check which nodes can reach the site you care about',
    },
    asJson,
    () =>
      `added ${sub.label} (${sub.id})\nnodes      ${nodes.length}${residential ? ` (${residential} residential)` : ''}\n` +
      `url        ${redactUrl(url)}\nnext       af proxy test <url>\n`,
  );
}

export async function runProxySubLs(asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const subs = await storeFor(cfg.cacheDir).list();
  const rows = subs.map((s) => ({
    id: s.id,
    label: s.label,
    url: redactUrl(s.url),
    token_fingerprint: tokenFingerprint(s.url),
    nodes: s.last_node_count,
    last_fetched_at: s.last_fetched_at,
    last_error: s.last_error,
  }));
  return emit({ ok: true, contract_version: 1, subscriptions: rows }, asJson, () =>
    rows.length === 0
      ? 'no subscriptions stored\n'
      : rows.map((r) => `${r.label.padEnd(20)} ${r.id}  nodes=${r.nodes ?? '?'}  ${r.url}\n`).join(''),
  );
}

export async function runProxySubRm(idOrLabel: string, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const gone = await storeFor(cfg.cacheDir).remove(idOrLabel);
  process.stdout.write(
    asJson
      ? JSON.stringify({ ok: gone, contract_version: 1, removed: gone ? idOrLabel : null }, null, 2) + '\n'
      : `${gone ? 'removed' : 'not found'} ${idOrLabel}\n`,
  );
  return gone ? EXIT.OK : EXIT.NOT_FOUND;
}

/** Merge every stored subscription into one node list, so `af proxy test` sees them all. */
async function allNodes(cacheDir: string): Promise<{ nodes: ProxyNode[]; problems: string[] }> {
  const store = storeFor(cacheDir);
  const subs = await store.list();
  const nodes: ProxyNode[] = [];
  const problems: string[] = [];
  const used = new Set<string>();
  for (const s of subs) {
    const r = await transportFetch({ url: s.url, timeout: 25000, includeRawHtml: true, headers: SUBSCRIPTION_HEADERS });
    const parsed = parseSubscription(r.rawHtml ?? '');
    if (parsed.length === 0) {
      problems.push(`${s.label}: ${r.error ?? 'no nodes'}`);
      continue;
    }
    for (const n of parsed) {
      // Two providers commonly both offer "🇭🇰 Hong Kong"; mihomo rejects duplicate names,
      // and prefixing with the subscription label keeps which provider it came from.
      let name = subs.length > 1 ? `[${s.label}] ${n.name}` : n.name;
      if (used.has(name)) {
        let i = 2;
        while (used.has(`${name} #${i}`)) i += 1;
        name = `${name} #${i}`;
      }
      used.add(name);
      nodes.push({ ...n, name });
    }
    s.last_fetched_at = new Date().toISOString();
    s.last_node_count = parsed.length;
    s.last_error = null;
    await store.update(s);
  }
  return { nodes, problems };
}

async function ensureRunning(cacheDir: string): Promise<{ controller: Controller; nodes: ProxyNode[] } | number> {
  const paths = mihomoPaths(cacheDir);

  // by design: NODES ARE RESOLVED FIRST, before the kernel is fetched. Measured on a fresh
  // profile with no subscription: af downloaded 47 MB and then reported "no proxy nodes are
  // available" — it paid for a kernel it had already established it had nothing to run
  // through. Cheap question first.
  const { nodes, problems } = await allNodes(cacheDir);
  if (nodes.length === 0) {
    process.stdout.write(
      JSON.stringify(
        afError('CONFIG_ERROR', 'No proxy nodes are available.', { problems }, {
          human: 'Add a subscription: af proxy sub add <url>',
          agent:
            'No subscription is stored, or every stored one failed to yield nodes. evidence.problems says which. Nothing was downloaded: af fetches the proxy kernel only once there is something to route through it.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.CONFIG_ERROR;
  }

  if (!(await binaryPresent(cacheDir))) {
    // by design: fetched HERE, not in a postinstall script. Someone who never touches
    // `af proxy` should not pay 47 MB for a kernel they will not run, and a network fetch
    // during `npm install` fails in exactly the environments least able to explain why.
    const got = await ensureBinary(paths.binary, { onProgress: (m) => process.stderr.write(`af: ${m}\n`) });
    if (!got.ok) {
      process.stdout.write(
        JSON.stringify(
          afError(
            'TIER_UNAVAILABLE',
            'The proxy kernel could not be obtained.',
            { expected_at: paths.binary, version: got.version, detail: got.error },
            {
              human: `af tried to download mihomo ${got.version} and could not (${got.error}). Fetch it from https://github.com/MetaCubeX/mihomo/releases, put the executable at ${paths.binary}, or set AF_MIHOMO_PATH.`,
              agent:
                'af downloads this itself on first use; evidence.detail says why that failed. af manages its OWN instance on a separate port, so it never conflicts with a client the user already runs.',
            },
          ),
          null,
          2,
        ) + '\n',
      );
      return EXIT.TIER_UNAVAILABLE;
    }
  }

  const secret = await ensureSecret(paths);
  await mkdir(paths.dir, { recursive: true });
  const cfgText = buildConfig({ nodes, secret });
  // Rewritten only when it changed: mihomo is not restarted for an identical config, so a
  // repeated `af proxy test` reuses the running instance instead of paying startup again.
  let existing: string | null = null;
  try {
    existing = await readFile(paths.configPath, 'utf8');
  } catch {
    /* first run */
  }
  const changed = existing !== cfgText;
  if (changed) await writeFile(paths.configPath, cfgText, 'utf8');

  if (changed && (await controllerUp())) {
    process.stderr.write('af: node list changed; restart af proxy (kill mihomo) to pick it up\n');
  }
  await start(paths);
  return { controller: { base: `http://127.0.0.1:${AF_CONTROLLER_PORT}`, secret }, nodes };
}

export async function runProxyTest(target: string | null, asJson: boolean, limit: number): Promise<number> {
  const cfg = await loadConfig();
  const ready = await ensureRunning(cfg.cacheDir);
  if (typeof ready === 'number') return ready;

  const url = target ?? DEFAULT_TARGET;
  const names = await nodeNames(ready.controller);
  const started = Date.now();
  const results = await testAll(ready.controller, names, url);
  const reachable = results.filter((r) => r.delayMs !== null);

  return emit(
    {
      ok: true,
      contract_version: 1,
      target: url,
      tested: results.length,
      reachable: reachable.length,
      took_ms: Date.now() - started,
      current: await selected(ready.controller),
      // Ranked, so a caller reads the top row and stops.
      nodes: results.slice(0, limit).map((r) => ({ node: r.node, delay_ms: r.delayMs, residential: r.residential })),
      note:
        'Reachability is per TARGET, not per node: a node that answers a generic health check may still be unable to reach this site.',
    },
    asJson,
    () =>
      `target     ${url}\nreachable  ${reachable.length}/${results.length}  (${Date.now() - started}ms)\n\n` +
      results
        .slice(0, limit)
        .map(
          (r) =>
            `  ${(r.delayMs === null ? 'unreachable' : `${r.delayMs}ms`).padStart(11)}  ${r.residential ? '[res] ' : '      '}${r.node}\n`,
        )
        .join(''),
  );
}

/**
 * `af proxy use` — pick an exit.
 *
 * by design: with no argument it picks the fastest node that can reach the TARGET, and
 * prefers a residential one on a tie within 20%. Residential addresses are what services
 * like YouTube and Cloudflare treat as human; measured, YouTube refused this machine's
 * direct IP with "Sign in to confirm you're not a bot" and served the same request without
 * complaint through a residential exit.
 */
export async function runProxyUse(nodeOrNull: string | null, target: string | null, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const ready = await ensureRunning(cfg.cacheDir);
  if (typeof ready === 'number') return ready;

  let chosen = nodeOrNull;
  let ranked: Awaited<ReturnType<typeof testAll>> = [];
  if (!chosen) {
    const names = await nodeNames(ready.controller);
    ranked = await testAll(ready.controller, names, target ?? DEFAULT_TARGET);
    const reachable = ranked.filter((r) => r.delayMs !== null);
    if (reachable.length === 0) {
      process.stdout.write(
        JSON.stringify(
          afError('DEPENDENCY_DOWN', 'No node could reach the target.', { target: target ?? DEFAULT_TARGET, tested: ranked.length }, {
            human: 'Check that your subscription is still valid.',
            agent: 'Every node failed against this target. That is a subscription or network problem, not a per-node one.',
          }),
          null,
          2,
        ) + '\n',
      );
      return EXIT.DEPENDENCY_DOWN;
    }
    const best = reachable[0]!;
    const nearby = reachable.filter((r) => r.delayMs! <= best.delayMs! * 1.2);
    chosen = (nearby.find((r) => r.residential) ?? best).node;
  }

  await select(ready.controller, chosen);
  const now = await selected(ready.controller);
  return emit(
    {
      ok: true,
      contract_version: 1,
      selected: now,
      proxy_url: `http://127.0.0.1:${AF_MIXED_PORT}`,
      chosen_by: nodeOrNull ? 'explicit' : 'fastest_reachable_preferring_residential',
      target: nodeOrNull ? null : (target ?? DEFAULT_TARGET),
      usage: `af get <url> --proxy http://127.0.0.1:${AF_MIXED_PORT}`,
    },
    asJson,
    () => `selected   ${now}\nproxy      http://127.0.0.1:${AF_MIXED_PORT}\nusage      af get <url> --proxy http://127.0.0.1:${AF_MIXED_PORT}\n`,
  );
}

export async function runProxyStop(asJson: boolean): Promise<number> {
  const r = await stop();
  process.stdout.write(
    asJson
      ? JSON.stringify({ ok: true, contract_version: 1, ...r }, null, 2) + '\n'
      : r.stopped
        ? `stopped af's mihomo (pid ${r.pid})\n`
        : "af's mihomo was not running\n",
  );
  return EXIT.OK;
}

export async function runProxyStatus(asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const paths = mihomoPaths(cfg.cacheDir);
  const present = await binaryPresent(cfg.cacheDir);
  const up = await controllerUp();
  const subs = await storeFor(cfg.cacheDir).list();
  let current: string | null = null;
  if (up) {
    // Read, never create: a status query must not leave state behind, and a secret we just
    // invented could not authenticate to an instance that is already running anyway.
    const secret = await readSecret(paths);
    if (secret) {
      try {
        current = await selected({ base: `http://127.0.0.1:${AF_CONTROLLER_PORT}`, secret });
      } catch {
        /* running but not ours, or not ready */
      }
    }
  }
  return emit(
    {
      ok: true,
      contract_version: 1,
      binary: { present, path: paths.binary },
      running: up,
      controller: `127.0.0.1:${AF_CONTROLLER_PORT}`,
      mixed_port: AF_MIXED_PORT,
      selected: current,
      subscriptions: subs.length,
      // Stated explicitly: this is af's own instance and does not touch the user's client.
      note: `af runs its OWN mihomo on ${AF_MIXED_PORT}/${AF_CONTROLLER_PORT}; any client you run on 7890 is untouched.`,
    },
    asJson,
    () =>
      `binary     ${present ? paths.binary : 'NOT INSTALLED'}\nrunning    ${up}\nselected   ${current ?? '(none)'}\n` +
      `mixed      http://127.0.0.1:${AF_MIXED_PORT}\nsubs       ${subs.length}\n`,
  );
}
