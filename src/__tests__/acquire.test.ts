import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocumentCache, cacheKey, ANONYMOUS } from '../store/cache.js';
import { HostLimiter, DEFAULT_POLICY, MIN_LEASE_TTL_MS } from '../acquire/limiter.js';
import {
  parseRobots,
  selectGroup,
  pathMatches,
  evaluate,
  verdictForStatus,
  RobotsService,
  PRODUCT_TOKEN,
} from '../acquire/robots.js';
import {
  classify,
  detectChallenge,
  detectSoftDegrade,
  detectAuthWall,
  endsMidSentence,
  escalationAdvice,
  ARTICLE_FLOOR_CHARS,
  type ClassifyInput,
} from '../acquire/detect.js';
import { declaredCharset, mojibakeRatio, decodeLooksBroken, suspectsLegacyMisdecode, normaliseLabel } from '../transform/charset.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'af-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- cache

describe('DocumentCache', () => {
  const anon = { canonicalUrl: 'https://ex.test/a', sessionId: ANONYMOUS, stageClass: 'http' as const };
  const withSession = { canonicalUrl: 'https://ex.test/a', sessionId: 'sess-7', stageClass: 'http' as const };

  it('round-trips a payload and reports age', async () => {
    const c = new DocumentCache(dir, 3600);
    await c.set(anon, { md: 'hello' });
    const hit = await c.get<{ md: string }>(anon);
    expect(hit?.payload.md).toBe('hello');
    expect(hit?.ageSeconds).toBeGreaterThanOrEqual(0);
    expect(hit?.sessionScoped).toBe(false);
  });

  it('SECURITY: never serves a session-scoped entry to an anonymous caller', async () => {
    const c = new DocumentCache(dir, 3600);
    await c.set(withSession, { md: 'logged-in-only content' });
    expect(await c.get(anon)).toBeNull();
    expect((await c.get<{ md: string }>(withSession))?.payload.md).toBe('logged-in-only content');
  });

  it('separates entries by stage class', async () => {
    const c = new DocumentCache(dir, 3600);
    await c.set(anon, { md: 'http version' });
    expect(await c.get({ ...anon, stageClass: 'browser' })).toBeNull();
  });

  it('honours the ttl and a stricter caller override', async () => {
    // by design: a NEGATIVE ttl rather than 0 plus a sleep. Second-resolution rounding
    // put the sleep-based version right on the boundary, so it failed under load — a
    // flaky suite makes the gate that runs it meaningless.
    const c = new DocumentCache(dir, -1);
    await c.set(anon, { md: 'x' });
    expect(await c.get(anon)).toBeNull();

    const c2 = new DocumentCache(dir, 3600);
    await c2.set(anon, { md: 'y' });
    expect(await c2.get(anon, 0)).toBeNull();
    expect(await c2.get(anon, 3600)).not.toBeNull();
  });

  it('produces a stable 32-char key that changes with every component', () => {
    expect(cacheKey(anon)).toMatch(/^[0-9a-f]{32}$/);
    expect(cacheKey(anon)).toBe(cacheKey({ ...anon }));
    expect(cacheKey(anon)).not.toBe(cacheKey(withSession));
    expect(cacheKey(anon)).not.toBe(cacheKey({ ...anon, stageClass: 'stealth' }));
  });

  it('leaves no temp files behind (atomic write)', async () => {
    const c = new DocumentCache(dir, 3600);
    await c.set(anon, { md: 'x' });
    expect((await readdir(dir)).filter((n) => n.includes('.tmp'))).toHaveLength(0);
  });

  it('gc removes expired entries and reports counts', async () => {
    const c = new DocumentCache(dir, -1);
    await c.set(anon, { md: 'x' });
    const res = await c.gc();
    expect(res.removed).toBe(1);
    expect(res.kept).toBe(0);
  });
});

// ---------------------------------------------------------------- limiter

