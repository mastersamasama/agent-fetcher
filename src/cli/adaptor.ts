/**
 * `af adaptor ls | add | rm | test` — the adaptor author's development loop.
 *
 * by design: `test` actually exercises each channel rather than only validating the
 * shape. A schema-valid adaptor whose selectors match nothing is the common failure,
 * and it is invisible to validation alone.
 *
 * by design: `add` takes JSON on stdin or from a file, so the author can be an agent in a
 * conversation. Before this existed, registering a source meant editing a compiled
 * TypeScript array — a capability the schema advertised (`source: 'user'`) and no code
 * provided.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionVault } from '../store/sessions.js';
import { transportFetch } from '../transport/client.js';
import { AdaptorRegistry, channelName, expandQueryTemplate, type Adaptor } from '../retrieve/registry.js';
import { nativeSearch, searxngSearch } from '../retrieve/channels.js';
import { jsonApiSearch } from '../retrieve/jsonapi.js';
import { buildRegistry, saveUserAdaptor, removeUserAdaptor, validAdaptorId, adaptorDir } from '../retrieve/store.js';
import { generalSearch } from './search.js';
import { EXIT, afError } from '../contract/errors.js';
import { loadConfig } from '../config.js';

export async function runAdaptorLs(asJson: boolean, asMarkdown: boolean): Promise<number> {
  const { registry, problems } = await buildRegistry();
  const rows = registry.all().map((a) => ({
    id: a.id,
    label: a.label,
    // The line an agent reads to decide whether this source is worth searching. Emitted
    // even when absent, as an explicit null: a missing key reads as "the field does not
    // exist", where the author needs to see that THEIRS has no description.
    description: a.description ?? null,
    reads: a.reads ?? null,
    hosts: a.hosts,
    source: a.source ?? 'builtin',
    channels: (a.search ?? [{ kind: 'site_fallback' as const }]).map((ch, i) => ({
      name: channelName(a.id, ch, i),
      kind: ch.kind,
      // by design: the full channel DEFINITION, not just its kind. An author (often an
      // agent) writing a new adaptor needs a working example of the exact field names, and
      // this was the one place that could have shown them and did not.
      definition: ch,
    })),
    transform: a.transform ?? null,
    acquire: a.acquire ?? null,
  }));

  if (asJson) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          contract_version: 1,
          adaptor_dir: adaptorDir(),
          adaptors: rows,
          // Surfaced, never swallowed: a file that failed to load presents as "this site
          // has no adaptor", which the implicit site: fallback then makes look normal.
          problems,
        },
        null,
        2,
      ) + '\n',
    );
    return EXIT.OK;
  }
  if (asMarkdown) {
    // Consumed by SKILL.md so an agent knows which labels exist.
    process.stdout.write('| label | what it is for | hosts | channels |\n|---|---|---|---|\n');
    for (const r of rows) {
      process.stdout.write(
        `| ${r.label} | ${r.description ?? '_(no description)_'} | ${r.hosts.join(', ')} | ` +
          `${r.channels.map((c) => c.kind).join(' \u2192 ')} |\n`,
      );
    }
    process.stdout.write(
      '\nAny host without an adaptor still works: an implicit adaptor is generated whose only channel is `site:`.\n',
    );
    return EXIT.OK;
  }
  for (const r of rows) {
    process.stdout.write(`${r.label.padEnd(16)} ${r.source.padEnd(9)} ${r.hosts.join(', ')}\n`);
    if (r.description) process.stdout.write(`  ${r.description}\n`);
    for (const c of r.channels) process.stdout.write(`  - ${c.kind.padEnd(14)} ${c.name}\n`);
  }
  for (const pr of problems) process.stdout.write(`PROBLEM  ${pr.file}: ${pr.reason}\n`);
  return EXIT.OK;
}

/**
 * `af adaptor add [<file>]` — persist an adaptor, or reject it with the reason.
 *
 * by design: validated BEFORE it is written. A stored adaptor that fails validation would
 * be loaded, rejected and reported as a "problem" on every later command — an error the
 * author meets long after the action that caused it, when the fix is one line away now.
 */
