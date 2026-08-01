/**
 * Human handoff: the one place a person is asked to do something, and the rules that
 * keep that from happening more often, or for longer, than it has to.
 *
 * THE THREE RULES, in priority order.
 *
 * 1. NEVER ask when there is a fallback. A handoff costs a human's attention, which is
 *    the most expensive resource this tool spends — orders of magnitude above a retry, a
 *    proxy rotation, or even a 120-second stealth attempt. `shouldHandOff` therefore
 *    refuses while any automated option is left, and names the one it would try instead.
 *
 * 2. ONE action, then done. The person logs in, or clears the challenge. That is all.
 *    They do not close the window, switch back to the terminal, or press a key to say
 *    they finished — `waitForGate` watches the page and decides for itself. The measured
 *    failure mode of the previous design was precisely this: a human who signed in and
 *    walked away left af idling for its entire remaining budget, because the only
 *    completion signal was the window closing.
 *
 * 3. Capture EVERYTHING, so it is asked once. See captureState — cookies alone lose an
 *    SPA login, because the token lives in localStorage.
 *
 * WHY POLLING, since a status source had to be chosen:
 *
 * We own the browser context, so a poll is a local CDP round trip against a page in our
 * own process tree — no network request, no rate-limit exposure, no bot signal, roughly
 * a millisecond. At 600ms that is free, and it detects completion within one interval of
 * the human's last click.
 *
 * The alternatives were considered and are worse HERE, which is not the same as worse in
 * general:
 *  - CDP events (cookie-added, response-received) avoid the interval, but no single
 *    event means "the human is done". Every candidate event still has to be followed by
 *    evaluating this same predicate, so it is the identical check on a different clock,
 *    with an extra subscription to leak.
 *  - Asking the person to signal is the cheapest to implement and the most expensive to
 *    use, and it is the specific thing rule 2 exists to remove.
 * Polling wins because the thing being polled is local. If it were a network fetch the
 * answer would flip, and that is the reasoning to re-run if this ever moves.
 */
import type { BrowserContext, Page } from 'patchright';
import { classify, type Classification } from './detect.js';

/** Local CDP round trip. Fast enough that the human never waits on the interval. */
export const POLL_MS = 600;

/**
 * Consecutive clean polls before the gate is called cleared.
 *
 * by design: greater than one. A login POST leaves the browser mid-redirect, where the
 * document is briefly a blank interim page that matches no gate — indistinguishable from
 * success on a single sample. Two clean polls 600ms apart cost 0.6s and remove it.
 */
export const STABLE_POLLS = 2;

/**
 * Cookies that mean a gate was passed rather than that a user is known.
 *
 * by design: these are the CLEARANCE tokens, kept separate from session cookies because
 * they are what proves a challenge was solved. `__cf_bm` is deliberately absent: it is a
 * bot-management cookie set on ordinary traffic too, so treating it as clearance would
 * report success on a page that is still a challenge.
 */
const CLEARANCE_COOKIES = /^(cf_clearance|_abck|bm_sz|incap_ses_|visid_incap_|reese84|datadome)/i;

/**
 * THE signal: a new cookie the page's own JavaScript cannot read.
 *
 * WHY httpOnly IS THE RIGHT TEST, and it was found by looking at real data. A bilibili
 * session captured after 43 seconds held twelve cookies — buvid3, b_nut, _uuid, buvid_fp,
 * bili_ticket, b_lsid, sid and friends — and EVERY ONE of them was `httpOnly=false`. They
 * are tracking and preference cookies, which have to be JS-readable to do their job. A
 * login credential is the opposite: servers set session cookies httpOnly precisely so a
 * script cannot steal them.
 *
 * So "a new httpOnly cookie appeared" separates the two classes without naming a single
 * site, which is what a per-site table could never do.
 */
function isCredentialShaped(c: { name: string; httpOnly?: boolean }): boolean {
  return c.httpOnly === true || IDENTITY_COOKIE_NAMES.test(c.name);
}