describe('HostLimiter', () => {
  it('enforces max concurrency across independent limiter instances', async () => {
    // Two instances stand in for two processes: they share only the directory.
    const a = new HostLimiter(dir, { ...DEFAULT_POLICY, rps: 0, maxConcurrency: 2 });
    const b = new HostLimiter(dir, { ...DEFAULT_POLICY, rps: 0, maxConcurrency: 2 });
    const r1 = await a.tryAcquire('ex.test', 60_000);
    const r2 = await b.tryAcquire('ex.test', 60_000);
    const r3 = await a.tryAcquire('ex.test', 60_000);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe('concurrency');
    if (r1.ok) await r1.release();
    expect((await a.tryAcquire('ex.test', 60_000)).ok).toBe(true);
  });

  it('clamps an absurdly short lease so a slot cannot expire mid-request', async () => {
    // Taking a slot costs a lock plus file IO; an unclamped 10 ms lease would be
    // reaped before the request it guards even started.
    const l = new HostLimiter(dir, { ...DEFAULT_POLICY, rps: 0, maxConcurrency: 1 });
    const before = Date.now();
    expect((await l.tryAcquire('ex.test', 10)).ok).toBe(true);
    expect((await l.tryAcquire('ex.test', 10)).ok).toBe(false);
    const st = await l.inspect('ex.test');
    // by design: assert the lease's GRANTED length, measured from before the call, not
    // the time left when we happen to look. The remaining-time version subtracted the
    // lock and file IO of the second acquire and so flaked on a slower machine — the
    // property under test is the clamp, not this process's speed.
    expect(st.leases[0]!.expiresAt - before).toBeGreaterThanOrEqual(MIN_LEASE_TTL_MS);
  });

  it('recovers a slot whose lease expired without release (the kill -9 case)', async () => {
    const l = new HostLimiter(dir, { ...DEFAULT_POLICY, rps: 0, maxConcurrency: 1 });
    expect((await l.tryAcquire('ex.test', MIN_LEASE_TTL_MS)).ok).toBe(true);
    expect((await l.tryAcquire('ex.test', MIN_LEASE_TTL_MS)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, MIN_LEASE_TTL_MS + 250));
    // No release() was ever called — the reaper must hand the slot back anyway.
    expect((await l.tryAcquire('ex.test', 60_000)).ok).toBe(true);
  });

  it('spends tokens and reports a retry hint when the bucket empties', async () => {
    const l = new HostLimiter(dir, { rps: 1, maxConcurrency: 100, burst: 2, dailyCap: 0 });
    expect((await l.tryAcquire('ex.test', 60_000)).ok).toBe(true);
    expect((await l.tryAcquire('ex.test', 60_000)).ok).toBe(true);
    const third = await l.tryAcquire('ex.test', 60_000);
    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.reason).toBe('rate');
      expect(third.retryAfterSeconds).toBeGreaterThan(0);
    }
  });

  it('refuses past the daily cap and admits the wait is hours, not seconds', async () => {
    const l = new HostLimiter(dir, { rps: 0, maxConcurrency: 100, burst: 1, dailyCap: 1 });
    expect((await l.tryAcquire('ex.test', 1000)).ok).toBe(true);
    const denied = await l.tryAcquire('ex.test', 1000);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.reason).toBe('daily_cap');
      // Waiting inside a request deadline cannot help, so the hint must be large.
      expect(denied.retryAfterSeconds).toBeGreaterThan(60);
    }
  });

  it('keeps hosts independent', async () => {
    const l = new HostLimiter(dir, { rps: 0, maxConcurrency: 1, burst: 1, dailyCap: 0 });
    expect((await l.tryAcquire('a.test', 60_000)).ok).toBe(true);
    expect((await l.tryAcquire('b.test', 60_000)).ok).toBe(true);
  });

  it('acquire() gives up at the deadline with the rate reason intact', async () => {
    const l = new HostLimiter(dir, { rps: 0, maxConcurrency: 1, burst: 1, dailyCap: 0 });
    await l.tryAcquire('ex.test', 60_000);
    const res = await l.acquire('ex.test', 250, 60_000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('concurrency');
  });
});

// ---------------------------------------------------------------- robots

