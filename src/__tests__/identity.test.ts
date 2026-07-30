import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mintPersona,
  rotate,
  headersFor,
  clientHintsFor,
  isIdentityBound,
  ExitPool,
  DIRECT_EXIT,
} from '../acquire/persona.js';
import {
  LadderMemory,
  pathClass,
  exitClass,
  stageRank,
  PROMOTE_AFTER,
  STAGE_ORDER,
} from '../acquire/ladder.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'af-id-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('persona minting', () => {
  it('pairs the TLS profile with a matching user agent', () => {
    // A chrome-143 fingerprint sending a Chrome 141 UA is an observable contradiction.
    const p = mintPersona({ host: 'x.test', exit: DIRECT_EXIT, buildIndex: 0 });
    const major = /Chrome\/(\d+)/.exec(p.declared.userAgent)![1];
    expect(p.declared.tlsProfile).toContain(major!);
  });

  it('derives client hints from the UA rather than picking them separately', () => {
    const p = mintPersona({ host: 'x.test', exit: DIRECT_EXIT, buildIndex: 0 });
    const major = /Chrome\/(\d+)/.exec(p.declared.userAgent)![1]!;
    expect(p.declared.clientHints['sec-ch-ua']).toContain(`v="${major}"`);
    expect(p.declared.clientHints['sec-ch-ua-mobile']).toBe('?0');
    expect(p.declared.clientHints['sec-ch-ua-platform']).toBe('"Windows"');
  });

  it('emits a full-version-list consistent with the brand list', () => {
    const h = clientHintsFor(143);
    expect(h['sec-ch-ua-full-version-list']).toContain('143.0.0.0');
    expect(h['sec-ch-ua']).toContain('143');
  });

  it('derives locale and timezone from the exit region', () => {
    // Rotating to a Japanese exit while still sending zh-TW is a geo/locale mismatch,
    // which is a standard first-order check.
    const tw = mintPersona({ host: 'x.test', exit: { id: 'e0', url: 'socks5://a', region: 'TW' } });
    const jp = mintPersona({ host: 'x.test', exit: { id: 'e1', url: 'socks5://b', region: 'JP' } });
    expect(tw.declared.acceptLanguage).toContain('zh-TW');
    expect(tw.declared.timezone).toBe('Asia/Taipei');
    expect(jp.declared.acceptLanguage).toContain('ja-JP');
    expect(jp.declared.timezone).toBe('Asia/Tokyo');
  });

  it('falls back to a neutral locale when the exit region is unknown', () => {
    const p = mintPersona({ host: 'x.test', exit: { id: 'e0', url: 'socks5://a', region: null } });
    expect(p.declared.timezone).toBe('UTC');
  });

  it('leaves observed fields unset — the browser fills those in', () => {
    const p = mintPersona({ host: 'x.test', exit: DIRECT_EXIT });
    expect(p.observed.userAgent).toBeNull();
    expect(p.observed.viewport).toBeNull();
  });

  it('includes the client hints in outgoing headers', () => {
    const h = headersFor(mintPersona({ host: 'x.test', exit: DIRECT_EXIT, buildIndex: 0 }));
    expect(h['user-agent']).toBeTruthy();
    expect(h['accept-language']).toBeTruthy();
    expect(h['sec-ch-ua']).toBeTruthy();
  });
});

describe('identity-bound cookies', () => {
  it('classifies clearance and bot-management cookies as identity bound', () => {
    for (const n of ['cf_clearance', '__cf_bm', '_abck', 'bm_sz', 'visid_incap_1']) {
      expect(isIdentityBound(n)).toBe(true);
    }
  });

  it('leaves ordinary session cookies alone', () => {
    for (const n of ['sessionid', 'JSESSIONID', 'auth_token', 'remember_me']) {
      expect(isIdentityBound(n)).toBe(false);
    }
  });
});

