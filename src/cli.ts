#!/usr/bin/env node
/**
 * af — AI-first data acquisition orchestrator.
 *
 * Only commands with acceptance criteria behind them are exposed. A flag ships when its
 * semantics are pinned, not when someone asks for it — an undefined output mode in a tool
 * whose whole value is its output contract is worse than a missing feature. `--raw` was
 * withheld on that rule for a long time and now ships, because adaptor authoring defined
 * exactly what it must mean: the served body, after every transport guarantee, printed
 * verbatim so a CSS selector or an embedded search key can be found at all.
 */
import { runGetBatch, type GetFlags } from './cli/get.js';
import { runSearch, type SearchFlags } from './cli/search.js';
import { runAdaptorLs, runAdaptorTest, runAdaptorAdd, runAdaptorRm, runAdaptorGet } from './cli/adaptor.js';
import { runLogin, runSessionsLs, runSessionsRm } from './cli/login.js';
import { runDoctor } from './cli/doctor.js';
import { runCache, runCacheSetPath } from './cli/cache.js';
import {
  runProxySubAdd,
  runProxySubLs,
  runProxySubRm,
  runProxyTest,
  runProxyUse,
  runProxyStatus,
  runProxyStop,
} from './cli/proxy.js';
import { EXIT } from './contract/errors.js';

const USAGE = `af — AI-first data acquisition

Usage:
  af get <url> [<url>...] [options]
  af search <query> [options]
  af login <url> --i-am-a-human   (human-only; opens a visible browser)
  af sessions ls [--json] | rm <id>
  af adaptor ls [--json|--markdown]
  af adaptor add [<file.json>] [--json]   (or pipe the adaptor JSON on stdin)
  af adaptor get <@label> [--json]        (the re-addable definition; edit and pipe back to add)
  af adaptor rm <@label> [--json]
  af adaptor test <@label> [query] [--json]
  af cache path | set-path <dir> [--move] | gc
  af proxy sub add <url> [--label <name>] | sub ls | sub rm <id|label>
  af proxy test [<target-url>] [--limit <n>]   which nodes can reach THAT site
  af proxy use [<node>] [--target <url>]       pick an exit (fastest reachable by default)
  af proxy status | stop
  af doctor [--json]
  af --help | --version

af get options:
  --json                 structured output (default: markdown with frontmatter)
  --jsonl                one compact JSON object per line; implies --json.
                         Use this when fetching several URLs: batch mode emits one
                         object per URL, and pretty-printed objects back to back
                         need a streaming parser.
  --full                 no truncation (default: preview)
  --max-chars <n>        truncate at n chars, on block boundaries
  --images caption|path  caption = placeholder + alt (no network)
                         path    = download and emit file:// URIs   [default: caption]
  --proxy <url>          http/socks proxy; also honours AF_PROXY_URL
  --deadline <ms>        transport deadline (default 20000)
  --cache use|refresh|off  default use
  --links <n>            how many ranked outbound links to emit (default 40, 0 = count only)
  --max-age <s>          demand content fresher than the configured TTL
  --session <id>         attach a stored session; cache entries stay scoped to it
  --ignore-robots        explicit override; recorded in provenance
  --stage auto|http|browser|stealth   ceiling on the transport axis
  --allow-challenge      permit the stealth stage; a human authorisation, never inferred
  --raw                  print the served body verbatim, no extraction. For writing
                         adaptor selectors and finding a site's own search backend;
                         robots, proxy and rate limits still apply

af search options:
  --source @label        repeatable; omit for a general web search
  --hybrid               run every channel in parallel instead of short-circuiting
  --limit <n>            max merged results (default 10)
  --json                 structured output
  --engine <id>          auto (default) | brave | ddg | searxng | delegate
                         | browser:google | browser:bing
  Note: the default needs NO external service — a keyless engine answers (Brave for
        site:-scoped queries, DuckDuckGo otherwise). SearXNG is used only when
        configured. delegate returns the query for your own search tool. browser:*
        drives a real browser: slow, opens a visible window, and both Google and Bing
        prohibit automated access — opt in deliberately or not at all.

Exit codes: 0 ok · 2 usage · 3 config · 10 not-found · 11 blocked · 12 auth-required
  13 rate-limited · 14 extraction-empty · 15 dependency-down · 16 robots
  17 human-required · 18 tier-unavailable · 19 soft-degraded · 20 timeout · 21 network
`;