export async function runAdaptorAdd(file: string | null, asJson: boolean): Promise<number> {
  let raw: string;
  try {
    raw = file ? await readFile(file, 'utf8') : await readStdin();
  } catch (e) {
    return emitConfigError('Could not read the adaptor definition.', { file, detail: String(e).slice(0, 160) }, {
      human: file ? `Check that ${file} exists.` : 'Pipe the adaptor JSON on stdin.',
      agent: 'Nothing was written. Provide the adaptor as JSON on stdin or as a file path.',
    });
  }

  let a: Adaptor;
  try {
    a = JSON.parse(raw) as Adaptor;
  } catch (e) {
    return emitConfigError('The adaptor definition is not valid JSON.', { detail: String(e).slice(0, 160) }, {
      human: 'Fix the JSON syntax.',
      agent: 'Nothing was written. The payload did not parse as JSON.',
    });
  }

  if (!a || typeof a !== 'object' || !validAdaptorId(String(a.id ?? ''))) {
    return emitConfigError('id must be lowercase letters, digits, dash or underscore.', { id: a?.id ?? null }, {
      human: 'Use an id like `ossinsight` or `my-wiki`.',
      // The id becomes a filename, so it is rejected rather than sanitised: a sanitised id
      // is no longer the id the author asked for, and `af adaptor rm` would then miss it.
      agent: 'Nothing was written. The id is used as a filename and must match ^[a-z0-9][a-z0-9_-]{0,63}$.',
    });
  }

  const errs = AdaptorRegistry.validate(a);
  if (errs.length > 0) {
    return emitConfigError('The adaptor did not validate.', { schema_errors: errs }, {
      human: 'Fix the listed fields and try again.',
      agent: 'Nothing was written. evidence.schema_errors lists every problem; fix them all and resubmit.',
    });
  }

  const { path, overwrote } = await saveUserAdaptor(a);
  const body = {
    ok: true,
    contract_version: 1,
    label: a.label,
    id: a.id,
    path,
    replaced_existing: overwrote,
    hosts: a.hosts,
    channels: (a.search ?? []).length,
    next: `af adaptor test ${a.label} "<a query you expect to match>"`,
  };
  process.stdout.write(
    asJson ? JSON.stringify(body, null, 2) + '\n' : `added ${a.label} -> ${path}\nnext: ${body.next}\n`,
  );
  return EXIT.OK;
}

export async function runAdaptorRm(label: string, asJson: boolean): Promise<number> {
  const { registry } = await buildRegistry();
  const a = registry.byLabel(label);
  if (!a) {
    return emitConfigError(`No adaptor registered for ${label}.`, { known: registry.all().map((x) => x.label) }, {
      human: 'Run: af adaptor ls',
      agent: 'Nothing was removed; evidence.known lists the registered labels.',
    });
  }
  if ((a.source ?? 'builtin') === 'builtin') {
    // by design: a built-in is SHADOWED, never deleted. Deleting would mean modifying the
    // installed package, which the next update silently undoes — leaving the operator
    // certain they had removed it.
    return emitConfigError(`${label} is built in and cannot be removed.`, { source: 'builtin' }, {
      human: `Override it instead: af adaptor add with id "${a.id}".`,
      agent: 'Built-in adaptors are shadowed, not deleted. Add a user adaptor with the same id to replace it.',
    });
  }
  const gone = await removeUserAdaptor(a.id);
  process.stdout.write(
    asJson
      ? JSON.stringify({ ok: gone, contract_version: 1, removed: gone ? a.label : null }, null, 2) + '\n'
      : `${gone ? 'removed' : 'not found'} ${label}\n`,
  );
  return gone ? EXIT.OK : EXIT.NOT_FOUND;
}

function emitConfigError(
  message: string,
  evidence: Record<string, unknown>,
  next: { human: string; agent: string },
): number {
  process.stdout.write(JSON.stringify(afError('CONFIG_ERROR', message, evidence, next), null, 2) + '\n');
  return EXIT.CONFIG_ERROR;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw new Error('stdin was empty');
  return text;
}