describe('rotation — both axes mint', () => {
  const base = () =>
    mintPersona({
      host: 'x.test',
      exit: { id: 'e0', url: 'socks5://a', region: 'TW' },
      buildIndex: 0,
      inheritCookies: { sessionid: 'keep-me', cf_clearance: 'drop-me' },
    });

  it('drops identity-bound cookies at mint time', () => {
    const p = base();
    expect(p.cookies['sessionid']).toBe('keep-me');
    expect(p.cookies['cf_clearance']).toBeUndefined();
  });

  it('mints a new identity when only the EXIT changes', () => {
    // The original design rebuilt only on transport changes, which meant an exit
    // rotation replayed the same fingerprint from a new address — a stronger signal
    // than not rotating at all.
    const a = base();
    const b = rotate(a, { exit: { id: 'e1', url: 'socks5://b', region: 'JP' } });
    expect(b.id).not.toBe(a.id);
    expect(b.exit.id).toBe('e1');
    expect(b.declared.timezone).toBe('Asia/Tokyo');
  });

  it('carries ordinary cookies across an exit change but never clearance', () => {
    const a = base();
    a.cookies['cf_clearance'] = 'obtained-at-e0';
    const b = rotate(a, { exit: { id: 'e1', url: 'socks5://b', region: 'TW' } });
    expect(b.cookies['sessionid']).toBe('keep-me');
    expect(b.cookies['cf_clearance']).toBeUndefined();
  });

  it('empties the jar entirely when crossing to another transport stage', () => {
    // The browser picks its own UA, so nothing declared survives and a carried jar
    // would be replayed under an identity we did not choose.
    const a = base();
    const b = rotate(a, { crossTransport: true });
    expect(Object.keys(b.cookies)).toHaveLength(0);
  });
});

describe('ExitPool', () => {
  it('reports the degenerate single-exit case, which the matrix depends on', () => {
    // With one exit the identity axis is one cell wide; the caller must record that
    // rather than pretend a two-dimensional matrix is operating.
    const solo = new ExitPool();
    expect(solo.size()).toBe(1);
    expect(solo.degenerate()).toBe(true);
    expect(new ExitPool(['socks5://a', 'socks5://b']).degenerate()).toBe(false);
  });

  it('defaults to a direct exit when no proxies are configured', () => {
    expect(new ExitPool().best('x.test').url).toBeNull();
  });

  it('prefers the least-failed exit for a host', () => {
    const p = new ExitPool(['socks5://a', 'socks5://b']);
    p.markBlocked('x.test', 'e0');
    expect(p.best('x.test').id).toBe('e1');
  });

  it('keeps failure counts per host, not globally', () => {
    const p = new ExitPool(['socks5://a', 'socks5://b']);
    p.markBlocked('x.test', 'e0');
    expect(p.best('other.test').id).toBe('e0');
  });

  it('clears a failure count on success', () => {
    const p = new ExitPool(['socks5://a', 'socks5://b']);
    p.markBlocked('x.test', 'e0');
    p.markOk('x.test', 'e0');
    expect(p.best('x.test').id).toBe('e0');
  });

  it('walks unused exits and reports exhaustion', () => {
    const p = new ExitPool(['socks5://a', 'socks5://b']);
    const used = new Set<string>();
    const first = p.next('x.test', used)!;
    used.add(first.id);
    const second = p.next('x.test', used)!;
    used.add(second.id);
    expect(second.id).not.toBe(first.id);
    expect(p.next('x.test', used)).toBeNull();
  });

  it('carries the declared region through to the exit identity', () => {
    const p = new ExitPool([{ url: 'socks5://a', region: 'JP' }]);
    expect(p.best('x.test').region).toBe('JP');
  });
});

describe('pathClass / exitClass', () => {
  it('separates search endpoints from articles', () => {
    // A site search is usually throttled far harder than an article page, so they
    // must not share a remembered verdict.
    expect(pathClass('https://x.test/search?q=a')).toBe('search');
    expect(pathClass('https://x.test/2020/08/20/post.html')).toBe('article');
    expect(pathClass('https://x.test/')).toBe('root');
    expect(pathClass('https://x.test/api/v1/thing')).toBe('api');
    expect(pathClass('https://x.test/login')).toBe('auth');
    expect(pathClass('not a url')).toBe('unknown');
  });

  it('buckets exits so the memory survives pool reordering', () => {
    expect(exitClass('e0', false)).toBe('direct');
    expect(exitClass('e0', true)).toBe('proxy:e0');
  });

  it('orders stages by cost', () => {
    expect(stageRank('http')).toBeLessThan(stageRank('browser'));
    expect(stageRank('browser')).toBeLessThan(stageRank('stealth'));
    expect(STAGE_ORDER).toEqual(['http', 'browser', 'stealth']);
  });
});

