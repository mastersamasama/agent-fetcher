/**
 * Human-handoff rules.
 *
 * by design: `waitForGate` is exercised against a FAKE page and context rather than a
 * real browser. What needs proving is the decision logic — that a mid-redirect blank
 * frame cannot be mistaken for success, that a clearance cookie short-circuits, that a
 * closed window is not reported as a login — and each of those is a specific sequence of
 * page states. A real browser can be asked to produce a login page; it cannot be asked to
 * produce "blank for exactly one poll, then gated again", which is the case that actually
 * bit. The Camoufox/Chrome integration is covered by the spike scripts instead.
 */
import { describe, it, expect } from 'vitest';
import {
  waitForGate,
  captureState,
  shouldHandOff,
  restoreOrigins,
  POLL_MS,
  STABLE_POLLS,
} from '../acquire/handoff.js';
import { classify } from '../acquire/detect.js';
import type { BrowserContext, Page } from 'patchright';

const LOGIN_PAGE = '<html><body><form action="/login"><input type="password" name="p"></form></body></html>';
const ARTICLE = `<html><body><article>${'Real body text. '.repeat(200)}</article></body></html>`;
const BLANK = '<html><body></body></html>';

/** A page whose content() walks a scripted sequence, holding on the last entry. */
function fakePage(sequence: string[], url = 'https://site.test/x'): Page {
  let i = 0;
  const handlers: Record<string, Array<() => void>> = {};
  return {
    content: async () => sequence[Math.min(i++, sequence.length - 1)] ?? BLANK,
    url: () => url,
    once: (ev: string, fn: () => void) => {
      (handlers[ev] ??= []).push(fn);
    },
    evaluate: async () => [],
    __fire: (ev: string) => (handlers[ev] ?? []).forEach((f) => f()),
  } as unknown as Page;
}

function fakeCtx(cookieSets: Array<Array<{ name: string; value: string }>>): BrowserContext {
  let i = 0;
  const handlers: Record<string, Array<() => void>> = {};
  return {
    cookies: async () => {
      const set = cookieSets[Math.min(i++, cookieSets.length - 1)] ?? [];
      return set.map((c) => ({ ...c, domain: 'site.test', path: '/' }));
    },
    once: (ev: string, fn: () => void) => {
      (handlers[ev] ??= []).push(fn);
    },
    __fire: (ev: string) => (handlers[ev] ?? []).forEach((f) => f()),
  } as unknown as BrowserContext;
}

describe('waitForGate — completion detection', () => {
  it('never spends a human on a page that is not gated', async () => {
    const out = await waitForGate(fakeCtx([[]]), fakePage([ARTICLE]), { timeoutMs: 5000 });
    expect(out.reason).toBe('no_gate_present');
    expect(out.gate).toBeNull();
    // The critical property: it returned without polling at all.
    expect(out.polls).toBe(0);
  });

  it('detects a completed sign-in with no action from the person', async () => {
    const out = await waitForGate(fakeCtx([[]]), fakePage([LOGIN_PAGE, ARTICLE, ARTICLE, ARTICLE]), {
      timeoutMs: 5000,
    });
    expect(out.cleared).toBe(true);
    expect(out.gate).toBe('auth');
    expect(out.reason).toBe('auto_detected');
  });

  it('is not fooled by a blank interim page mid-redirect', async () => {
    // THE regression this guards: a login POST leaves the browser on a blank document
    // that matches no gate. One clean sample is indistinguishable from success, so with
    // STABLE_POLLS=1 this sequence would report a login that never happened.
    const out = await waitForGate(
      fakeCtx([[]]),
      fakePage([LOGIN_PAGE, BLANK, LOGIN_PAGE, LOGIN_PAGE, LOGIN_PAGE, LOGIN_PAGE]),
      { timeoutMs: POLL_MS * 5 },
    );
    expect(out.cleared).toBe(false);
    expect(out.reason).toBe('timeout');
  });

  it('requires the clean polls to be CONSECUTIVE, not merely counted', async () => {
    expect(STABLE_POLLS).toBeGreaterThan(1);
    // Alternating gated/clean must never accumulate to success.
    const seq = [LOGIN_PAGE, BLANK, LOGIN_PAGE, BLANK, LOGIN_PAGE, BLANK, LOGIN_PAGE];
    const out = await waitForGate(fakeCtx([[]]), fakePage(seq), { timeoutMs: POLL_MS * 6 });
    expect(out.cleared).toBe(false);
  });

  it('takes a clearance cookie as decisive without waiting for the body', async () => {
    // The captcha case: the challenge clears, cf_clearance appears, and the body may not
    // have navigated yet. Waiting for stable clean polls here would burn seconds.
    const ctx = fakeCtx([[], [{ name: 'cf_clearance', value: 'abc' }]]);
    const page = fakePage([
      '<html><body><div class="cf-turnstile"></div><script src="/cdn-cgi/challenge-platform/x"></script></body></html>',
    ]);
    const out = await waitForGate(ctx, page, { timeoutMs: 5000 });
    expect(out.cleared).toBe(true);
    expect(out.reason).toBe('clearance_cookie');
    expect(out.gate).toBe('challenge');
  });

  it('does not treat __cf_bm as clearance', async () => {
    // __cf_bm is set on ordinary traffic, so accepting it would report success while the
    // challenge is still on screen.
    const ctx = fakeCtx([[], [{ name: '__cf_bm', value: 'x' }]]);
    const page = fakePage(['<html><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>']);
    const out = await waitForGate(ctx, page, { timeoutMs: POLL_MS * 3 });
    expect(out.cleared).toBe(false);
  });

  it('reports a closed window as a closed window, not as a login', async () => {
    const page = fakePage([LOGIN_PAGE]);
    const out = waitForGate(fakeCtx([[]]), page, { timeoutMs: 5000 });
    setTimeout(() => (page as unknown as { __fire: (e: string) => void }).__fire('close'), POLL_MS / 2);
    const res = await out;
    expect(res.cleared).toBe(false);
    expect(res.reason).toBe('window_closed');
  });

  it('gives up on the deadline rather than holding the terminal forever', async () => {
    const out = await waitForGate(fakeCtx([[]]), fakePage([LOGIN_PAGE]), { timeoutMs: POLL_MS * 2 });
    expect(out.reason).toBe('timeout');
    expect(out.cleared).toBe(false);
  });
});