/**
 * Known credential cookie names — a supplement to the httpOnly test, never a substitute.
 *
 * by design: CASE-SENSITIVE, and that is not a detail. The previous version carried `SID`
 * with an `/i` flag, which matched bilibili's anonymous `sid` and reported a signed-in
 * session 43 seconds into a login that never completed. The stored session then failed with
 * `账号未登录` somewhere else entirely, which is the expensive kind of wrong.
 *
 * by design: no bare `SID`, `sid` or `session`. Anything short enough to collide with an
 * ordinary cookie name is not evidence of anything.
 */
const IDENTITY_COOKIE_NAMES =
  /^(SESSDATA|bili_jct|DedeUserID|LOGIN_INFO|SAPISID|__Secure-\d*PSID|sessionid|auth_token|li_at|access_token)$/;

/**
 * How many new CREDENTIAL-SHAPED cookies constitute "they signed in".
 *
 * by design: ONE is enough now, because the test is no longer "some cookies appeared" but
 * "a cookie the page cannot read appeared". A site does not hand out httpOnly cookies for
 * a theme preference. The earlier count-based threshold was working around a signal that
 * could not tell credentials from tracking; with a signal that can, counting adds nothing
 * and only delays a real login.
 */
const IDENTITY_COOKIE_BATCH = 1;

/**
 * How long the page is left alone before the cookie baseline is taken.
 *
 * WHY: measured on bilibili — the baseline was captured the instant `goto` resolved, and
 * the site then wrote `buvid3`, `b_nut` and `_uuid` asynchronously a second later. Three
 * new cookies, threshold met, window closed after TWO SECONDS while the person was still
 * looking at a QR code. The stored session came back `"code":-101,"账号未登录"`.
 *
 * Letting the page finish setting its own anonymous cookies puts them in the baseline,
 * where they belong.
 */
const BASELINE_SETTLE_MS = 3000;

/**
 * Nothing counts as a completed sign-in before this.
 *
 * by design: a floor on TIME, which is the one thing no page-load noise can fake. Scanning
 * a QR code, typing a password or approving a 2FA prompt all take longer than this; nothing
 * a site does to itself on load does. It costs a fast login a few seconds of waiting and
 * removes an entire class of false positive — a trade worth making, because the false
 * positive silently stores an anonymous session that then fails much later, somewhere else.
 */
const MIN_SIGNIN_MS = 8000;

export type GateKind = 'auth' | 'challenge';

export interface HandoffOutcome {
  /** Which gate was standing when we started, or null if none was. */
  gate: GateKind | null;
  cleared: boolean;
  /** How we learned it finished — the honest provenance of `cleared`. */
  reason:
    | 'auto_detected'
    | 'clearance_cookie'
    | 'identity_cookies'
    | 'window_closed'
    | 'timeout'
    | 'no_gate_present';
  elapsedMs: number;
  polls: number;
}

/**
 * What `waitForGate` is waiting for.
 *
 * `clear_gate` — a gate is standing and only its removal counts. Used by the acquisition
 *   ladder, where the question really is "is the page readable yet".
 * `establish_session` — used by `af login`, where the question is "did a person finish".
 *   It watches for a gate clearing AND for a credential cookie appearing, and takes
 *   whichever happens first.
 *
 * WHY `establish_session` WATCHES BOTH, which cost two failed logins to learn. The first
 * version picked one signal by classifying the page up front: a gate meant "wait for it to
 * clear", no gate meant "wait for cookies". Both halves of that guess are wrong.
 *
 *   Guessing "no gate" on a site that has one: bilibili and YouTube serve their pages to
 *   anonymous callers and gate only the good parts, so the old code returned
 *   `no_gate_present` instantly and stored anonymous cookies while the person was still
 *   looking at a QR code.
 *
 *   Guessing "gate" on a site whose gate never clears: bilibili's home page carries a login
 *   modal in its DOM permanently. Classified as a gate, the wait sat for the full 900
 *   seconds — through a login that HAD completed and written SESSDATA — because it was
 *   watching the wrong thing and the thing it watched could never change.
 *
 * A person clearing a login wall also receives credential cookies, so the two signals are
 * not alternatives and choosing between them was never necessary.
 */
export type WaitMode = 'clear_gate' | 'establish_session';

/** The gate a live page is presenting, or null. Exported so `af login` can pick its mode. */
export async function classifyLiveGate(page: Page): Promise<GateKind | null> {
  return gateOf(await classifyLive(page));
}

