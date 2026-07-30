/**
 * SearXNG integration, verified against a local server that speaks the real protocol.
 *
 * by design: a mock rather than a container. A real instance only ever demonstrates the
 * happy path, while the branches that actually matter here are the three failure modes
 * that look identical from the outside and have unrelated fixes:
 *   - json absent from search.formats  -> 403 to every client
 *   - SearXNG's own botdetection       -> 403 to default user agents only
 *   - an upstream throttled the engine -> 200 with an empty array plus unresponsive_engines
 * Only a server we control can produce all three on demand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { searxngSearch, probeSearxng, SEARXNG_UA } from '../retrieve/channels.js';

type Mode = 'ok' | 'formats_disabled' | 'botdetection' | 'engines_down' | 'garbage';

let server: Server;
let base: string;
let mode: Mode = 'ok';

beforeAll(async () => {
  server = createServer((req, res) => {
    const ua = String(req.headers['user-agent'] ?? '');
    const url = new URL(req.url ?? '/', 'http://x');

    if (mode === 'formats_disabled') {
      // The real instance refuses the format for every client alike.
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (mode === 'botdetection') {
      // Refuses a generic client but serves a browser-like one.
      if (!ua.includes('Mozilla')) {
        res.writeHead(403).end('Forbidden');
        return;
      }
    }
    if (mode === 'garbage') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('not json at all');
      return;
    }

    const q = url.searchParams.get('q') ?? '';
    const engines = url.searchParams.get('engines');
    const body =
      mode === 'engines_down'
        ? { results: [], unresponsive_engines: [['google', 'timeout'], ['bing', 'CAPTCHA']] }
        : {
            results: [
              {
                url: 'https://tech.meituan.com/2020/08/20/kdd.html',
                title: `KDD result for ${q}`,
                content: 'Debiasing solution write-up.',
                engine: engines ?? 'google',
              },
              {
                url: 'https://github.com/aister2020/KDDCUP_2020_Debias',
                title: 'Reference implementation',
                content: 'Open source code.',
                engines: ['brave'],
              },
              { title: 'no url so it must be dropped', content: 'x', engine: 'google' },
            ],
            unresponsive_engines: [],
          };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe('searxngSearch', () => {
  it('parses results and carries each engine through for corroboration', async () => {
    mode = 'ok';
    const r = await searxngSearch({ baseUrl: base, query: 'kdd cup', limit: 10, timeoutMs: 5000 });
    expect(r.status).toBe('ok');
    expect(r.results).toHaveLength(2); // the entry with no url is dropped
    expect(r.results[0]!.url).toContain('tech.meituan.com');
    expect(r.results[0]!.engine).toBe('google');
    // `engines: [...]` is the array form of the same field.
    expect(r.results[1]!.engine).toBe('brave');
    expect(r.results[0]!.rank).toBe(1);
  });

  it('passes an engine filter through', async () => {
    mode = 'ok';
    const r = await searxngSearch({ baseUrl: base, query: 'q', engines: ['mojeek'], limit: 5, timeoutMs: 5000 });
    expect(r.results[0]!.engine).toBe('mojeek');
  });

  it('honours the limit', async () => {
    mode = 'ok';
    expect((await searxngSearch({ baseUrl: base, query: 'q', limit: 1, timeoutMs: 5000 })).results).toHaveLength(1);
  });

  it('reports DEGRADED with the engine names when upstreams were suspended', async () => {
    // The critical case: a throttled engine yields 200 with an empty array, which a
    // calling model reads as "nothing exists" unless the channel says otherwise.
    mode = 'engines_down';
    const r = await searxngSearch({ baseUrl: base, query: 'q', limit: 10, timeoutMs: 5000 });
    expect(r.results).toHaveLength(0);
    expect(r.status).toBe('degraded');
    expect(r.unresponsive).toContain('google');
    expect(r.unresponsive).toContain('bing');
  });

  it('reports a 403 as failed rather than as no matches', async () => {
    mode = 'formats_disabled';
    const r = await searxngSearch({ baseUrl: base, query: 'q', limit: 10, timeoutMs: 5000 });
    expect(r.status).toBe('failed');
    expect(r.error).toBe('http_403');
  });

  it('survives a malformed payload', async () => {
    mode = 'garbage';
    const r = await searxngSearch({ baseUrl: base, query: 'q', limit: 10, timeoutMs: 5000 });
    expect(r.status).toBe('failed');
  });

  it('reports a timeout distinctly', async () => {
    mode = 'ok';
    const r = await searxngSearch({ baseUrl: 'http://127.0.0.1:1', query: 'q', limit: 10, timeoutMs: 300 });
    expect(r.status).toBe('failed');
    expect(['timeout', 'network_error']).toContain(r.error);
  });

  it('sends a browser-like user agent to our own instance', async () => {
    // SearXNG refuses generic clients because its upstreams treat SearXNG as a bot.
    mode = 'botdetection';
    const r = await searxngSearch({ baseUrl: base, query: 'q', limit: 10, timeoutMs: 5000 });
    expect(r.status).toBe('ok');
    expect(SEARXNG_UA).toContain('Mozilla');
  });
});

describe('probeSearxng — separating the two 403s', () => {
  it('reports ok when the json format is enabled', async () => {
    mode = 'ok';
    const p = await probeSearxng(base, 4000);
    expect(p.ok).toBe(true);
    expect(p.failure).toBeNull();
  });

  it('names search.formats when BOTH user agents are refused', async () => {
    mode = 'formats_disabled';
    const p = await probeSearxng(base, 4000);
    expect(p.ok).toBe(false);
    expect(p.failure).toBe('formats_disabled');
    expect(p.remediation).toContain('search.formats');
  });

  it('reports an instance that only refuses GENERIC clients as usable, and says so', async () => {
    // The realistic botdetection case: curl gets a 403, af does not, because af sends a
    // browser-like user agent. Calling that a failure would send an operator to fix a
    // configuration that is working — but staying silent would leave them convinced the
    // instance is broken after testing it with curl.
    mode = 'botdetection';
    const p = await probeSearxng(base, 4000);
    expect(p.ok).toBe(true);
    expect(p.failure).toBeNull();
    expect(p.detail).toContain('curl will 403 where af does not');
  });

  it('distinguishes an unreachable instance from a refusing one', async () => {
    const p = await probeSearxng('http://127.0.0.1:1', 300);
    expect(p.failure).toBe('unreachable');
  });

  it('says so plainly when nothing is configured', async () => {
    const p = await probeSearxng(null);
    expect(p.failure).toBe('not_configured');
    expect(p.remediation).toContain('AF_SEARXNG_URL');
  });
});