describe('robots.txt (RFC 9309)', () => {
  const sample = `
# comment
User-agent: *
Disallow: /private
Allow: /private/public
Crawl-delay: 2

User-agent: agent-fetcher
Disallow: /nope
`;

  it('groups consecutive user-agent lines', () => {
    const g = parseRobots('User-agent: a\nUser-agent: b\nDisallow: /x');
    expect(g).toHaveLength(1);
    expect(g[0]!.agents).toEqual(['a', 'b']);
  });

  it('prefers an exact product-token group over the wildcard', () => {
    const g = parseRobots(sample);
    expect(selectGroup(g, PRODUCT_TOKEN)!.agents).toEqual([PRODUCT_TOKEN]);
    expect(selectGroup(g, 'someone-else')!.agents).toEqual(['*']);
  });

  it('treats an empty Disallow as no restriction', () => {
    expect(evaluate('User-agent: *\nDisallow:', '/anything', 'x').decision).toBe('allow');
  });

  it('resolves longest match, with Allow winning an equal-length tie', () => {
    expect(evaluate(sample, '/private/secret', 'x').decision).toBe('deny');
    expect(evaluate(sample, '/private/public/a', 'x').decision).toBe('allow');
    const tie = 'User-agent: *\nDisallow: /a\nAllow: /a';
    expect(evaluate(tie, '/a', 'x').decision).toBe('allow');
  });

  it('supports wildcard and end-anchor patterns', () => {
    expect(pathMatches('/a/*/c', '/a/b/c')).toBe(true);
    expect(pathMatches('/a/*/c', '/a/b/d')).toBe(false);
    expect(pathMatches('/x$', '/x')).toBe(true);
    expect(pathMatches('/x$', '/xy')).toBe(false);
    expect(pathMatches('/p', '/private')).toBe(true);
  });

  it('surfaces crawl-delay for the limiter to use as a floor', () => {
    expect(evaluate(sample, '/ok', 'x').crawl_delay).toBe(2);
  });

  it('maps 4xx to unrestricted and 5xx to complete disallow', () => {
    // RFC 9309 2.3.1.4: "unavailable" status means disallow. The original design
    // allowed on 5xx while claiming full compliance; this follows the RFC instead.
    expect(verdictForStatus(404)!.decision).toBe('allow');
    expect(verdictForStatus(503)!.decision).toBe('unknown_unreachable');
    expect(verdictForStatus(200)).toBeNull();
  });

  it('service caches per origin and honours the override', async () => {
    let calls = 0;
    const svc = new RobotsService(async () => {
      calls++;
      return { status: 200, body: 'User-agent: *\nDisallow: /x' };
    });
    expect((await svc.check('https://ex.test/x')).decision).toBe('deny');
    expect((await svc.check('https://ex.test/y')).decision).toBe('allow');
    expect(calls).toBe(1);
    const overridden = await svc.check('https://ex.test/x', { ignore: true });
    expect(overridden.decision).toBe('allow');
    expect(overridden.source).toBe('override');
  });

  it('treats a network failure as unreachable, not as permission', async () => {
    const svc = new RobotsService(async () => null);
    expect((await svc.check('https://ex.test/a')).decision).toBe('unknown_unreachable');
  });
});

// ---------------------------------------------------------------- detection

const long = (n = ARTICLE_FLOOR_CHARS + 200) => 'a'.repeat(n) + '。';

function inp(over: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    status: 200,
    headers: {},
    rawHtml: '<html><body><p>ok</p></body></html>',
    extractedText: long(),
    declaredWordCount: null,
    extractedWordCount: null,
    isAccessibleForFree: null,
    ...over,
  };
}

describe('challenge detection', () => {
  it('does NOT fire on the bot-management cookie alone', () => {
    // It is set on ordinary successful responses; treating it as challenge
    // evidence turned healthy pages into failures.
    expect(
      detectChallenge(inp({ headers: { 'set-cookie': '__cf_bm=abc; Path=/' } })),
    ).toBeNull();
  });

  it('does NOT fire on a cloudflare-fronted 403 with no challenge markers', () => {
    expect(detectChallenge(inp({ status: 403, headers: { server: 'cloudflare' } }))).toBeNull();
  });

  it('fires on positive evidence', () => {
    expect(detectChallenge(inp({ headers: { 'cf-mitigated': 'challenge' } }))?.vendor).toBe('cloudflare');
    expect(detectChallenge(inp({ rawHtml: '<script src="/cdn-cgi/challenge-platform/h/g/x"></script>' }))?.vendor).toBe(
      'cloudflare',
    );
    expect(detectChallenge(inp({ rawHtml: '<iframe src="https://challenges.cloudflare.com/turnstile"></iframe>' }))).not.toBeNull();
  });

  it('recognises other vendors', () => {
    expect(detectChallenge(inp({ rawHtml: '_Incapsula_Resource?SWJIYLWA' }))?.vendor).toBe('imperva');
    expect(detectChallenge(inp({ rawHtml: '<div id="px-captcha"></div>' }))?.vendor).toBe('perimeterx');
  });

  it('a substantial 2xx body short-circuits past challenge classification', () => {
    // Defence against a false positive costing us a page we already had.
    const c = classify(inp({ rawHtml: 'x __cf_chl_ x', extractedText: long() }));
    expect(c.kind).toBe('ok');
  });
});

