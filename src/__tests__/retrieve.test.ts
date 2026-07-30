import { describe, it, expect } from 'vitest';
import { dedupUrl, indexFamily, isUnknownFamily } from '../retrieve/canonicalize.js';
import {
  AdaptorRegistry,
  implicitAdaptor,
  expandQueryTemplate,
  channelName,
  BUILTIN_ADAPTORS,
  type Adaptor,
} from '../retrieve/registry.js';
import { mergeResults, type ChannelReport } from '../retrieve/merge.js';
import { nativeSearch } from '../retrieve/channels.js';
import { canonicaliseForFetch } from '../cli/get.js';

describe('dedupUrl — aggressive on purpose, and separate from fetch identity', () => {
  it('folds device labels, AMP paths, scheme and trailing slash', () => {
    const a = dedupUrl('http://m.example.com/amp/post/1/');
    const b = dedupUrl('https://www.example.com/post/1');
    expect(a).toBe(b);
  });

  it('strips tracking params and sorts the rest', () => {
    expect(dedupUrl('https://x.test/a?utm_source=n&b=2&a=1&spm=z')).toBe('https://x.test/a?a=1&b=2');
  });

  it('never eats a label when only a registrable domain would remain', () => {
    expect(dedupUrl('https://m.co.uk/a')).toContain('m.co.uk');
  });

  it('is a DIFFERENT function from the fetch canonicaliser', () => {
    // The fetch path must not fold these, or the cache serves the desktop page for
    // a mobile URL and the wrong document for a distinct trailing-slash resource.
    expect(canonicaliseForFetch('https://m.ex.test/a')).not.toBe(canonicaliseForFetch('https://ex.test/a'));
    expect(dedupUrl('https://m.ex.test/a')).toBe(dedupUrl('https://ex.test/a'));
  });

  it('returns something usable for a non-URL', () => {
    expect(dedupUrl('not a url')).toBe('not a url');
  });
});

describe('indexFamily — corroboration must mean independence', () => {
  it('maps engines that share an index onto one family', () => {
    expect(indexFamily('duckduckgo')).toBe(indexFamily('bing'));
    expect(indexFamily('startpage')).toBe(indexFamily('google'));
  });

  it('keeps genuinely distinct indexes apart', () => {
    expect(indexFamily('google')).not.toBe(indexFamily('brave'));
  });

  it("treats a site's own search as its own family", () => {
    expect(indexFamily('native:meituan/native#0')).toContain('native:');
  });

  it('flags an unrecognised engine rather than guessing', () => {
    expect(isUnknownFamily(indexFamily('some-new-engine'))).toBe(true);
    expect(isUnknownFamily(indexFamily('google'))).toBe(false);
  });
});

describe('AdaptorRegistry', () => {
  const reg = new AdaptorRegistry();

  it('resolves a registered host and falls back to an implicit adaptor', () => {
    expect(reg.forUrl('https://tech.meituan.com/x').id).toBe('meituan');
    const imp = reg.forUrl('https://unknown.example/x');
    expect(imp.source).toBe('implicit');
    expect(imp.search?.[0]).toMatchObject({ kind: 'site_fallback', operator: 'site:unknown.example' });
  });

  it('prefers the longest matching host suffix', () => {
    const r = new AdaptorRegistry([
      { schemaVersion: 1, id: 'broad', label: '@broad', hosts: ['example.com'] },
      { schemaVersion: 1, id: 'narrow', label: '@narrow', hosts: ['blog.example.com'] },
    ]);
    expect(r.forUrl('https://blog.example.com/p').id).toBe('narrow');
    expect(r.forUrl('https://shop.example.com/p').id).toBe('broad');
  });

  it('breaks an equal-length tie deterministically by id', () => {
    const r = new AdaptorRegistry([
      { schemaVersion: 1, id: 'zeta', label: '@z', hosts: ['x.test'] },
      { schemaVersion: 1, id: 'alpha', label: '@a', hosts: ['x.test'] },
    ]);
    expect(r.forUrl('https://x.test/p').id).toBe('alpha');
  });

  it('looks up by label with or without the @', () => {
    expect(reg.byLabel('@meituan')?.id).toBe('meituan');
    expect(reg.byLabel('meituan')?.id).toBe('meituan');
    expect(reg.byLabel('@nope')).toBeNull();
  });

  it('lets a later layer shadow a built-in by id', () => {
    const r = new AdaptorRegistry(BUILTIN_ADAPTORS);
    r.add({ schemaVersion: 1, id: 'meituan', label: '@meituan', hosts: ['tech.meituan.com'], source: 'user' });
    expect(r.all().filter((a) => a.id === 'meituan')).toHaveLength(1);
    expect(reg.byLabel('@meituan') && r.byLabel('@meituan')?.source).toBe('user');
  });

  it('validates the fields an author actually gets wrong', () => {
    const bad: Adaptor = {
      schemaVersion: 1,
      id: 'x',
      label: 'no-at-sign',
      hosts: [],
      search: [{ kind: 'native', url: 'https://x.test/s', itemSelector: '', urlSelector: '', titleSelector: '' }],
    };
    const errs = AdaptorRegistry.validate(bad);
    expect(errs.join(' ')).toContain('label must start with "@"');
    expect(errs.join(' ')).toContain('hosts must be a non-empty array');
    expect(errs.join(' ')).toContain('must contain a {query} placeholder');
    expect(errs.join(' ')).toContain('itemSelector is required');
  });

  it('accepts a well-formed adaptor', () => {
    expect(AdaptorRegistry.validate(BUILTIN_ADAPTORS[0]!)).toEqual([]);
    expect(AdaptorRegistry.validate(implicitAdaptor('a.test'))).toEqual([]);
  });
});