describe('shouldHandOff — rule 1, never ask while an automated option is left', () => {
  const base = {
    stagesTried: [] as string[],
    untriedExits: 0,
    storedSessionExists: false,
    storedSessionWorked: false,
  };
  const gated = classify({
    status: 200,
    headers: {},
    rawHtml: LOGIN_PAGE,
    extractedText: '',
    declaredWordCount: null,
    extractedWordCount: null,
    isAccessibleForFree: null,
  });

  it('refuses on a page that is not gated', () => {
    const ok = classify({
      status: 200,
      headers: {},
      rawHtml: ARTICLE,
      extractedText: 'A'.repeat(3000) + '.',
      declaredWordCount: null,
      extractedWordCount: null,
      isAccessibleForFree: null,
    });
    expect(shouldHandOff({ ...base, classification: ok }).handOff).toBe(false);
  });

  it('prefers applying a session that already exists over asking for a new login', () => {
    const d = shouldHandOff({ ...base, classification: gated, storedSessionExists: true });
    expect(d.handOff).toBe(false);
    expect(d.tryInstead).toContain('--session');
  });

  it('prefers another exit over a person when a challenge has exits left', () => {
    const ch = classify({
      status: 200,
      headers: {},
      rawHtml: '<html><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>',
      extractedText: '',
      declaredWordCount: null,
      extractedWordCount: null,
      isAccessibleForFree: null,
    });
    const d = shouldHandOff({ ...base, classification: ch, untriedExits: 3 });
    expect(d.handOff).toBe(false);
    expect(d.tryInstead).toContain('exit');
  });

  it('prefers the browser stage over a person', () => {
    const d = shouldHandOff({ ...base, classification: gated });
    expect(d.handOff).toBe(false);
    expect(d.tryInstead).toBe('escalate to browser');
  });

  it('asks only once every automated option is spent, and says what was tried', () => {
    const d = shouldHandOff({
      ...base,
      classification: gated,
      stagesTried: ['http', 'session', 'browser'],
      storedSessionExists: true,
      storedSessionWorked: false,
    });
    expect(d.handOff).toBe(true);
    expect(d.reason).toContain('browser');
    expect(d.tryInstead).toBeNull();
  });

  it('still wants the stealth stage first for a challenge, but not for a login', () => {
    const ch = classify({
      status: 200,
      headers: {},
      rawHtml: '<html><body><script src="/cdn-cgi/challenge-platform/x"></script></body></html>',
      extractedText: '',
      declaredWordCount: null,
      extractedWordCount: null,
      isAccessibleForFree: null,
    });
    // A login wall is not a fingerprint problem, so stealth is not on its path.
    expect(shouldHandOff({ ...base, classification: ch, stagesTried: ['http', 'browser'] }).tryInstead).toBe(
      'escalate to stealth',
    );
    expect(shouldHandOff({ ...base, classification: gated, stagesTried: ['http', 'browser'] }).handOff).toBe(true);
  });
});

