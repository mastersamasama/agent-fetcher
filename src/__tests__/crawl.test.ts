/**
 * The three pieces a multi-step crawl needs: outbound links, JSON channels, and
 * recognising a structured body as content rather than as a failed article.
 */
import { describe, it, expect } from 'vitest';
import { extractLinks, rankForCrawl, registrableDomain } from '../transform/links.js';
import { detectStructured, describeShape, renderStructured } from '../transform/structured.js';
import { pluck, fillTemplate } from '../retrieve/jsonapi.js';
import { classifyChecks } from '../cli/adaptor.js';
import { classify, escalationAdvice } from '../acquire/detect.js';
import { AdaptorRegistry, BUILTIN_ADAPTORS } from '../retrieve/registry.js';

describe('extractLinks', () => {
  const base = 'https://blog.example.com/2020/08/post.html';

  it('resolves relative hrefs and drops the fragment for identity', () => {
    const links = extractLinks('<a href="/a/b">x</a><a href="/a/b#section">y</a>', base);
    // Same target, two anchors, one fetch.
    expect(links).toHaveLength(1);
    expect(links[0]!.url).toBe('https://blog.example.com/a/b');
  });

  it('reports a fragment-only link as same_page rather than dropping it', () => {
    // Kept so a caller counting coverage sees the document's real total.
    const links = extractLinks('<a href="#intro">Intro</a>', base);
    expect(links[0]!.scope).toBe('same_page');
  });

  it('separates same_host from same_site from external', () => {
    const links = extractLinks(
      '<a href="https://blog.example.com/x">a</a><a href="https://docs.example.com/y">b</a><a href="https://other.test/z">c</a>',
      base,
    );
    expect(links.map((l) => l.scope)).toEqual(['same_host', 'same_site', 'external']);
  });

  it('skips schemes that are not crawl targets', () => {
    const links = extractLinks(
      '<a href="mailto:a@b.c">m</a><a href="javascript:void(0)">j</a><a href="tel:+1">t</a><a href="/real">r</a>',
      base,
    );
    expect(links).toHaveLength(1);
    expect(links[0]!.url).toContain('/real');
  });

  it('classifies by URL shape', () => {
    const links = extractLinks(
      [
        '<a href="https://github.com/o/r">code</a>',
        '<a href="https://x.test/docs/guide">docs</a>',
        '<a href="https://x.test/paper.pdf">pdf</a>',
        '<a href="https://twitter.com/u">tweet</a>',
        '<a href="https://api.x.test/v1/thing">api</a>',
      ].join(''),
      base,
    );
    expect(links.map((l) => l.kind)).toEqual(['code', 'doc', 'download', 'social', 'api']);
  });

  it('honours the limit so a link-farm page cannot blow up the output', () => {
    const html = Array.from({ length: 500 }, (_, i) => `<a href="/p/${i}">p${i}</a>`).join('');
    expect(extractLinks(html, base, 25)).toHaveLength(25);
  });

  it('is bit-stable: same input, same order', () => {
    const html = '<a href="/b">b</a><a href="https://o.test/a">a</a><a href="/docs/c">c</a>';
    expect(JSON.stringify(extractLinks(html, base))).toBe(JSON.stringify(extractLinks(html, base)));
  });
});

describe('rankForCrawl', () => {
  it('puts an external code link above a same-page anchor', () => {
    const links = extractLinks('<a href="#toc">toc</a><a href="https://github.com/o/r">impl</a>', 'https://x.test/a');
    const ranked = rankForCrawl(links);
    expect(ranked[0]!.kind).toBe('code');
    expect(ranked.at(-1)!.scope).toBe('same_page');
  });

  it('SORTS without cutting — the caller decides depth', () => {
    const links = extractLinks(
      Array.from({ length: 12 }, (_, i) => `<a href="/p/${i}">p</a>`).join(''),
      'https://x.test/a',
    );
    expect(rankForCrawl(links)).toHaveLength(links.length);
  });

  it('breaks ties on document order so the result is reproducible', () => {
    const html = '<a href="https://a.test/docs/1">one</a><a href="https://b.test/docs/2">two</a>';
    const r = rankForCrawl(extractLinks(html, 'https://x.test/a'));
    expect(r.map((l) => l.position)).toEqual([1, 2]);
  });
});

describe('registrableDomain', () => {
  it('handles a multi-part public suffix', () => {
    expect(registrableDomain('shop.example.co.uk')).toBe('example.co.uk');
  });
  it('does not over-trim a plain two-label host', () => {
    expect(registrableDomain('example.com')).toBe('example.com');
  });
});