describe('query templates', () => {
  it('percent-encodes by default and offers explicit variants', () => {
    expect(expandQueryTemplate('https://x.test/s?q={query}', 'a b&c')).toBe('https://x.test/s?q=a%20b%26c');
    expect(expandQueryTemplate('{query_plus}', 'a b')).toBe('a+b');
    expect(expandQueryTemplate('{query_raw}', 'a b')).toBe('a b');
  });

  it('encodes CJK', () => {
    expect(expandQueryTemplate('{query}', '偏差')).toBe(encodeURIComponent('偏差'));
  });

  it('fills page and limit with defaults', () => {
    expect(expandQueryTemplate('p={page}&n={limit}', 'x')).toBe('p=1&n=10');
    expect(expandQueryTemplate('p={page}', 'x', { page: 3 })).toBe('p=3');
  });

  it('leaves unknown placeholders alone rather than eating them', () => {
    expect(expandQueryTemplate('{nope}', 'x')).toBe('{nope}');
  });

  it('generates a stable default channel name', () => {
    expect(channelName('meituan', { kind: 'site_fallback' }, 2)).toBe('meituan/site_fallback#2');
    expect(channelName('meituan', { kind: 'site_fallback', name: 'custom' }, 2)).toBe('custom');
  });
});

function report(over: Partial<ChannelReport> & { name: string; declarationIndex: number }): ChannelReport {
  return { kind: 'site_fallback', status: 'ok', tookMs: 1, error: null, results: [], ...over };
}