describe('soft-degrade detection', () => {
  it('fires on structured-data not-free', () => {
    expect(detectSoftDegrade(inp({ isAccessibleForFree: false }))).toContain('json_ld_not_free');
  });

  it('fires on a word-count shortfall', () => {
    expect(
      detectSoftDegrade(inp({ declaredWordCount: 2000, extractedWordCount: 500 })),
    ).toContain('word_count_shortfall');
  });

  it('fires on a visual paywall mask and on a CTA phrase', () => {
    expect(detectSoftDegrade(inp({ rawHtml: '<div class="premium-mask">' }))).toContain('paywall_container_class');
    expect(detectSoftDegrade(inp({ rawHtml: '<style>filter: blur(4px)</style>' }))).toContain('paywall_visual_mask');
    expect(detectSoftDegrade(inp({ rawHtml: '<a>登录后继续阅读</a>' }))).toContain('paywall_cta_phrase');
  });

  it('detects a body that stops mid-sentence', () => {
    expect(endsMidSentence('a'.repeat(60) + '，然後')).toBe(true);
    expect(endsMidSentence('a'.repeat(60) + '。')).toBe(false);
    expect(endsMidSentence('short')).toBe(false);
  });

  it('stays quiet on a healthy article', () => {
    expect(detectSoftDegrade(inp())).toEqual([]);
  });
});

describe('auth-wall detection', () => {
  it('does NOT fire on a normal article that merely embeds a login modal', () => {
    // zhihu / csdn / juejin ship one on every page; presence-only matching flags
    // that whole corpus as auth-required.
    const c = classify(
      inp({ rawHtml: '<div class="modal"><input type="password"></div><article>body</article>', extractedText: long() }),
    );
    expect(c.kind).toBe('ok');
  });

  it('fires when a password field sits behind no article', () => {
    const found = detectAuthWall(inp({ rawHtml: '<input type="password">', extractedText: 'tiny' }));
    expect(found).toContain('password_field_and_thin_body');
  });

  it('fires on a canonical link pointing at the login page regardless of body size', () => {
    expect(
      detectAuthWall(inp({ rawHtml: '<link rel="canonical" href="https://ex.test/login">' })),
    ).toContain('canonical_points_to_login');
  });

  it('fires on 401/403 that returned HTML', () => {
    expect(detectAuthWall(inp({ status: 401, rawHtml: '<html>no</html>', extractedText: '' }))).toContain(
      'http_401_with_html',
    );
  });
});

describe('classification precedence', () => {
  it('prefers soft-degrade over auth-required for a paywalled article with a login modal', () => {
    // The order that put auth first discarded the majority of the article that was
    // legitimately returned.
    const c = classify(
      inp({
        rawHtml: '<div class="paywall"><input type="password"></div>登录后继续阅读',
        extractedText: 'a'.repeat(300),
      }),
    );
    expect(c.kind).toBe('soft_degraded');
  });

  it('prefers challenge over auth-required so the agent is not sent to log in', () => {
    const c = classify(
      inp({ status: 403, headers: { 'cf-mitigated': 'challenge' }, rawHtml: '<input type="password">', extractedText: '' }),
    );
    expect(c.kind).toBe('challenge');
  });

  it('reports empty only when nothing was recovered and nothing else fired', () => {
    // The fixture used to be `<div id="root"></div>`, which is an SPA mount point and is
    // now reported as client_rendered — strictly more informative. `empty` is reserved
    // for a body that yielded nothing AND offered no explanation why.
    expect(classify(inp({ status: 200, rawHtml: '<html><body></body></html>', extractedText: '' })).kind).toBe('empty');
  });
});