export async function runAdaptorTest(label: string, query: string, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const { registry } = await buildRegistry();
  const a: Adaptor | null = registry.byLabel(label);
  if (!a) {
    process.stdout.write(
      JSON.stringify(
        afError('CONFIG_ERROR', `No adaptor registered for ${label}.`, { known: registry.all().map((x) => x.label) }, {
          human: 'Run: af adaptor ls',
          agent: 'The label is not registered; evidence.known lists the available ones.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.CONFIG_ERROR;
  }

  const schemaErrors = AdaptorRegistry.validate(a);
  const channels = a.search ?? [{ kind: 'site_fallback' as const }];
  const checks: Array<{ channel: string; kind: string; ok: boolean; detail: string; sample: string | null }> = [];

  for (const [i, ch] of channels.entries()) {
    const name = channelName(a.id, ch, i);
    if (ch.kind === 'native') {
      const r = await nativeSearch(ch, query, 5, async (url) => {
        try {
          const res = await transportFetch({ url, timeout: 15000, includeRawHtml: true });
          return { status: res.statusCode ?? (res.success ? 200 : 0), html: res.rawHtml ?? '' };
        } catch {
          return null;
        }
      });
      // Pass condition: at least one row with both a URL and a title.
      const good = r.results.filter((x) => x.url && x.title);
      checks.push({
        channel: name,
        kind: ch.kind,
        ok: good.length > 0,
        detail:
          good.length > 0
            ? `${good.length} usable row(s); probe url ${expandQueryTemplate(ch.url, query)}`
            : (r.error ?? 'no rows carried both url and title'),
        sample: good[0] ? `${good[0]!.title} -> ${good[0]!.url}` : null,
      });
    } else if (ch.kind === 'json_api') {
      // Previously absent, so an adaptor whose only channel was json_api produced zero
      // checks and `af adaptor test` reported it as failing.
      // The same cookies `af search` would use, so a channel that only works signed in
      // does not pass its own test and then fail in use, or the reverse.
      const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
      let cookies: Record<string, string> | undefined;
      for (const h of a.hosts) {
        const stored = await vault.forHost(h);
        if (stored) {
          const jar = SessionVault.cookiesForHost(stored, h);
          if (Object.keys(jar).length > 0) {
            cookies = jar;
            break;
          }
        }
      }
      const r = await jsonApiSearch(ch, query, 5, 15000, cookies);
      const good = r.results.filter((x) => x.url && x.title);
      checks.push({
        channel: name,
        kind: ch.kind,
        ok: good.length > 0,
        detail:
          good.length > 0
            ? `${good.length} usable row(s) from ${r.requestedUrl}`
            : (r.error ?? `no rows at itemsPath ${ch.itemsPath}`),
        sample: good[0] ? `${good[0]!.title} -> ${good[0]!.url}` : null,
      });
    } else if (ch.kind === 'site_fallback') {
      // by design: uses the SAME resolution `af search` uses, which needs no external
      // service. This branch demanded SearXNG and reported `searxng not configured`, so
      // every site_fallback adaptor failed its own test on a default install — while the
      // channel being tested worked perfectly through a keyless engine.
      const q = `${query} ${ch.operator ?? `site:${a.hosts[0] ?? ''}`}`.trim();
      const r = await generalSearch(q, 5, cfg.search.backend, cfg.searxng.url || null, cfg.cacheDir);
      checks.push({
        channel: name,
        kind: ch.kind,
        ok: r.results.length > 0,
        detail: r.error ?? `${r.results.length} result(s) via ${r.engine}`,
        sample: r.results[0] ? `${r.results[0]!.title} -> ${r.results[0]!.url}` : null,
      });
    } else if (ch.kind === 'searxng') {
      if (!cfg.searxng.url) {
        checks.push({ channel: name, kind: ch.kind, ok: false, detail: 'searxng not configured', sample: null });
        continue;
      }
      const r = await searxngSearch({
        baseUrl: cfg.searxng.url,
        query,
        engines: [ch.engine],
        limit: 5,
        timeoutMs: 15000,
      });
      checks.push({
        channel: name,
        kind: ch.kind,
        ok: r.results.length > 0,
        detail: r.error ?? `${r.results.length} result(s); unresponsive=${r.unresponsive.join(',') || 'none'}`,
        sample: r.results[0] ? `${r.results[0]!.title} -> ${r.results[0]!.url}` : null,
      });
    }
  }

  const ok = schemaErrors.length === 0 && checks.some((c) => c.ok);
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ ok, contract_version: 1, adaptor: a.label, schema_errors: schemaErrors, checks }, null, 2) + '\n',
    );
  } else {
    if (schemaErrors.length) {
      process.stdout.write('schema errors:\n');
      for (const e of schemaErrors) process.stdout.write(`  - ${e}\n`);
    }
    for (const c of checks) {
      process.stdout.write(`[${c.ok ? 'ok  ' : 'FAIL'}] ${c.channel} (${c.kind}): ${c.detail}\n`);
      if (c.sample) process.stdout.write(`         e.g. ${c.sample}\n`);
    }
  }
  // by design: a failing adaptor is a usage/config problem for its author, so it
  // exits non-zero — this command is meant to be usable as a pre-commit check.
  return ok ? EXIT.OK : EXIT.CONFIG_ERROR;
}