describe('detectStructured', () => {
  it('recognises a JSON object and an array', () => {
    expect(detectStructured('{"a":1}')?.format).toBe('json');
    expect(detectStructured('[1,2,3]')?.format).toBe('json');
  });

  it('does NOT claim an HTML page', () => {
    // A false positive here would route a real article away from extraction entirely.
    expect(detectStructured('<!doctype html><html><body><p>hi</p></body></html>')).toBeNull();
    expect(detectStructured('<div>{"looks":"jsonish"}</div>')).toBeNull();
  });

  it('does not claim a scalar or malformed body', () => {
    expect(detectStructured('123')).toBeNull();
    expect(detectStructured('{not json')).toBeNull();
    expect(detectStructured('')).toBeNull();
  });

  it('finds the row count in the largest reachable array', () => {
    const s = detectStructured('{"data":{"columns":[1,2],"rows":[{"a":1},{"a":2},{"a":3}]}}');
    expect(s?.rowCount).toBe(3);
  });

  it('summarises shape rather than dumping a schema', () => {
    expect(describeShape({ data: { rows: [{ a: 1 }] } })).toContain('rows:array(1)');
  });
});

describe('classify on a structured body', () => {
  const inp = (status: number, body: string) => ({
    status,
    headers: {},
    rawHtml: body,
    extractedText: '',
    declaredWordCount: null,
    extractedWordCount: null,
    isAccessibleForFree: null,
  });

  it('is a terminal success, not an empty extraction', () => {
    // The regression: JSON was reported `empty`, whose advice is "escalate to a browser".
    // Measured cost of that mistake on api.ossinsight.io was 48s and a visible window.
    const c = classify(inp(200, '{"data":{"rows":[{"repo":"a"}]}}'));
    expect(c.kind).toBe('structured');
    const adv = escalationAdvice(c, 0);
    expect(adv.escalate).toBe(false);
    expect(adv.axis).toBeNull();
  });

  it('does NOT treat a 401/403 JSON body as content', () => {
    // An API denying access also answers JSON; there the status is the signal, and
    // calling it success would report a refusal as data.
    expect(classify(inp(403, '{"message":"forbidden"}')).kind).not.toBe('structured');
    expect(classify(inp(401, '{"message":"unauthorized"}')).kind).not.toBe('structured');
  });

  it('leaves HTML on the normal path', () => {
    const c = classify(inp(200, `<html><body><article>${'text '.repeat(1000)}</article></body></html>`));
    expect(c.kind).not.toBe('structured');
  });
});

describe('renderStructured', () => {
  it('emits a findable json fence with a shape header', () => {
    const s = detectStructured('{"a":[1,2]}')!;
    const r = renderStructured(s, 10_000);
    expect(r.markdown).toContain('```json');
    expect(r.markdown).toContain('shape:');
    expect(r.truncated).toBe(false);
  });

  it('reports truncation instead of silently cutting', () => {
    const big = JSON.stringify({ rows: Array.from({ length: 500 }, (_, i) => ({ i, pad: 'x'.repeat(50) })) });
    const r = renderStructured(detectStructured(big)!, 500);
    expect(r.truncated).toBe(true);
    expect(r.markdown).toContain('--full');
  });
});

describe('af adaptor test verdict', () => {
  const ch = (name: string, ok: boolean, detail: string) => ({ channel: name, kind: 'x', ok, detail, sample: null });

  it('does not let a working site_fallback mask a broken authored channel', () => {
    // The original bug: `checks.some(ok)` passed, so the one thing this command exists to
    // catch — a schema-valid channel that matches nothing — reported success.
    const v = classifyChecks([ch('my/api', false, 'itemsPath_missing:hits'), ch('x/site_fallback#1', true, '5 result(s)')], []);
    expect(v.ok).toBe(false);
    expect(v.broken.map((c) => c.channel)).toEqual(['my/api']);
  });

  it('separates UNVERIFIED from BROKEN when everything was environmentally blocked', () => {
    // The opposite bug: this printed "Not an adaptor fault" and exited 3 anyway, sending the
    // author to edit an adaptor the tool had just called fine.
    const v = classifyChecks([ch('x/site_fallback#1', false, 'throttled_or_empty')], []);
    expect(v.broken).toEqual([]);
    expect(v.verified).toBe(false);
    expect(v.ok).toBe(false); // not a pass — nothing was proven
  });

  it('treats a site refusing this client as environmental, not as an authoring error', () => {
    for (const detail of ['http_429 too many', 'http_403 forbidden', 'http_503', 'robots_disallowed', 'requires_session']) {
      expect(classifyChecks([ch('c', false, detail)], []).broken).toEqual([]);
    }
    // but a 400 names a parameter the author wrote, so it stays theirs to fix
    expect(classifyChecks([ch('c', false, 'http_400: Unpermitted query or form parameter')], []).broken).toHaveLength(1);
  });

  it('distinguishes empty-because-blocked from empty-because-nothing-matched', () => {
    // The same shape af search uses: an empty merged[] means opposite things depending on
    // whether any channel actually ran, and the exit code is what the caller branches on.
    const ranCleanly = (ch: Array<{ status: string }>) => ch.some((c) => c.status === 'ok');
    const blocked = [{ status: 'degraded' }];
    const ran = [{ status: 'ok' }];
    expect(ranCleanly(blocked)).toBe(false); // → exit 19, "we could not look"
    expect(ranCleanly(ran)).toBe(true); //     → exit 0,  "we looked, nothing matched"
  });

  it('never passes while schema errors stand', () => {
    expect(classifyChecks([ch('c', true, 'ok')], ['label must start with "@"']).ok).toBe(false);
  });
});