describe('client_rendered vs auth_required', () => {
  // The distinction this suite protects: one costs a person's time, the other costs a
  // browser launch. Measured on discuss.pytorch.org, af chose the expensive one.
  const discourseish = (bodyLen: number): string =>
    `<html><head><meta name="discourse_theme_id" content="2"></head><body>` +
    `<form action="/login"><input type="password" name="p"></form>` +
    `<div data-preloaded='{"topic":1}'></div>${'<span>x</span>'.repeat(bodyLen)}</body></html>`;

  it('does not send a person to sign in to a public client-rendered page', () => {
    const c = classify(inp({ status: 200, rawHtml: discourseish(4000), extractedText: 'short intro line' }));
    expect(c.kind).toBe('client_rendered');
    if (c.kind === 'client_rendered') {
      expect(c.detectors).toContain('discourse_preload');
      expect(c.detectors).toContain('large_html_thin_text');
    }
  });

  it('routes it to the transport axis, because rotating exits cannot render javascript', () => {
    const c = classify(inp({ status: 200, rawHtml: discourseish(4000), extractedText: 'short' }));
    const adv = escalationAdvice(c, 0);
    expect(adv.escalate).toBe(true);
    expect(adv.axis).toBe('transport');
  });

  it('still reports auth_required on UNAMBIGUOUS login evidence', () => {
    // canonical_points_to_login does not depend on body thickness, so a client-rendering
    // marker must not be able to talk it down.
    const html =
      `<html><head><link rel="canonical" href="https://x.test/login">` +
      `<script>window.__INITIAL_STATE__={}</script></head>` +
      `<body><input type="password"></body></html>`;
    const c = classify(inp({ status: 200, rawHtml: html, extractedText: '' }));
    expect(c.kind).toBe('auth_required');
  });

  it('keeps reporting auth_required when there is no rendering evidence at all', () => {
    const html = '<html><body><form action="/signin"><input type="password"></form></body></html>';
    const c = classify(inp({ status: 200, rawHtml: html, extractedText: '' }));
    expect(c.kind).toBe('auth_required');
  });

  it('does not call a page client_rendered once it has a real body', () => {
    // A hydration payload is normal on server-rendered pages; only a thin body matters.
    const c = classify(
      inp({
        status: 200,
        rawHtml: `<html><body><script>window.__NEXT_DATA__={}</script>${'<p>text</p>'.repeat(500)}</body></html>`,
        extractedText: 'A'.repeat(3000) + '.',
      }),
    );
    expect(c.kind).toBe('ok');
  });
});

describe('escalation advice', () => {
  it('escalates the transport axis on empty extraction, skipping exit rotation', () => {
    // Client-side rendering is a capability gap, not a reputation problem, so
    // burning clean exits on it is pure waste.
    const a = escalationAdvice({ kind: 'empty' }, 0);
    expect(a).toEqual({ escalate: true, axis: 'transport', reason: 'extraction_empty_needs_rendering' });
  });

  it('escalates the identity axis first on a challenge', () => {
    expect(escalationAdvice({ kind: 'challenge', vendor: 'cloudflare', evidence: [] }, 0).axis).toBe('identity');
  });

  it('does not escalate an auth wall — no transport fixes a missing session', () => {
    expect(escalationAdvice({ kind: 'auth_required', detectors: [] }, 0).escalate).toBe(false);
  });

  it('escalates when figures were detected but are unreachable over plain http', () => {
    expect(escalationAdvice({ kind: 'ok' }, 3).escalate).toBe(true);
    expect(escalationAdvice({ kind: 'ok' }, 0).escalate).toBe(false);
  });
});

// ---------------------------------------------------------------- charset

describe('charset reporting', () => {
  it('reads the header, then the BOM, then meta', () => {
    expect(declaredCharset('<html>', 'text/html; charset=GBK')).toEqual({ declared: 'gbk', source: 'http_header' });
    expect(declaredCharset('﻿<html>').source).toBe('bom');
    expect(declaredCharset('<meta charset="utf-8">')).toEqual({ declared: 'utf-8', source: 'meta_charset' });
    expect(
      declaredCharset('<meta http-equiv="Content-Type" content="text/html; charset=big5">').declared,
    ).toBe('big5');
  });

  it('only trusts a declaration near the top of the document', () => {
    const late = 'x'.repeat(4000) + '<meta charset="gbk">';
    expect(declaredCharset(late).declared).toBeNull();
  });

  it('folds aliases so provenance reports one name per encoding', () => {
    expect(normaliseLabel('GB2312')).toBe('gbk');
    expect(normaliseLabel('UTF8')).toBe('utf-8');
    expect(normaliseLabel('latin1')).toBe('windows-1252');
  });

  it('measures replacement characters and flags a broken decode', () => {
    expect(mojibakeRatio('abc')).toBe(0);
    expect(mojibakeRatio('ab��')).toBeCloseTo(0.5);
    expect(decodeLooksBroken('a'.repeat(1000))).toBe(false);
    expect(decodeLooksBroken('�'.repeat(50) + 'a'.repeat(50))).toBe(true);
  });

  it('suspects a legacy misdecode only when both signals agree', () => {
    const broken = '�'.repeat(50);
    expect(suspectsLegacyMisdecode({ declared: 'gbk', source: 'meta_charset' }, broken)).toBe(true);
    expect(suspectsLegacyMisdecode({ declared: 'utf-8', source: 'meta_charset' }, broken)).toBe(false);
    expect(suspectsLegacyMisdecode({ declared: 'gbk', source: 'meta_charset' }, 'clean text')).toBe(false);
  });
});