describe('mergeResults', () => {
  it('counts corroboration across distinct index families only', () => {
    // Two channels that both sit on Google agree by construction — that is not
    // evidence, and counting it as such makes the signal tautological.
    const out = mergeResults([
      report({
        name: 'a',
        declarationIndex: 0,
        results: [{ url: 'https://x.test/1', title: 'T', snippet: 's', rank: 1, engine: 'google' }],
      }),
      report({
        name: 'b',
        declarationIndex: 1,
        results: [{ url: 'https://x.test/1', title: 'T', snippet: 's', rank: 1, engine: 'startpage' }],
      }),
    ]);
    expect(out.merged).toHaveLength(1);
    expect(out.merged[0]!.found_by).toEqual(['a', 'b']);
    expect(out.merged[0]!.corroboration).toBe(1);
  });

  it('counts two genuinely independent indexes as corroboration', () => {
    const out = mergeResults([
      report({
        name: 'a',
        declarationIndex: 0,
        results: [{ url: 'https://x.test/1', title: 'T', snippet: '', rank: 3, engine: 'google' }],
      }),
      report({
        name: 'b',
        declarationIndex: 1,
        results: [{ url: 'https://x.test/1', title: 'T', snippet: '', rank: 1, engine: 'brave' }],
      }),
    ]);
    expect(out.merged[0]!.corroboration).toBe(2);
  });

  it('dedupes across url variants', () => {
    const out = mergeResults([
      report({ name: 'a', declarationIndex: 0, results: [{ url: 'https://m.x.test/p/1/', title: 'T', snippet: '', rank: 1 }] }),
      report({ name: 'b', declarationIndex: 1, results: [{ url: 'https://x.test/p/1?utm_source=z', title: '', snippet: '', rank: 1 }] }),
    ]);
    expect(out.merged).toHaveLength(1);
    expect(out.merged[0]!.found_by).toEqual(['a', 'b']);
  });

  it('is bit-stable regardless of the order reports arrive in', () => {
    // Channels run in parallel, so completion order varies between identical runs.
    const a = report({
      name: 'a',
      declarationIndex: 0,
      results: [
        { url: 'https://x.test/1', title: 'one', snippet: '', rank: 1, engine: 'google' },
        { url: 'https://x.test/2', title: 'two', snippet: '', rank: 2, engine: 'google' },
      ],
    });
    const b = report({
      name: 'b',
      declarationIndex: 1,
      results: [{ url: 'https://x.test/2', title: 'two', snippet: '', rank: 1, engine: 'brave' }],
    });
    const first = JSON.stringify(mergeResults([a, b]).merged);
    const second = JSON.stringify(mergeResults([b, a]).merged);
    expect(first).toBe(second);
  });

  it('sorts by corroboration, then declaration order, then rank', () => {
    const out = mergeResults([
      report({
        name: 'a',
        declarationIndex: 0,
        results: [
          { url: 'https://x.test/solo-early', title: '', snippet: '', rank: 1, engine: 'google' },
          { url: 'https://x.test/both', title: '', snippet: '', rank: 9, engine: 'google' },
        ],
      }),
      report({
        name: 'b',
        declarationIndex: 1,
        results: [{ url: 'https://x.test/both', title: '', snippet: '', rank: 1, engine: 'brave' }],
      }),
    ]);
    expect(out.merged[0]!.url).toContain('both'); // corroboration 2 beats rank 1
  });

  it('reports channels in declaration order and keeps per-channel ranks', () => {
    const out = mergeResults([
      report({ name: 'late', declarationIndex: 5, results: [] }),
      report({ name: 'early', declarationIndex: 0, results: [{ url: 'https://x.test/1', title: '', snippet: '', rank: 7 }] }),
    ]);
    expect(out.channels.map((c) => c.name)).toEqual(['early', 'late']);
    expect(out.merged[0]!.rank_by_channel).toEqual({ early: 7 });
  });

  it('states plainly that it re-ranks', () => {
    // The original claim of "not re-ranking" was false and unfalsifiable.
    expect(mergeResults([]).note).toContain('IS a re-rank');
  });

  it('honours a limit', () => {
    const rs = Array.from({ length: 5 }, (_, i) => ({ url: `https://x.test/${i}`, title: '', snippet: '', rank: i + 1 }));
    expect(mergeResults([report({ name: 'a', declarationIndex: 0, results: rs })], 2).merged).toHaveLength(2);
  });
});

describe('nativeSearch — failure behaviour is defined, not incidental', () => {
  const ch = {
    kind: 'native' as const,
    url: 'https://x.test/s?q={query}',
    itemSelector: '.row',
    urlSelector: 'a@href',
    titleSelector: 'a',
    snippetSelector: '.desc',
  };

  it('extracts url, title and snippet and resolves relative hrefs', async () => {
    const r = await nativeSearch(ch, 'q', 10, async () => ({
      status: 200,
      html: '<div class="row"><a href="/p/1">Title</a><span class="desc">Desc</span></div>',
    }));
    expect(r.status).toBe('ok');
    expect(r.results[0]).toMatchObject({ url: 'https://x.test/p/1', title: 'Title', snippet: 'Desc', rank: 1 });
  });

  it('reports degraded and names the selector when nothing matches', async () => {
    const r = await nativeSearch(ch, 'q', 10, async () => ({ status: 200, html: '<div class="other"></div>' }));
    expect(r.status).toBe('degraded');
    expect(r.error).toContain('item_selector_no_match:.row');
  });

  it('drops only the rows missing a url, keeping the rest', async () => {
    const r = await nativeSearch(ch, 'q', 10, async () => ({
      status: 200,
      html: '<div class="row"><span>no link</span></div><div class="row"><a href="/ok">Ok</a></div>',
    }));
    expect(r.results).toHaveLength(1);
    expect(r.error).toContain('url_selector_missing_on_1_rows');
  });

  it('falls back to row text when no snippet selector is configured', async () => {
    const { snippetSelector, ...noSnippet } = ch;
    void snippetSelector;
    const r = await nativeSearch(noSnippet, 'q', 10, async () => ({
      status: 200,
      html: '<div class="row"><a href="/p">T</a> extra words here</div>',
    }));
    expect(r.results[0]!.snippet).toContain('extra words here');
  });

  it('surfaces transport failures rather than pretending there were no results', async () => {
    expect((await nativeSearch(ch, 'q', 10, async () => null)).status).toBe('failed');
    expect((await nativeSearch(ch, 'q', 10, async () => ({ status: 503, html: '' }))).error).toBe('http_503');
  });

  it('respects the limit', async () => {
    const rows = '<div class="row"><a href="/a">A</a></div>'.repeat(5);
    const r = await nativeSearch(ch, 'q', 2, async () => ({ status: 200, html: rows }));
    expect(r.results.length).toBeLessThanOrEqual(2);
  });
});