function fail(msg: string): number {
  process.stderr.write(`af: ${msg}\n\n${USAGE}`);
  return EXIT.USAGE_ERROR;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(USAGE);
    return cmd ? EXIT.OK : EXIT.USAGE_ERROR;
  }
  if (cmd === '--version') {
    process.stdout.write('0.0.1\n');
    return EXIT.OK;
  }

  if (cmd === 'login') {
    const positional = rest.filter((a) => !a.startsWith('--'));
    const url = positional[0];
    if (!url) return fail('login requires a <url>');
    const waitIdx = rest.indexOf('--wait');
    const wait = waitIdx >= 0 ? Number.parseInt(rest[waitIdx + 1] ?? '300', 10) : 300;
    return runLogin(url, { iAmAHuman: rest.includes('--i-am-a-human'), waitSeconds: Number.isFinite(wait) ? wait : 300 });
  }

  if (cmd === 'sessions') {
    const sub = rest[0];
    if (sub === 'ls') return runSessionsLs(rest.includes('--json'));
    if (sub === 'rm') {
      const id = rest[1];
      if (!id) return fail('sessions rm requires an <id>');
      return runSessionsRm(id);
    }
    return fail('sessions takes: ls | rm <id>');
  }

  if (cmd === 'search') {
    const valueFlags = new Set(['--source', '--limit', '--engine']);
    const positional = rest.filter((a, i) => !a.startsWith('--') && !valueFlags.has(rest[i - 1] ?? ''));
    const query = positional.join(' ').trim();
    if (!query) return fail('search requires a <query>');
    const flags: SearchFlags = { sources: [], hybrid: false, limit: 10, json: false };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      switch (a) {
        case '--json':
          flags.json = true;
          break;
        case '--hybrid':
          flags.hybrid = true;
          break;
        case '--source': {
          const v = rest[++i];
          if (!v) return fail('--source needs a @label');
          flags.sources.push(v);
          break;
        }
        case '--limit': {
          const v = rest[++i];
          const n = v ? Number.parseInt(v, 10) : NaN;
          if (!Number.isFinite(n) || n <= 0) return fail('--limit needs a positive integer');
          flags.limit = n;
          break;
        }
        case '--engine': {
          const v = rest[++i];
          if (!v) return fail('--engine needs an id');
          flags.engine = v;
          break;
        }
        default:
          if (a.startsWith('--')) return fail(`unknown flag ${a}`);
      }
    }
    return runSearch(query, flags);
  }

  if (cmd === 'adaptor') {
    const sub = rest[0];
    const asJson = rest.includes('--json');
    if (sub === 'ls') return runAdaptorLs(asJson, rest.includes('--markdown'));
    if (sub === 'test') {
      const args = rest.slice(1).filter((a) => !a.startsWith('--'));
      const label = args[0];
      if (!label) return fail('adaptor test requires a @label');
      return runAdaptorTest(label, args.slice(1).join(' ') || 'test', asJson);
    }
    if (sub === 'add') {
      // A bare `af adaptor add` reads stdin, which is how an agent hands over a definition
      // it just composed without needing a temp file.
      const file = rest[1] && !rest[1].startsWith('--') ? rest[1] : null;
      return runAdaptorAdd(file, asJson);
    }
    if (sub === 'get') {
      const label = rest[1];
      if (!label) return fail('adaptor get requires a <@label>');
      return runAdaptorGet(label, asJson);
    }
    if (sub === 'rm') {
      const label = rest[1];
      if (!label) return fail('adaptor rm requires a <@label>');
      return runAdaptorRm(label, asJson);
    }
    return fail('adaptor takes: ls | get | add | rm | test');
  }

  if (cmd === 'cache') {
    const sub = rest[0];
    if (sub === 'path' || sub === 'gc') return runCache(sub, rest.includes('--json'));
    if (sub === 'set-path') {
      const dir = rest[1];
      if (!dir) return fail('cache set-path requires a <dir>');
      return runCacheSetPath(dir, rest.includes('--move'), rest.includes('--json'));
    }
    return fail('cache takes: path | set-path <dir> [--move] | gc');
  }

  if (cmd === 'proxy') {
    const sub = rest[0];
    const asJson = rest.includes('--json');
    const positional = rest.slice(1).filter((a, i) => !a.startsWith('--') && rest[i] !== '--label' && rest[i] !== '--target' && rest[i] !== '--limit');
    const valueOf = (flag: string): string | null => {
      const i = rest.indexOf(flag);
      return i >= 0 ? (rest[i + 1] ?? null) : null;
    };

    if (sub === 'sub') {
      const op = rest[1];
      if (op === 'add') {
        const url = rest[2];
        if (!url || url.startsWith('--')) return fail('proxy sub add requires a <url>');
        return runProxySubAdd(url, valueOf('--label'), asJson);
      }
      if (op === 'ls') return runProxySubLs(asJson);
      if (op === 'rm') {
        const id = rest[2];
        if (!id) return fail('proxy sub rm requires an <id|label>');
        return runProxySubRm(id, asJson);
      }
      return fail('proxy sub takes: add <url> | ls | rm <id|label>');
    }
    if (sub === 'test') {
      const n = Number.parseInt(valueOf('--limit') ?? '15', 10);
      return runProxyTest(positional[0] ?? null, asJson, Number.isInteger(n) && n > 0 ? n : 15);
    }
    if (sub === 'use') return runProxyUse(positional[0] ?? null, valueOf('--target'), asJson);
    if (sub === 'status') return runProxyStatus(asJson);
    if (sub === 'stop') return runProxyStop(asJson);
    return fail('proxy takes: sub | test | use | status | stop');
  }

  if (cmd === 'doctor') {
    return runDoctor(rest.includes('--json'));
  }

  if (cmd === 'get') {
    const valueFlags = new Set(['--max-chars', '--images', '--proxy', '--deadline', '--cache', '--max-age', '--session', '--stage', '--links']);
    const urls = rest.filter((a, i) => !a.startsWith('--') && !valueFlags.has(rest[i - 1] ?? ''));
    if (urls.length === 0) return fail('get requires at least one <url>');

    const flags: GetFlags = { json: false, full: false, images: 'caption', cache: 'use', ignoreRobots: false, jsonl: false, linkLimit: 40, stage: 'auto', allowChallenge: false, raw: false };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      switch (a) {
        case '--json':
          flags.json = true;
          break;
        case '--raw':
          flags.raw = true;
          break;
        case '--full':
          flags.full = true;
          break;
        case '--max-chars': {
          const v = rest[++i];
          const n = v ? Number.parseInt(v, 10) : NaN;
          if (!Number.isFinite(n) || n <= 0) return fail('--max-chars needs a positive integer');
          flags.maxChars = n;
          break;
        }
        case '--images': {
          const v = rest[++i];
          if (v !== 'caption' && v !== 'path') return fail('--images must be caption or path');
          flags.images = v;
          break;
        }
        case '--proxy': {
          const v = rest[++i];
          if (!v) return fail('--proxy needs a url');
          flags.proxy = v;
          break;
        }
        case '--stage': {
          const v = rest[++i];
          if (v !== 'auto' && v !== 'http') return fail('--stage must be auto or http');
          flags.stage = v;
          break;
        }
        case '--ignore-robots':
          flags.ignoreRobots = true;
          break;
        case '--jsonl':
          flags.jsonl = true;
          flags.json = true;
          break;
        case '--links': {
          const n = Number.parseInt(rest[++i] ?? '', 10);
          if (!Number.isInteger(n) || n < 0) return fail('--links needs a non-negative integer');
          flags.linkLimit = n;
          break;
        }
        case '--cache': {
          const v = rest[++i];
          if (v !== 'use' && v !== 'refresh' && v !== 'off') return fail('--cache must be use, refresh or off');
          flags.cache = v;
          break;
        }
        case '--max-age': {
          const v = rest[++i];
          const n = v ? Number.parseInt(v, 10) : NaN;
          if (!Number.isFinite(n) || n < 0) return fail('--max-age needs a non-negative integer (seconds)');
          flags.maxAgeSeconds = n;
          break;
        }
        case '--session': {
          const v = rest[++i];
          if (!v) return fail('--session needs an id');
          flags.sessionId = v;
          break;
        }
        case '--deadline': {
          const v = rest[++i];
          const n = v ? Number.parseInt(v, 10) : NaN;
          if (!Number.isFinite(n) || n <= 0) return fail('--deadline needs a positive integer (ms)');
          flags.deadlineMs = n;
          break;
        }
        default:
          if (a.startsWith('--')) return fail(`unknown flag ${a}`);
      }
    }
    return runGetBatch(urls, flags);
  }

  return fail(`unknown command ${cmd}`);
}