function gateOf(c: Classification): GateKind | null {
  if (c.kind === 'challenge') return 'challenge';
  if (c.kind === 'auth_required') return 'auth';
  return null;
}

/** Classify what a live page currently is, using the same rules as a fetched page. */
async function classifyLive(page: Page): Promise<Classification> {
  const html = await page.content().catch(() => '');
  // Live pages have no status code to consult, so 200 is asserted and the body decides.
  // That is the honest reading: we are looking at what the browser rendered.
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return classify({
    status: 200,
    headers: {},
    rawHtml: html,
    extractedText: text,
    declaredWordCount: null,
    extractedWordCount: null,
    isAccessibleForFree: null,
  });
}

/**
 * Wait for a person to clear whatever is blocking the page.
 *
 * Returns as soon as the page stops presenting the gate. Three exits: auto-detected
 * (the fast path, needing nothing from the human beyond the act itself), the window
 * being closed (an explicit "I am done" or "I give up"), and the deadline.
 */
export async function waitForGate(
  ctx: BrowserContext,
  page: Page,
  opts: { timeoutMs: number; mode?: WaitMode; onProgress?: (msg: string) => void },
): Promise<HandoffOutcome> {
  const started = Date.now();
  const mode = opts.mode ?? 'clear_gate';
  let polls = 0;

  const cookieNames = async (): Promise<Set<string>> =>
    new Set((await ctx.cookies().catch(() => [])).map((c) => c.name));
  const before = await cookieNames();

  const initial = await classifyLive(page);
  const gate = gateOf(initial);
  if (!gate && mode === 'clear_gate') {
    // Nothing was blocking. Rule 1: do not spend a human on a page that already works.
    return { gate: null, cleared: true, reason: 'no_gate_present', elapsedMs: Date.now() - started, polls };
  }

  if (mode === 'establish_session') {
    // The gate, if any, is passed through so this can watch BOTH signals — see WaitMode.
    return waitForSignIn(ctx, page, gate, { timeoutMs: opts.timeoutMs, onProgress: opts.onProgress }, started);
  }

  let closed = false;
  ctx.once('close', () => (closed = true));
  page.once('close', () => (closed = true));

  let clean = 0;
  while (Date.now() - started < opts.timeoutMs) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (closed) {
      return { gate, cleared: false, reason: 'window_closed', elapsedMs: Date.now() - started, polls };
    }
    polls += 1;

    // A clearance cookie is decisive on its own: it is issued only once the challenge
    // has actually been passed, so there is no reason to wait for the body to settle.
    const now = await cookieNames();
    for (const n of now) {
      if (!before.has(n) && CLEARANCE_COOKIES.test(n)) {
        return { gate, cleared: true, reason: 'clearance_cookie', elapsedMs: Date.now() - started, polls };
      }
    }

    const live = await classifyLive(page).catch(() => null);
    if (!live) continue; // mid-navigation; the page will be there next tick
    if (gateOf(live) === null) {
      clean += 1;
      if (clean >= STABLE_POLLS) {
        return { gate, cleared: true, reason: 'auto_detected', elapsedMs: Date.now() - started, polls };
      }
    } else {
      // Still gated. Reset, so a flicker mid-redirect cannot accumulate toward success.
      clean = 0;
    }

    if (polls % 25 === 0) {
      opts.onProgress?.(`still waiting on ${gate} (${Math.round((Date.now() - started) / 1000)}s)`);
    }
  }
  return { gate, cleared: false, reason: 'timeout', elapsedMs: Date.now() - started, polls };
}

/**
 * Wait for a person to SIGN IN to a page that was never blocking them.
 *
 * by design: the signal is a batch of new cookies that then STOPS changing. A login writes
 * several cookies at once and then settles; requiring the settle is what stops the window
 * closing mid-redirect, while the site is still handing out the second half of the session.
 *
 * by design: the deadline is NOT a failure here. Someone may have signed in through a phone
 * app scan, a passkey prompt or a slow 2FA, in a way that produced fewer cookies than the
 * batch threshold — so on timeout the state is captured anyway and the reason says how it
 * ended. Discarding a real session because the heuristic did not fire would be the worse
 * error by far.
 */
