/**
 * BROWSER stage: real Chrome, driven by Patchright.
 *
 * The configuration here is not a matter of taste — Patchright's documented
 * requirements for staying undetected are: the real Chrome channel (not bundled
 * Chromium), a persistent context, headed, `viewport: null`, and NO user-agent or
 * header overrides. Bundled headless Chromium with a spoofed UA is precisely the
 * configuration that gets flagged, so "just run it headless in CI" is not an option
 * that exists.
 *
 * CONSEQUENCE THE CALLER MUST KNOW: every escalation to this stage opens a VISIBLE
 * window on the user's desktop, and the stage is unavailable without an interactive
 * desktop session. That is a hard limit on how useful this tool can be to an
 * unattended agent, and it is reported as TIER_UNAVAILABLE rather than discovered as
 * a launch crash.
 */
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'patchright';

/** Windows session 0 and a bare SSH shell both lack a usable desktop. */
export function hasInteractiveDesktop(): boolean {
  if (process.platform === 'win32') {
    // Console means an attached interactive session; a service account reports
    // "Services" or nothing at all.
    const s = process.env['SESSIONNAME'];
    return typeof s === 'string' && s.length > 0 && s.toLowerCase() !== 'services';
  }
  if (process.platform === 'darwin') return true;
  return Boolean(process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY']);
}

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
];

