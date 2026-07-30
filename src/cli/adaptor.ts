/**
 * `af adaptor ls | test` — the adaptor author's development loop.
 *
 * by design: `test` actually exercises each channel rather than only validating the
 * shape. A schema-valid adaptor whose selectors match nothing is the common failure,
 * and it is invisible to validation alone.
 */
import { transportFetch } from '../transport/client.js';
import { AdaptorRegistry, channelName, expandQueryTemplate, type Adaptor } from '../retrieve/registry.js';
import { nativeSearch, searxngSearch } from '../retrieve/channels.js';
import { EXIT, afError } from '../contract/errors.js';
import { loadConfig } from '../config.js';

export async function runAdaptorLs(asJson: boolean, asMarkdown: boolean): Promise<number> {
  const registry = new AdaptorRegistry();
  const rows = registry.all().map((a) => ({
    id: a.id,
    label: a.label,
    hosts: a.hosts,
    source: a.source ?? 'builtin',
    channels: (a.search ?? [{ kind: 'site_fallback' as const }]).map((ch, i) => ({
      name: channelName(a.id, ch, i),
      kind: ch.kind,
    })),
  }));

  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: true, contract_version: 1, adaptors: rows }, null, 2) + '\n');
    return EXIT.OK;
  }
  if (asMarkdown) {
    // Consumed by SKILL.md so an agent knows which labels exist.
    process.stdout.write('| label | hosts | channels |\n|---|---|---|\n');
    for (const r of rows) {
      process.stdout.write(`| ${r.label} | ${r.hosts.join(', ')} | ${r.channels.map((c) => c.kind).join(' → ')} |\n`);
    }
    process.stdout.write(
      '\nAny host without an adaptor still works: an implicit adaptor is generated whose only channel is `site:`.\n',
    );
    return EXIT.OK;
  }
  for (const r of rows) {
    process.stdout.write(`${r.label.padEnd(16)} ${r.source.padEnd(9)} ${r.hosts.join(', ')}\n`);
    for (const c of r.channels) process.stdout.write(`  - ${c.kind.padEnd(14)} ${c.name}\n`);
  }
  return EXIT.OK;
}

export async function runAdaptorTest(label: string, query: string, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const registry = new AdaptorRegistry();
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
    } else if (ch.kind === 'site_fallback' || ch.kind === 'searxng') {
      if (!cfg.searxng.url) {
        checks.push({ channel: name, kind: ch.kind, ok: false, detail: 'searxng not configured', sample: null });
        continue;
      }
      const q = ch.kind === 'site_fallback' ? `${query} ${ch.operator ?? `site:${a.hosts[0] ?? ''}`}` : query;
      const r = await searxngSearch({
        baseUrl: cfg.searxng.url,
        query: q,
        ...(ch.kind === 'searxng' ? { engines: [ch.engine] } : {}),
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