async function waitForSignIn(
  ctx: BrowserContext,
  page: Page,
  gate: GateKind | null,
  opts: { timeoutMs: number; onProgress?: (msg: string) => void },
  started: number,
): Promise<HandoffOutcome> {
  let polls = 0;
  let closed = false;
  ctx.once('close', () => (closed = true));
  page.once('close', () => (closed = true));

  // The baseline is taken LATE, after the page has finished writing its own anonymous
  // cookies — see BASELINE_SETTLE_MS for the two-second false positive this removes.
  await new Promise((r) => setTimeout(r, BASELINE_SETTLE_MS));
  if (closed) {
    return { gate: null, cleared: false, reason: 'window_closed', elapsedMs: Date.now() - started, polls };
  }
  const before = await cookieNamesOf(ctx);
  opts.onProgress?.(`ready — sign in when you like (${before.size} anonymous cookies ignored)`);

  let sawBatch = false;
  let stable = 0;
  let gateClean = 0;
  let lastCount = before.size;

  while (Date.now() - started < opts.timeoutMs) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (closed) {
      // An explicit "I am done", and a SUCCESS if anything was seen — closing the window
      // after signing in is the normal way a person ends this.
      return { gate, cleared: sawBatch, reason: 'window_closed', elapsedMs: Date.now() - started, polls };
    }
    polls += 1;

    const all = await ctx.cookies().catch(() => []);
    const now = new Set(all.map((c) => c.name));
    // Only cookies the page's own scripts cannot read count. See isCredentialShaped.
    const freshCredentials = all.filter((c) => !before.has(c.name) && isCredentialShaped(c));
    // The time floor still applies. It is the one thing no page-load artefact can fake, and
    // it costs a real login a few seconds against removing a whole class of false positive.
    const longEnough = Date.now() - started >= MIN_SIGNIN_MS;

    if (!sawBatch && longEnough && freshCredentials.length >= IDENTITY_COOKIE_BATCH) {
      sawBatch = true;
      opts.onProgress?.(
        `signed in (${freshCredentials.length} credential cookie(s): ${freshCredentials.map((c) => c.name).join(', ')}) — letting the session settle`,
      );
    }
    if (sawBatch) {
      if (now.size === lastCount) {
        stable += 1;
        if (stable >= STABLE_POLLS) {
          return { gate, cleared: true, reason: 'identity_cookies', elapsedMs: Date.now() - started, polls };
        }
      } else {
        stable = 0;
      }
    }
    lastCount = now.size;

    // The OTHER signal, watched in parallel rather than instead: a gate that was standing
    // when this began and is now gone means the person got through it, whatever cookies
    // that did or did not involve.
    if (gate && longEnough) {
      const live = await classifyLive(page).catch(() => null);
      if (live && gateOf(live) === null) {
        gateClean += 1;
        if (gateClean >= STABLE_POLLS) {
          return { gate, cleared: true, reason: 'auto_detected', elapsedMs: Date.now() - started, polls };
        }
      } else {
        gateClean = 0;
      }
    }

    if (polls % 20 === 0) {
      opts.onProgress?.(
        `still waiting (${Math.round((Date.now() - started) / 1000)}s) — sign in, or close the window when done`,
      );
    }
  }
  // Captured regardless: see the header.
  return { gate, cleared: sawBatch, reason: 'timeout', elapsedMs: Date.now() - started, polls };
}

async function cookieNamesOf(ctx: BrowserContext): Promise<Set<string>> {
  return new Set((await ctx.cookies().catch(() => [])).map((c) => c.name));
}

export interface CapturedState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
  }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

/**
 * Snapshot everything that carries the login forward.
 *
 * WHY localStorage IS INCLUDED — this was a real hole, not a precaution. Cookies were
 * the only thing captured, and two things follow from that. A site holding its token in
 * localStorage (any SPA using bearer tokens) had its login reported as saved and
 * silently lost. And `af login` writes to its own profile directory while the browser
 * stage reads a numbered one, so nothing on disk bridges them either — the vault is the
 * only channel between the two, and it was carrying half the state.
 *
 * by design: localStorage is read for the CURRENT origin only, via the page. Playwright's
 * storageState() would sweep every origin in the profile, which for a persistent profile
 * means unrelated sites the human happened to visit. Narrow is correct here: the vault
 * holds password-equivalent material and injects per host.
 */
