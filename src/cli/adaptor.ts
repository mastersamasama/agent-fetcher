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

/**
 * Extra guidance when a label lookup fails on an argument that does not look like a label.
 *
 * WHY: on PowerShell — the default shell on Windows, where this project is developed —
 * `@name` is SPLATTING syntax. `af adaptor test @hn "rust"` therefore arrives as
 * `['adaptor','test','rust']`: the label is silently consumed by the shell and the query
 * lands in its place, so af answered `No adaptor registered for rust.` The command looked
 * like it had been typed correctly and the diagnosis pointed at the wrong thing entirely.
 * af cannot see what the shell ate, but it can recognise that what it received is not
 * label-shaped and say so.
 */
function labelHint(label: string): string {
  if (label.startsWith('@')) return '';
  return ' If you are on PowerShell, quote the label — an unquoted @label is consumed by splatting before af sees it.';
}

/**
 * What `af adaptor ls` must say about sources it does NOT list.
 *
 * WHY: the listing was read as the catalogue of everything af can reach, and it is not.
 * bilibili appears because someone wrote it an adaptor; YouTube does not, because video is
 * recognised per-URL from yt-dlp's extractor table rather than from an adaptor. So the two
 * most obvious video sources looked like one was supported and the other was not, and an
 * agent choosing a source would have concluded af cannot read YouTube at all. A catalogue
 * that silently omits a whole capability is worse than no catalogue.
 */
const UNLISTED_CAPABILITIES = [
  'Not everything af can reach is listed above.',
  '',
  '- **Any host** works without an adaptor: an implicit one is generated whose only channel is `site:`.',
  '- **Video and audio pages** are read as transcript + comments with no adaptor at all — recognised',
  '  per URL from yt-dlp\'s extractor table (~1750 sites, including YouTube, bilibili, Vimeo, Twitch,',
  '  TED, niconico). Just `af get <url>`. An adaptor only adds SEARCH over a site; reading is separate.',
  '- Registering an adaptor is therefore about two things the table shows: a better search channel',
  '  than `site:`, and a `description` telling a reader when to prefer this source.',
].join('\n');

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
    process.stdout.write('\n' + UNLISTED_CAPABILITIES + '\n');
    return EXIT.OK;
  }
  for (const r of rows) {
    process.stdout.write(`${r.label.padEnd(16)} ${r.source.padEnd(9)} ${r.hosts.join(', ')}\n`);
    if (r.description) process.stdout.write(`  ${r.description}\n`);
    for (const c of r.channels) process.stdout.write(`  - ${c.kind.padEnd(14)} ${c.name}\n`);
  }
  for (const pr of problems) process.stdout.write(`PROBLEM  ${pr.file}: ${pr.reason}\n`);
  // Plain output gets the same caveat: the omission misleads identically in both forms.
  process.stdout.write('\n' + UNLISTED_CAPABILITIES.replace(/\*\*/g, '').replace(/`/g, '') + '\n');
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

  // by design: a REPLACE that would drop every authored channel is refused. Measured on a
  // first-time author following the documented "re-add it with a description" recipe: they
  // fed back a document whose channels were in a shape `add` does not read, and the write
  // succeeded — reporting `ok: true, replaced_existing: true, channels: 0` while deleting the
  // json_api channel they had just got working. Losing work must never be a silent success,
  // and a first add with no channels stays legal because that genuinely means "site: only".
  const { registry: before } = await buildRegistry();
  const prior = before.all().find((x) => x.id === a.id);
  const priorChannels = (prior?.search ?? []).length;
  const newChannels = (a.search ?? []).length;
  if (prior && priorChannels > 0 && newChannels === 0) {
    return emitConfigError(
      `Refusing to replace ${a.label}: the stored adaptor has ${priorChannels} channel(s) and the new one has none.`,
      { id: a.id, stored_channels: priorChannels, submitted_channels: 0 },
      {
        human: `Run \`af adaptor get ${a.label}\` to get the stored definition, edit that, and add it back.`,
        agent:
          'Nothing was written. The submitted document has no `search` array. `af adaptor get <label>` emits the stored definition in the exact shape `af adaptor add` accepts; `af adaptor ls --json` does NOT (it wraps channels in {name,kind,definition} for display).',
      },
    );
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

