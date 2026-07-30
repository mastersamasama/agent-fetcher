/**
 * STEALTH stage: Camoufox (a Firefox fork with stealth patches applied at the C++
 * level rather than injected as JavaScript).
 *
 * WHAT THIS STAGE IS AND IS NOT, stated up front because the design originally got it
 * wrong: Camoufox has NO Turnstile solver. The feature request was closed
 * not-planned, and a separate issue covers the inability to click an interactive
 * Turnstile — its widget lives in a cross-origin iframe from challenges.cloudflare.com
 * nested inside a CLOSED shadow root, which Playwright-family drivers cannot pierce
 * without disabling cross-origin isolation.
 *
 * So this stage buys a genuinely different engine fingerprint. It does not buy a
 * challenge bypass. On a managed challenge from a datacentre or heavily-shared exit,
 * the expected outcome is a timeout, and paying 40+ seconds for that is worse than
 * failing fast — hence the hard deadline and the error text that names the IP rather
 * than blaming the fingerprint.
 *
 * by design: gated behind an explicit authorisation flag by the caller (see
 * orchestrate.ts), because attempting a challenge is a decision about content access
 * that only a human is positioned to make.
 */
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export type StealthUnavailable =
  | { reason: 'module_missing'; remediation: string }
  | { reason: 'binary_missing'; remediation: string }
  | { reason: 'no_display'; remediation: string };

/** Where camoufox-js puts the browser it downloads. */
function candidateBinaryDirs(): string[] {
  const base =
    process.platform === 'win32'
      ? join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'camoufox', 'camoufox')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Caches', 'camoufox')
        : join(process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'camoufox');
  return [base, join(base, 'Cache')];
}

async function binaryPresent(): Promise<boolean> {
  if (process.env['AF_CAMOUFOX_PATH']) {
    try {
      await access(process.env['AF_CAMOUFOX_PATH']!);
      return true;
    } catch {
      return false;
    }
  }
  for (const d of candidateBinaryDirs()) {
    for (const exe of ['camoufox.exe', 'camoufox', 'camoufox-bin']) {
      try {
        await access(join(d, exe));
        return true;
      } catch {
        /* next */
      }
    }
  }
  return false;
}

export async function stealthAvailability(): Promise<StealthUnavailable | null> {
  // Reuse the browser stage's desktop check: Camoufox is headed for the same reason.
  const { hasInteractiveDesktop } = await import('./browser.js');
  if (!hasInteractiveDesktop()) {
    return {
      reason: 'no_display',
      remediation: 'This stage needs an interactive desktop session (or xvfb-run on Linux).',
    };
  }
  try {
    await import('camoufox-js');
  } catch {
    return { reason: 'module_missing', remediation: 'npm i camoufox-js' };
  }
  if (!(await binaryPresent())) {
    return {
      reason: 'binary_missing',
      // Named explicitly because it is a large download and should be a deliberate act.
      remediation: 'npx camoufox-js fetch   (downloads a patched Firefox build, several hundred MB)',
    };
  }
  return null;
}

export interface StealthFetchOptions {
  timeoutMs: number;
  proxy?: string | undefined;
  /** Drives locale and timezone so they stay coherent with the exit. */
  region?: string | null;
}

export interface StealthFetchResult {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  html: string;
  error: string | null;
  observedUserAgent: string | null;
  /** Set when a challenge widget was seen, so the caller can say why it failed. */
  challengeSeen: boolean;
}

const REGION_LOCALE: Record<string, string> = {
  TW: 'zh-TW',
  CN: 'zh-CN',
  HK: 'zh-HK',
  JP: 'ja-JP',
  KR: 'ko-KR',
  US: 'en-US',
  GB: 'en-GB',
  DE: 'de-DE',
};

export async function stealthFetch(url: string, opts: StealthFetchOptions): Promise<StealthFetchResult> {
  const un = await stealthAvailability();
  if (un) {
    return { ok: false, status: null, finalUrl: url, html: '', error: un.reason, observedUserAgent: null, challengeSeen: false };
  }

  const { Camoufox } = (await import('camoufox-js')) as {
    Camoufox: (o: Record<string, unknown>) => Promise<{
      newPage: () => Promise<unknown>;
      close: () => Promise<void>;
    }>;
  };

  let browser: Awaited<ReturnType<typeof Camoufox>> | null = null;
  try {
    browser = await Camoufox({
      headless: false,
      // by design: COOP handling is left ON by default.
      //
      // Disabling it is what would make a cross-origin challenge frame reachable — but
      // the widget inside that frame sits in a CLOSED shadow root that this driver
      // cannot pierce anyway, so the capability was never actually gained. Meanwhile
      // camoufox warns on startup that disabling COOP is itself detectable by
      // sophisticated WAFs. Paying a detection signal for a capability we do not get is
      // a pure loss, so it is opt-in for anyone who wants to experiment.
      ...(process.env['AF_CAMOUFOX_DISABLE_COOP'] === '1' ? { disable_coop: true, i_know_what_im_doing: true } : {}),
      humanize: true,
      ...(opts.region && REGION_LOCALE[opts.region.toUpperCase()]
        ? { locale: REGION_LOCALE[opts.region.toUpperCase()] }
        : {}),
      ...(opts.proxy ? { proxy: { server: opts.proxy } } : {}),
      ...(process.env['AF_CAMOUFOX_PATH'] ? { executable_path: process.env['AF_CAMOUFOX_PATH'] } : {}),
    });

    const page = (await browser.newPage()) as {
      goto: (u: string, o: Record<string, unknown>) => Promise<{ status: () => number } | null>;
      content: () => Promise<string>;
      url: () => string;
      evaluate: (fn: () => string) => Promise<string>;
      waitForTimeout: (ms: number) => Promise<void>;
      locator: (sel: string) => { count: () => Promise<number> };
    };

    const res = await page.goto(url, { timeout: opts.timeoutMs, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(Math.min(4000, Math.max(1000, Math.floor(opts.timeoutMs / 10))));

    const html = await page.content();

    // Report whether this was a challenge, so the failure names exit reputation rather
    // than implying the fingerprint was at fault.
    //
    // by design: the response BODY is checked as well as the widget iframe. Measured
    // against Cloudflare's managed-challenge demo: it answers 403 with a 27 KB
    // interstitial and no Turnstile iframe at all, so an iframe-only check reported
    // challengeSeen=false on a page that was nothing but a challenge.
    let challengeSeen = false;
    try {
      challengeSeen = (await page.locator('iframe[src*="challenges.cloudflare.com"]').count()) > 0;
    } catch {
      /* locator unsupported on this build */
    }
    if (!challengeSeen) {
      const status = res?.status() ?? 0;
      const marker = /\/cdn-cgi\/challenge-platform\/|cf_chl_opt|__cf_chl_|Just a moment|Checking your browser/i;
      challengeSeen = (status === 403 || status === 503) && marker.test(html.slice(0, 20000));
    }
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
    return {
      ok: true,
      status: res?.status() ?? null,
      finalUrl: page.url(),
      html,
      error: challengeSeen ? 'challenge_widget_present' : null,
      observedUserAgent: ua,
      challengeSeen,
    };
  } catch (e) {
    const msg = String(e);
    return {
      ok: false,
      status: null,
      finalUrl: url,
      html: '',
      error: msg.includes('Timeout')
        ? 'timeout_probably_exit_reputation'
        : msg.slice(0, 200),
      observedUserAgent: null,
      challengeSeen: false,
    };
  } finally {
    await browser?.close().catch(() => {});
  }
}