describe('captureState — what carries the login forward', () => {
  it('captures localStorage alongside cookies, keyed to the page origin', async () => {
    const ctx = fakeCtx([[{ name: 'sid', value: '1' }]]);
    const page = {
      url: () => 'https://app.test/dashboard?q=1',
      evaluate: async () => [{ name: 'token', value: 'jwt-abc' }],
    } as unknown as Page;
    const state = await captureState(ctx, page);
    expect(state.cookies).toHaveLength(1);
    expect(state.origins).toHaveLength(1);
    // The origin, not the full URL — that is what localStorage is scoped to.
    expect(state.origins[0]!.origin).toBe('https://app.test');
    expect(state.origins[0]!.localStorage[0]!.value).toBe('jwt-abc');
  });

  it('still returns cookies when the page can no longer be read', async () => {
    const ctx = fakeCtx([[{ name: 'sid', value: '1' }]]);
    const page = {
      url: () => 'https://app.test/',
      evaluate: async () => {
        throw new Error('Target closed');
      },
    } as unknown as Page;
    const state = await captureState(ctx, page);
    expect(state.cookies).toHaveLength(1);
    expect(state.origins).toHaveLength(0);
  });

  it('refuses to write one origin’s storage while sitting on another', async () => {
    // Cross-origin storage writes are both refused by the browser and semantically wrong;
    // skipping is reported as zero restored rather than swallowed as success.
    const page = { url: () => 'https://other.test/', evaluate: async () => undefined } as unknown as Page;
    const n = await restoreOrigins(page, [{ origin: 'https://app.test', localStorage: [{ name: 'a', value: 'b' }] }]);
    expect(n).toBe(0);
  });

  it('restores storage when the origin matches', async () => {
    let written = 0;
    const page = {
      url: () => 'https://app.test/x',
      evaluate: async (_fn: unknown, items: Array<{ name: string; value: string }>) => {
        written = items.length;
      },
    } as unknown as Page;
    const n = await restoreOrigins(page, [
      { origin: 'https://app.test', localStorage: [{ name: 'a', value: 'b' }, { name: 'c', value: 'd' }] },
    ]);
    expect(n).toBe(2);
    expect(written).toBe(2);
  });
});

describe('establish_session — the mode af login actually uses', () => {
  /** A context whose cookie list walks a scripted sequence, with httpOnly preserved. */
  function cookieCtx(sets: Array<Array<{ name: string; httpOnly?: boolean }>>): BrowserContext {
    let i = 0;
    const handlers: Record<string, Array<() => void>> = {};
    return {
      cookies: async () => {
        const set = sets[Math.min(i++, sets.length - 1)] ?? [];
        return set.map((c) => ({ value: 'v', domain: '.site.test', path: '/', ...c }));
      },
      once: (ev: string, fn: () => void) => {
        (handlers[ev] ??= []).push(fn);
      },
    } as unknown as BrowserContext;
  }

  const ANON = [
    { name: 'buvid3', httpOnly: false },
    { name: 'b_nut', httpOnly: false },
    { name: '_uuid', httpOnly: false },
    { name: 'sid', httpOnly: false },
  ];

  it('does NOT call bilibili’s anonymous cookies a sign-in', async () => {
    // THE regression, twice over. These four are exactly what a real bilibili session held
    // after 43 seconds of NOT logging in, and `sid` matched a case-insensitive `SID` in the
    // old name list. The stored session then failed with 账号未登录 somewhere else.
    const ctx = cookieCtx([[], ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON,
      ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON, ANON]);
    const page = fakePage([ARTICLE]);
    const out = await waitForGate(ctx, page, { timeoutMs: 13_000, mode: 'establish_session' });
    expect(out.cleared).toBe(false);
    expect(out.reason).toBe('timeout');
  }, 20_000);

  it('DOES accept a new httpOnly cookie, which is what a credential looks like', async () => {
    // A server sets a session cookie httpOnly precisely so a script cannot read it; a
    // tracking cookie has to be readable to do its job. That is the whole discriminator.
    const withLogin = [...ANON, { name: 'SESSDATA', httpOnly: true }];
    const sets = [[], ...Array(30).fill(ANON)];
    // The credential appears well after the time floor.
    for (let i = 18; i < sets.length; i += 1) sets[i] = withLogin;
    const out = await waitForGate(cookieCtx(sets), fakePage([ARTICLE]), {
      timeoutMs: 25_000,
      mode: 'establish_session',
    });
    expect(out.cleared).toBe(true);
    expect(out.reason).toBe('identity_cookies');
  }, 30_000);

  it('refuses to accept anything before the time floor', async () => {
    // Nobody scans a QR code in two seconds; a page setting its own cookies takes one.
    const instant = [...ANON, { name: 'SESSDATA', httpOnly: true }];
    const out = await waitForGate(cookieCtx([[], instant]), fakePage([ARTICLE]), {
      timeoutMs: 4000,
      mode: 'establish_session',
    });
    expect(out.cleared).toBe(false);
  }, 12_000);
});