/**
 * Emit one adaptor in the exact shape `af adaptor add` accepts.
 *
 * WHY THIS EXISTS: `af adaptor ls --json` is a DISPLAY view — it wraps each channel as
 * `{name, kind, definition}` and omits `schemaVersion`, because it also has to show the
 * generated channel names and which file a problem came from. Feeding it back to `add`
 * therefore produces an adaptor with zero channels. That is not hypothetical: the documented
 * "re-add it with a description" edit is exactly the flow that hits it. One command that
 * round-trips is the fix; making `ls` round-trip would mean giving up the display fields.
 */
export async function runAdaptorGet(label: string, asJson: boolean): Promise<number> {
  const { registry } = await buildRegistry();
  const a = registry.byLabel(label) ?? registry.all().find((x) => x.id === label.replace(/^@/, ''));
  if (!a) {
    return emitConfigError(`No adaptor registered for ${label}.`, { known: registry.all().map((x) => x.label) }, {
      human: `Run: af adaptor ls.${labelHint(label)}`,
      agent: 'Nothing was emitted; evidence.known lists the registered labels.',
    });
  }
  // Rebuilt field by field rather than dumped, so internal bookkeeping (`source`) cannot
  // leak into a document meant to be handed back to `add`.
  const doc: Record<string, unknown> = {
    schemaVersion: 1,
    id: a.id,
    label: a.label,
    ...(a.description ? { description: a.description } : {}),
    hosts: a.hosts,
    ...(a.reads ? { reads: a.reads } : {}),
    ...(a.search ? { search: a.search } : {}),
    ...(a.transform ? { transform: a.transform } : {}),
    ...(a.acquire ? { acquire: a.acquire } : {}),
  };
  const text = JSON.stringify(doc, null, 2);
  if (asJson) {
    process.stdout.write(text + '\n');
    return EXIT.OK;
  }
  process.stdout.write(text + '\n');
  process.stderr.write(
    `\n# ${a.label} (${a.source ?? 'builtin'}). Edit the JSON above and pipe it back:\n#   af adaptor get ${a.label} > a.json && af adaptor add a.json\n`,
  );
  return EXIT.OK;
}

