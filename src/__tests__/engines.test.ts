import { describe, it, expect } from 'vitest';
import {
  braveSearch,
  ddgSearch,
  unwrapDdgRedirect,
  unwrapBingRedirect,
  unwrapRedirect,
  genericResultsFromHtml,
  pickKeylessEngine,
  isGoogleBlockPage,
  browserEngineSearch,
  BRAVE_URL,
  DDG_URL,
  BROWSER_ENGINES,
} from '../retrieve/engines.js';

const ok = (html: string) => async () => ({ status: 200, html });

describe('engine selection', () => {
  it('sends a site:-scoped query to Brave', () => {
    // Measured: DuckDuckGo answers a site: query with an empty 202, so routing it there
    // yields zero results under a 200 — a silent failure.
    expect(pickKeylessEngine('kdd cup site:tech.meituan.com')).toBe('brave');
    expect(pickKeylessEngine('KDD CUP SITE:example.com')).toBe('brave');
  });

  it('sends a plain query to DuckDuckGo', () => {
    expect(pickKeylessEngine('kdd cup debiasing')).toBe('ddg');
  });

  it('builds encoded query urls', () => {
    expect(BRAVE_URL('a b site:c.d')).toBe('https://search.brave.com/search?q=a%20b%20site%3Ac.d');
    expect(DDG_URL('偏差')).toContain(encodeURIComponent('偏差'));
  });
});