describe('LadderMemory', () => {
  it('starts at the cheapest stage with no memory', async () => {
    const m = new LadderMemory(dir);
    const a = await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 1);
    expect(a).toMatchObject({ stage: 'http', reason: 'no_memory', rememberedStage: null });
  });

  it('requires repeated confirmation before trusting an expensive stage', async () => {
    // One transient WAF misfire must not pin a host to the expensive path.
    const m = new LadderMemory(dir);
    await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    const once = await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 1);
    expect(once.stage).toBe('http');
    expect(once.rememberedStage).toBe('browser');

    for (let i = 1; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    }
    const now = await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 1);
    expect(now).toMatchObject({ stage: 'browser', reason: 'remembered' });
  });

  it('CLAMPS a remembered stage to what the invocation permits', async () => {
    // Honouring a remembered stealth stage on a call that did not authorise it would
    // route around the gate entirely.
    const m = new LadderMemory(dir);
    for (let i = 0; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'stealth', ok: true });
    }
    const advice = await m.startStage('x.test', 'https://x.test/a', 'direct', 'browser', 1);
    expect(advice).toMatchObject({ stage: 'browser', reason: 'clamped', clamped: true, rememberedStage: 'stealth' });
  });

  it('demotes immediately when a cheaper stage works again', async () => {
    // Staying expensive is the costly error, so a cheap success does not have to earn
    // confirmations the way a promotion does.
    const m = new LadderMemory(dir);
    for (let i = 0; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    }
    await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'http', ok: true });
    const advice = await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 1);
    expect(advice.stage).toBe('http');
  });

  it('probes the cheap stage periodically so a recovered site stops costing us', async () => {
    const m = new LadderMemory(dir);
    for (let i = 0; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    }
    const probing = await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 0);
    expect(probing).toMatchObject({ stage: 'http', reason: 'probe', rememberedStage: 'browser' });
  });

  it('does not promote on a failure', async () => {
    const m = new LadderMemory(dir);
    await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'stealth', ok: false, reason: 'cf_challenge' });
    // `/a` is one level deep, so its class is `root` rather than `article`.
    const e = await m.get('x.test', pathClass('https://x.test/a'), 'direct');
    expect(e?.bestStage).toBe('http');
    expect(e?.lastFailureReason).toBe('cf_challenge');
  });

  it('keys separately per path class and exit class', async () => {
    const m = new LadderMemory(dir);
    for (let i = 0; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a/b', 'direct', { stage: 'browser', ok: true });
    }
    // Same host, different path class -> independent verdict.
    expect((await m.startStage('x.test', 'https://x.test/search?q=1', 'direct', 'stealth', 1)).stage).toBe('http');
    // Same host and path class, different exit -> independent verdict.
    expect((await m.startStage('x.test', 'https://x.test/a/b', 'proxy:e1', 'stealth', 1)).stage).toBe('http');
  });

  it('expires entries so a stale verdict cannot pin a host forever', async () => {
    // Negative ttl, not 0-plus-sleep: the sleep version sat on the second boundary and
    // flaked under load.
    const m = new LadderMemory(dir, -1);
    for (let i = 0; i < PROMOTE_AFTER; i++) {
      await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    }
    expect(await m.get('x.test', pathClass('https://x.test/a'), 'direct')).toBeNull();
    expect((await m.startStage('x.test', 'https://x.test/a', 'direct', 'stealth', 1)).reason).toBe('no_memory');
  });

  it('gc drops expired entries', async () => {
    const m = new LadderMemory(dir, -1);
    await m.record('x.test', 'https://x.test/a', 'direct', { stage: 'browser', ok: true });
    expect((await m.gc()).removed).toBe(1);
  });
});