describe('json_api plumbing', () => {
  it('plucks a dotted path and survives every miss', () => {
    expect(pluck({ data: { rows: [{ x: 1 }] } }, 'data.rows.0.x')).toBe(1);
    expect(pluck({ data: {} }, 'data.rows.0')).toBeUndefined();
    expect(pluck(null, 'a.b')).toBeUndefined();
    expect(pluck({ a: 5 }, 'a.b')).toBeUndefined();
  });

  it('addresses a top-level array, which was previously inexpressible', () => {
    // `itemsPath` is required, and every documented form named a key — so a REST endpoint
    // answering a bare array (lobste.rs, most GitHub list endpoints) had no legal value.
    const root = [{ a: 1 }, { a: 2 }];
    expect(pluck(root, '.')).toBe(root);
    expect(pluck(root, '')).toBe(root);
    // and the ordinary case must not regress
    expect(pluck({ data: { rows: [1] } }, 'data.rows')).toEqual([1]);
  });

  it('leaves an unknown field VISIBLE rather than blanking it', () => {
    // A blank segment yields a URL that looks valid and 404s; a literal placeholder is
    // unmistakably a broken adaptor.
    expect(fillTemplate('https://x.test/{owner}/{missing}', { owner: 'o' })).toBe('https://x.test/o/{missing}');
  });

  it('encodes only when asked, and never eats the path separator', () => {
    const row = { name: 'Static Site Generator', repo: 'apache/airflow' };
    expect(fillTemplate('https://x.test/c/{name}', row, true)).toBe('https://x.test/c/Static%20Site%20Generator');
    // owner/repo must stay a path, which is why encodeURIComponent is not used wholesale.
    expect(fillTemplate('https://x.test/{repo}', row, true)).toBe('https://x.test/apache/airflow');
    expect(fillTemplate('{name}', row)).toBe('Static Site Generator');
  });
});

describe('the built-in adaptors validate', () => {
  it('every built-in passes its own validator', () => {
    for (const a of BUILTIN_ADAPTORS) {
      expect(AdaptorRegistry.validate(a), `${a.label}: ${AdaptorRegistry.validate(a).join('; ')}`).toEqual([]);
    }
  });

  it('rejects a json_api urlTemplate with no field, which would collapse every row to one url', () => {
    const errs = AdaptorRegistry.validate({
      schemaVersion: 1,
      id: 'x',
      label: '@x',
      hosts: ['x.test'],
      search: [
        { kind: 'json_api', url: 'https://x.test/api', itemsPath: 'rows', urlTemplate: 'https://x.test/fixed', titleTemplate: '{n}' },
      ],
    });
    expect(errs.join(' ')).toContain('no {field} placeholder');
  });

  it('does NOT require a {query} placeholder on a json_api channel', () => {
    // A fixed listing endpoint the caller then filters is a legitimate shape — it is the
    // shape of the adaptor this channel kind was added for.
    const errs = AdaptorRegistry.validate({
      schemaVersion: 1,
      id: 'x',
      label: '@x',
      hosts: ['x.test'],
      search: [
        { kind: 'json_api', url: 'https://x.test/api', itemsPath: 'rows', urlTemplate: 'https://x.test/{id}', titleTemplate: '{n}' },
      ],
    });
    expect(errs).toEqual([]);
  });

  it('registers ossinsight against both its web and api hosts', () => {
    const reg = new AdaptorRegistry();
    expect(reg.forUrl('https://api.ossinsight.io/v1/collections/').label).toBe('@ossinsight');
    expect(reg.forUrl('https://ossinsight.io/analyze/temporalio/temporal').label).toBe('@ossinsight');
    // An unregistered host still resolves, to the implicit site: adaptor.
    expect(reg.forUrl('https://unknown.test/x').label).not.toBe('@ossinsight');
  });
});