export async function findChrome(): Promise<string | null> {
  const explicit = process.env['AF_CHROME_PATH'];
  if (explicit) {
    try {
      await access(explicit);
      return explicit;
    } catch {
      return null;
    }
  }
  const local = process.env['LOCALAPPDATA'];
  const candidates = local ? [...CHROME_CANDIDATES, join(local, 'Google/Chrome/Application/chrome.exe')] : CHROME_CANDIDATES;
  for (const p of candidates) {
    try {
      await access(p);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export type BrowserUnavailable =
  | { reason: 'no_chrome'; remediation: string }
  | { reason: 'no_display'; remediation: string };

export async function browserAvailability(): Promise<BrowserUnavailable | null> {
  if (!hasInteractiveDesktop()) {
    return {
      reason: 'no_display',
      remediation:
        process.platform === 'linux'
          ? 'Run under xvfb-run, or use a host with a display. Headless is not a supported configuration for this stage.'
          : 'This stage needs an interactive desktop session; a service account or bare SSH shell cannot host it.',
    };
  }
  if (!(await findChrome())) {
    return {
      reason: 'no_chrome',
      remediation: 'Install Google Chrome, or set AF_CHROME_PATH. Bundled Chromium is deliberately not used.',
    };
  }
  return null;
}

export interface BrowserFetchOptions {
  /**
   * Profile directory. A persistent context holds an EXCLUSIVE lock on it, so
   * concurrent fetches need distinct directories — hence the pool below.
   */
  userDataDir: string;
  timeoutMs: number;
  proxy?: string | undefined;
  /** Wait for the network to settle; SPAs need this to have rendered anything. */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
}

export interface BrowserFetchResult {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  html: string;
  error: string | null;
  /**
   * The user agent Chrome actually sent.
   *
   * by design: OBSERVED, not declared. The persona's declared UA applies to the HTTP
   * stage; here the browser decides and we record what it chose, because overriding
   * it is exactly what gets the session flagged.
   */
  observedUserAgent: string | null;
}

async function launch(opts: BrowserFetchOptions): Promise<BrowserContext> {
  const exe = await findChrome();
  await mkdir(opts.userDataDir, { recursive: true });
  return chromium.launchPersistentContext(opts.userDataDir, {
    channel: 'chrome',
    ...(exe ? { executablePath: exe } : {}),
    headless: false,
    viewport: null,
    // by design: no --disable-blink-features juggling and no UA override. Patchright
    // already patches the automation surface; adding our own flags re-introduces the
    // command-line leaks it exists to remove.
    args: ['--start-maximized'],
    ...(opts.proxy ? { proxy: { server: opts.proxy } } : {}),
  });
}

export async function browserFetch(url: string, opts: BrowserFetchOptions): Promise<BrowserFetchResult> {
  const unavailable = await browserAvailability();
  if (unavailable) {
    return { ok: false, status: null, finalUrl: url, html: '', error: unavailable.reason, observedUserAgent: null };
  }

  let ctx: BrowserContext | null = null;
  try {
    ctx = await launch(opts);
    const page = await ctx.newPage();
    const res = await page.goto(url, {
      timeout: opts.timeoutMs,
      waitUntil: opts.waitUntil ?? 'domcontentloaded',
    });
    // A client-rendered shell needs a moment after DOMContentLoaded before the
    // article exists; this is the whole reason to be in a browser at all.
    await page.waitForTimeout(Math.min(2500, Math.max(500, Math.floor(opts.timeoutMs / 8))));
    const html = await page.content();
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
    return {
      ok: true,
      status: res?.status() ?? null,
      finalUrl: page.url(),
      html,
      error: null,
      observedUserAgent: ua,
    };
  } catch (e) {
    const msg = String(e);
    return {
      ok: false,
      status: null,
      finalUrl: url,
      html: '',
      error: msg.includes('Timeout') ? 'timeout' : msg.slice(0, 200),
      observedUserAgent: null,
    };
  } finally {
    await ctx?.close().catch(() => {});
  }
}

/**
 * Allocate a profile directory.
 *
 * by design: numbered slots rather than one shared directory. `launchPersistentContext`
 * takes an exclusive lock, so two concurrent browser-stage fetches against one
 * directory would fail on the lock rather than queue.
 */
export function profileDir(root: string, slot = 0): string {
  return join(root, 'profiles', `p${slot}`);
}

/** The directory `af login` writes into, and the one the SESSION dimension reads. */
export function loginProfileDir(root: string): string {
  return join(root, 'profiles', 'login');
}

/**
 * A browser context reused across several URLs inside ONE invocation.
 *
 * by design: this is deliberately NOT a cross-invocation daemon. A daemon would need
 * an IPC transport on two platforms, a wire protocol, lifecycle and crash recovery,
 * version skew handling, and — because it would hold live authenticated sessions —
 * a properly ACL'd named pipe, or it becomes a local credential-disclosure surface
 * that the security section does not cover. Batching URLs into one invocation
 * captures the actual win (amortising an 8.5s cold start) with no IPC surface at all,
 * and matches how an agent already works: fetch the several results of one search.
 */
export class BrowserSession {
  private ctx: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;

  constructor(private readonly opts: Omit<BrowserFetchOptions, 'waitUntil'>) {}

  private async context(): Promise<BrowserContext> {
    if (this.ctx) return this.ctx;
    // Single-flight: two concurrent fetches must not race two launches onto one
    // profile directory, which holds an exclusive lock.
    this.launching ??= launch(this.opts).then((c) => {
      this.ctx = c;
      return c;
    });
    return this.launching;
  }

  async fetch(url: string, waitUntil: BrowserFetchOptions['waitUntil'] = 'networkidle'): Promise<BrowserFetchResult> {
    const unavailable = await browserAvailability();
    if (unavailable) {
      return { ok: false, status: null, finalUrl: url, html: '', error: unavailable.reason, observedUserAgent: null };
    }
    let page: Awaited<ReturnType<BrowserContext['newPage']>> | null = null;
    try {
      const ctx = await this.context();
      page = await ctx.newPage();
      const res = await page.goto(url, { timeout: this.opts.timeoutMs, waitUntil });
      await page.waitForTimeout(Math.min(2500, Math.max(500, Math.floor(this.opts.timeoutMs / 8))));
      const html = await page.content();
      const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
      return { ok: true, status: res?.status() ?? null, finalUrl: page.url(), html, error: null, observedUserAgent: ua };
    } catch (e) {
      const msg = String(e);
      return {
        ok: false,
        status: null,
        finalUrl: url,
        html: '',
        error: msg.includes('Timeout') ? 'timeout' : msg.slice(0, 200),
        observedUserAgent: null,
      };
    } finally {
      // Pages are cheap and per-URL; the context is what we keep.
      await page?.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    const c = this.ctx;
    this.ctx = null;
    this.launching = null;
    await c?.close().catch(() => {});
  }
}