describe('redirect unwrapping', () => {
  it('unwraps a DuckDuckGo click url', () => {
    const target = 'https://github.com/aister2020/KDDCUP_2020_Debiasing_1st_Place';
    const href = `//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&rut=deadbeef`;
    expect(unwrapDdgRedirect(href)).toBe(target);
  });

  it('unwraps a Bing ck/a base64url wrapper', () => {
    // Without this, every Bing result is discarded as an "engine host" link — measured
    // as zero results from a 488 KB page full of them.
    const target = 'https://tech.meituan.com/2020/08/20/x.html';
    const b64 = Buffer.from(target, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    expect(unwrapBingRedirect(`https://www.bing.com/ck/a?!&&p=1&u=a1${b64}`)).toBe(target);
  });

  it('unwraps a Google /url?q= wrapper', () => {
    const target = 'https://tech.meituan.com/a.html';
    expect(unwrapRedirect(`/url?q=${encodeURIComponent(target)}&sa=U`)).toBe(target);
  });

  it('passes a direct url through untouched', () => {
    expect(unwrapRedirect('https://example.com/a')).toBe('https://example.com/a');
  });

  it('returns null rather than a bogus target for an unusable wrapper', () => {
    expect(unwrapDdgRedirect('')).toBeNull();
    expect(unwrapBingRedirect('https://www.bing.com/ck/a?p=1')).toBeNull();
  });
});

describe('braveSearch', () => {
  // Markup shape taken from the real page (spike/probe-inner.mjs).
  const page = `
    <div id="results">
      <div class="snippet svelte-abc" data-type="web" data-pos="1">
        <div class="result-wrapper">
          <a href="https://tech.meituan.com/2020/08/20/kdd.html" class="svelte-xyz l1">
            <div class="site-name-content">Meituan</div>
            <cite class="snippet-url">tech.meituan.com › 2020 › 08</cite>
            KDD Cup 2020 Debiasing 冠军方案
          </a>
          <div class="snippet-description">ACM SIGKDD is the top conference for data mining research and practice.</div>
        </div>
      </div>
      <div class="snippet" data-type="web">
        <a href="https://search.brave.com/settings">engine nav link</a>
      </div>
    </div>`;

  it('extracts url, title and description', async () => {
    const r = await braveSearch('q', 10, ok(page));
    expect(r.status).toBe('ok');
    expect(r.engine).toBe('brave');
    expect(r.results).toHaveLength(1);
    expect(r.results[0]!.url).toBe('https://tech.meituan.com/2020/08/20/kdd.html');
    expect(r.results[0]!.title).toContain('KDD Cup 2020');
    expect(r.results[0]!.snippet).toContain('SIGKDD');
  });

  it('strips the site name and breadcrumb out of the title', async () => {
    const r = await braveSearch('q', 10, ok(page));
    expect(r.results[0]!.title.startsWith('Meituan')).toBe(false);
    expect(r.results[0]!.title).not.toContain('tech.meituan.com ›');
  });

  it("drops the engine's own navigation links", async () => {
    const r = await braveSearch('q', 10, ok(page));
    expect(r.results.some((x) => x.url.includes('brave.com'))).toBe(false);
  });

  it('reports degraded rather than ok when the markup no longer matches', async () => {
    // Brave ships Svelte-hashed class names, so a redesign is a question of when.
    const r = await braveSearch('q', 10, ok('<div class="something-else"></div>'));
    expect(r.status).toBe('degraded');
    expect(r.error).toBe('no_snippets_matched');
  });

  it('surfaces transport failures distinctly from empty results', async () => {
    expect((await braveSearch('q', 10, async () => null)).error).toBe('network_error');
    expect((await braveSearch('q', 10, async () => ({ status: 429, html: '' }))).error).toBe('http_429');
  });

  it('honours the limit', async () => {
    const many = `<div id="results">${'<div class="snippet" data-type="web"><a href="https://a.test/x">A long enough title here</a></div>'.repeat(5)}</div>`;
    expect((await braveSearch('q', 2, ok(many))).results.length).toBeLessThanOrEqual(2);
  });
});

describe('ddgSearch', () => {
  const target = 'https://github.com/aister2020/KDDCUP_2020_Debiasing_1st_Place';
  const page = `
    <table>
      <tr><td>1.</td><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&rut=x" class="result-link">GitHub - KDDCUP_2020_Debiasing_1st_Place</a></td></tr>
      <tr><td></td><td class="result-snippet">We won first place in <b>Debiasing</b> (1/1895).</td></tr>
    </table>`;

  it('pairs each result link with the snippet row that follows it', async () => {
    const r = await ddgSearch('q', 10, ok(page));
    expect(r.status).toBe('ok');
    expect(r.results[0]!.url).toBe(target);
    expect(r.results[0]!.title).toContain('KDDCUP_2020');
    expect(r.results[0]!.snippet).toContain('first place');
    expect(r.results[0]!.engine).toBe('ddg');
  });

  it('treats a 202 with an empty body as throttled, not as no matches', async () => {
    // This is exactly what a site:-scoped query returns, and calling it "no results"
    // would tell the caller the web has nothing on the subject.
    const r = await ddgSearch('q site:x.test', 10, async () => ({ status: 202, html: '' }));
    expect(r.status).toBe('degraded');
    expect(r.error).toBe('throttled_or_empty');
  });
});

describe('genericResultsFromHtml — deliberately structure-blind', () => {
  it('takes link plus nearby prose and ignores engine navigation', () => {
    const html = `
      <div>
        <div class="r">
          <a href="/url?q=${encodeURIComponent('https://tech.meituan.com/a.html')}&sa=U">A sufficiently long result title</a>
          <span>Some description text that is definitely long enough to be a snippet here.</span>
        </div>
        <a href="https://www.google.com/preferences">Settings</a>
        <a href="https://x.test/y">short</a>
      </div>`;
    const rs = genericResultsFromHtml(html, 10, 'google');
    expect(rs).toHaveLength(1);
    expect(rs[0]!.url).toBe('https://tech.meituan.com/a.html');
    expect(rs[0]!.snippet).toContain('long enough');
  });

  it('dedupes by url ignoring the fragment', () => {
    const html = `
      <a href="https://a.test/p">A long enough title one</a>
      <a href="https://a.test/p#x">A long enough title two</a>`;
    expect(genericResultsFromHtml(html, 10, 'e')).toHaveLength(1);
  });

  it('unwraps Bing wrappers so results are not mistaken for engine links', () => {
    const target = 'https://tech.meituan.com/b.html';
    const b64 = Buffer.from(target, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    const html = `<a href="https://www.bing.com/ck/a?!&&u=a1${b64}">A sufficiently long result title</a>`;
    expect(genericResultsFromHtml(html, 10, 'bing')[0]!.url).toBe(target);
  });
});

describe('Google automated-traffic block detection', () => {
  it('recognises the /sorry/ redirect', () => {
    // Measured on a fresh browser profile: google.com/search redirects here while the
    // Google home page loads normally in the same session.
    expect(isGoogleBlockPage('https://www.google.com/sorry/index?continue=x', '')).toBe(true);
  });

  it('recognises the interstitial body', () => {
    expect(isGoogleBlockPage('https://www.google.com/search?q=x', '<p>unusual traffic from your computer network</p>')).toBe(true);
  });

  it('does not fire on a real result page', () => {
    expect(isGoogleBlockPage('https://www.google.com/search?q=x', '<div id="search">results</div>')).toBe(false);
  });

  it('reports the block as its own error rather than as no results', async () => {
    const r = await browserEngineSearch('google', 'q', 5, {
      fetchRendered: async () => ({ ok: true, html: '<p>unusual traffic</p>', error: null, finalUrl: 'https://www.google.com/sorry/index' }),
    });
    expect(r.status).toBe('failed');
    expect(r.error).toBe('google_blocked_automated_traffic');
  });

  it('rejects an unknown browser engine by name', async () => {
    const r = await browserEngineSearch('altavista', 'q', 5, {
      fetchRendered: async () => ({ ok: true, html: '', error: null }),
    });
    expect(r.error).toContain('unknown_browser_engine');
  });

  it('knows the search urls for the engines it offers', () => {
    expect(Object.keys(BROWSER_ENGINES).sort()).toEqual(['bing', 'brave', 'ddg', 'google']);
    expect(BROWSER_ENGINES['google']!('a b')).toContain('google.com/search?q=a%20b');
  });
});

describe('keyless engine failover policy', () => {
  // The policy, asserted as pure predicates: the wiring is exercised live by
  // spike/verify-skill-claims.mjs, but these are the rules that must not drift.
  const shouldFailover = (status: string, backendWasAuto: boolean): boolean =>
    backendWasAuto && status === 'failed';

  it('fails over on an engine-level refusal', () => {
    // Measured: a run of verification queries earned http_429 from Brave, and with one
    // engine per query that took out ALL general search — including every site_fallback
    // channel, which is what the whole adaptor design leans on.
    expect(shouldFailover('failed', true)).toBe(true);
  });

  it('does NOT fail over on zero results', () => {
    // Asking a second engine because the first found nothing would quietly turn
    // "nothing matches" into another engine's unrelated guesses, and the caller could not
    // tell which of the two happened.
    expect(shouldFailover('ok', true)).toBe(false);
    expect(shouldFailover('degraded', true)).toBe(false);
  });

  it('does NOT fail over when the engine was named explicitly', () => {
    // `--engine brave` is a request for Brave. Answering from DuckDuckGo would make the
    // flag a suggestion.
    expect(shouldFailover('failed', false)).toBe(false);
  });

  it('site:-scoped queries still prefer brave, which is why failover is a degradation', () => {
    // DuckDuckGo honours site: poorly, so the fallback is worse rather than equivalent —
    // the engine label has to say a substitution happened.
    expect(pickKeylessEngine('rust site:example.com')).toBe('brave');
    expect(pickKeylessEngine('rust async')).toBe('ddg');
  });
});