export async function runAdaptorRm(label: string, asJson: boolean): Promise<number> {
  const { registry } = await buildRegistry();
  const a = registry.byLabel(label);
  if (!a) {
    return emitConfigError(`No adaptor registered for ${label}.`, { known: registry.all().map((x) => x.label) }, {
      human: `Run: af adaptor ls.${labelHint(label)}`,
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

export interface ChannelCheck {
  channel: string;
  kind: string;
  ok: boolean;
  detail: string;
  sample: string | null;
}

/**
 * Turn per-channel results into the verdict.
 *
 * Extracted and exported because this judgement has been wrong twice, in opposite
 * directions, and both times it was invisible until someone authored an adaptor against a
 * hostile site. Pure function, so the two failure modes below are now regression tests.
 *
 * by design: an ENVIRONMENTAL failure does not fail the adaptor. A keyless engine
 * rate-limiting this machine, or a SearXNG channel with no instance configured, says
 * nothing about whether the author wrote the channel correctly — and failing on it would
 * teach people to ignore this command's exit code.
 */
export function classifyChecks(
  checks: ChannelCheck[],
  schemaErrors: string[],
): { broken: ChannelCheck[]; blocked: ChannelCheck[]; verified: boolean; ok: boolean } {
  const environmental = (detail: string): boolean =>
    /throttled_or_empty|searxng not configured|risk_control_voucher|requires_session|robots_disallowed|http_429|http_403|http_5\d\d/i.test(
      detail,
    );
  const broken = checks.filter((c) => !c.ok && !environmental(c.detail));
  const blocked = checks.filter((c) => !c.ok && environmental(c.detail));
  // WHY NOT `checks.some(ok)`, which is what this was: every adaptor is advised to carry a
  // trailing `site_fallback`, and that channel answers for almost any host. So "at least one
  // channel worked" reported SUCCESS for an adaptor whose real channel was broken.
  //
  // WHY `verified` IS SEPARATE: "nothing is broken" and "something was proven to work" are
  // different claims, and an adaptor whose only channel was rate-limited satisfies the first
  // without the second. Collapsing them made this command print "Not an adaptor fault" and
  // exit 3 in the same breath, sending the author to hunt a bug in an adaptor it called fine.
  const verified = checks.some((c) => c.ok);
  return { broken, blocked, verified, ok: schemaErrors.length === 0 && broken.length === 0 && verified };
}

export async function runAdaptorTest(label: string, query: string, asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const { registry } = await buildRegistry();
  const a: Adaptor | null = registry.byLabel(label);
  if (!a) {
    process.stdout.write(
      JSON.stringify(
        afError('CONFIG_ERROR', `No adaptor registered for ${label}.`, { known: registry.all().map((x) => x.label) }, {
          human: `Run: af adaptor ls.${labelHint(label)}`,
          agent: `The label is not registered; evidence.known lists the available ones.${labelHint(label)}`,
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.CONFIG_ERROR;
  }

  const schemaErrors = AdaptorRegistry.validate(a);
  const channels = a.search ?? [{ kind: 'site_fallback' as const }];
  const checks: ChannelCheck[] = [];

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

  const { broken, blocked, verified, ok } = classifyChecks(checks, schemaErrors);
  if (asJson) {
    process.stdout.write(
      JSON.stringify(
        {
          ok,
          contract_version: 1,
          adaptor: a.label,
          schema_errors: schemaErrors,
          checks,
          // Named separately so a caller never has to re-derive the distinction that
          // decides whether to edit the adaptor or wait.
          // Whether ANY channel was actually exercised. `ok: false` with an empty
          // `broken_channels` means "unverified", not "broken", and the two need
          // opposite next actions: retry later versus edit the file.
          verified,
          broken_channels: broken.map((c) => c.channel),
          blocked_by_environment: blocked.map((c) => ({ channel: c.channel, detail: c.detail })),
        },
        null,
        2,
      ) + '\n',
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
  if (!asJson) {
    if (broken.length > 0) {
      process.stdout.write(`\nFAILED: ${broken.length} channel(s) the adaptor itself got wrong — fix these.\n`);
    }
    if (blocked.length > 0) {
      process.stdout.write(
        `NOTE: ${blocked.length} channel(s) blocked by the environment (rate limit, missing session, no SearXNG). Not an adaptor fault.\n`,
      );
    }
    if (!verified && broken.length === 0 && schemaErrors.length === 0) {
      process.stdout.write(
        `\nUNVERIFIED (exit ${EXIT.SOFT_DEGRADED}): nothing is wrong with the adaptor, but no channel was exercised, so it has not been shown to work. Retry when the environment clears.\n`,
      );
    }
    if (ok) process.stdout.write('\nPASS: every channel the adaptor controls is working.\n');
  }

  // by design: a failing adaptor is a usage/config problem for its author, so it
  // exits non-zero — this command is meant to be usable as a pre-commit check.
  // SOFT_DEGRADED separates "wait" from "edit": CONFIG_ERROR means the author must change
  // the file, and telling them that when the site was merely throttling wastes the edit.
  if (schemaErrors.length > 0 || broken.length > 0) return EXIT.CONFIG_ERROR;
  return verified ? EXIT.OK : EXIT.SOFT_DEGRADED;
}