export async function captureState(ctx: BrowserContext, page: Page): Promise<CapturedState> {
  const raw = await ctx.cookies().catch(() => []);
  const cookies = raw.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    ...(typeof c.expires === 'number' ? { expires: c.expires } : {}),
    ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
    ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
  }));

  const origins: CapturedState['origins'] = [];
  try {
    // The origin is read on THIS side from page.url(), not inside the page: this file is
    // compiled against Node's lib, which has no DOM globals.
    const origin = new URL(page.url()).origin;
    const items = await page.evaluate(() => {
      const store = (globalThis as unknown as { localStorage: Storage }).localStorage;
      const out: Array<{ name: string; value: string }> = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (k !== null) out.push({ name: k, value: store.getItem(k) ?? '' });
      }
      return out;
    });
    if (items.length > 0) origins.push({ origin, localStorage: items });
  } catch {
    // A closed or cross-origin-restricted page yields nothing; cookies still stand.
  }
  return { cookies, origins };
}

/** Put a captured localStorage back, so a browser-stage fetch is logged in too. */
export async function restoreOrigins(page: Page, origins: CapturedState['origins']): Promise<number> {
  let restored = 0;
  for (const o of origins) {
    try {
      const url = new URL(page.url());
      // Writing one origin's storage while sitting on another is both refused by the
      // browser and wrong, so it is skipped rather than attempted.
      if (url.origin !== o.origin) continue;
      await page.evaluate((items: Array<{ name: string; value: string }>) => {
        const store = (globalThis as unknown as { localStorage: Storage }).localStorage;
        for (const it of items) store.setItem(it.name, it.value);
      }, o.localStorage);
      restored += o.localStorage.length;
    } catch {
      /* storage disabled for this origin */
    }
  }
  return restored;
}

export interface HandoffDecision {
  handOff: boolean;
  /** Why not, or why now — reported so the caller never has to guess. */
  reason: string;
  /** The automated option to try first, when there is one. */
  tryInstead: string | null;
}

/**
 * Rule 1, as code: is a human actually the only option left?
 *
 * by design: this returns a DECISION, not a prompt. Nothing here talks to a person. The
 * CLI decides how to present it, and `af get` never presents it at all — it reports the
 * exit code and lets the user choose, because a fetch must not be able to open a window
 * on someone's desktop as a side effect.
 */
export function shouldHandOff(input: {
  classification: Classification;
  /** Stages the ladder has actually run, not the ones it is permitted to run. */
  stagesTried: string[];
  /** Exits left in the pool that have not been tried for this host. */
  untriedExits: number;
  storedSessionExists: boolean;
  storedSessionWorked: boolean;
}): HandoffDecision {
  const gate = gateOf(input.classification);
  if (!gate) {
    return { handOff: false, reason: 'page is not gated', tryInstead: null };
  }
  if (input.storedSessionExists && !input.storedSessionWorked) {
    // The cheap fix is usually re-running the fetch WITH the session, not a new login.
    if (!input.stagesTried.includes('session')) {
      return { handOff: false, reason: 'a stored session exists but was not applied', tryInstead: 'retry with --session' };
    }
  }
  if (gate === 'challenge' && input.untriedExits > 0) {
    // Measured: a managed challenge tracks exit reputation far more than fingerprint, so
    // another exit is both cheaper and likelier to work than a person.
    return {
      handOff: false,
      reason: `challenge with ${input.untriedExits} untried exit(s)`,
      tryInstead: 'rotate exit (identity axis)',
    };
  }
  if (!input.stagesTried.includes('browser')) {
    return { handOff: false, reason: 'the browser stage has not run', tryInstead: 'escalate to browser' };
  }
  if (gate === 'challenge' && !input.stagesTried.includes('stealth')) {
    return { handOff: false, reason: 'the stealth stage has not run', tryInstead: 'escalate to stealth' };
  }
  return {
    handOff: true,
    reason: `${gate} still standing after ${input.stagesTried.join(' -> ') || 'no'} stage(s) and every exit`,
    tryInstead: null,
  };
}