/**
 * Exit handling.
 *
 * by design: `process.exitCode` plus an explicit flush, NOT `process.exit(code)`.
 * On Windows, exiting while stdout still holds buffered async writes aborts the
 * process with STATUS_STACK_BUFFER_OVERRUN (0xC0000409) — the caller then sees a
 * crash code instead of the exit code, which silently destroys the entire contract
 * this tool exists to provide. Verified: every command returned 3221226505 before
 * this was fixed.
 *
 * by design: this function deliberately does NOT import the transport to close its
 * sessions. Doing so would load the very module whose teardown causes the abort — the
 * transport lives in a child process (see transport/worker.ts) precisely so the parent
 * never touches it, and the child owns its own cleanup.
 */
/**
 * A consumer that closes the pipe early is normal, not an error.
 *
 * `af adaptor ls | head -1` makes head exit after one line, and the next write to a closed
 * pipe raises EPIPE on the stdout socket. Nothing was listening for it, so node printed an
 * unhandled-'error' stack trace over stderr and exited non-zero — observed from `runCache`.
 * Piping into `head`, `grep -m1` or a reader that stops early is something both humans and
 * agents do constantly, and a stack trace there looks like af crashed when it did exactly
 * what was asked. The write genuinely cannot complete, so there is nothing to recover: stop
 * writing and leave quietly.
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') process.exit(0);
    throw e;
  });
}

async function shutdown(code: number): Promise<never> {
  await new Promise<void>((resolve) => {
    if (process.stdout.write('')) resolve();
    else process.stdout.once('drain', () => resolve());
  });
  process.exitCode = code;
  // Last resort: if a stray handle still holds the loop open, leave anyway — but only
  // after stdout has drained, so the payload is never truncated.
  const timer = setTimeout(() => process.exit(code), 1500);
  timer.unref();
  return undefined as never;
}

main(process.argv.slice(2))
  .then((code) => shutdown(code))
  .catch(async (e) => {
    process.stderr.write(`af: unhandled: ${String(e)}
`);
    await shutdown(EXIT.NETWORK);
  });
