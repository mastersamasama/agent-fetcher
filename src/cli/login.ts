/**
 * `af login <url>` — human-only. Opens a real browser, waits for a sign-in, then
 * snapshots the cookies into the vault.
 *
 * by design: HUMAN-ONLY, and enforced rather than merely documented. It opens a
 * visible window on someone's desktop, so an agent must not be able to trigger it as
 * a side effect of a fetch. A TTY check alone is not enough — agents commonly run
 * inside a pty and would pass it — so a positive confirmation flag is also required.
 *
 * by design: cookies are exported from the LIVE context while the browser is still
 * running, not read from Chrome's on-disk store. Chrome 127+ App-Bound Encryption
 * makes the offline database unreadable, and the documented ways around that are
 * malware techniques. Owning the profile means we never need them.
 */
import { chromium } from 'patchright';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { browserAvailability, findChrome, loginProfileDir } from '../acquire/browser.js';
import { waitForGate, captureState, classifyLiveGate } from '../acquire/handoff.js';
import { SessionVault, sessionIdFor, type StoredCookie, type StoredSession } from '../store/sessions.js';
import { EXIT, afError } from '../contract/errors.js';
import { loadConfig } from '../config.js';

export interface LoginFlags {
  /** Positive human confirmation. Without it this command refuses to open a window. */
  iAmAHuman: boolean;
  waitSeconds: number;
}

export async function runLogin(url: string, flags: LoginFlags): Promise<number> {
  const nonInteractive = process.env['AF_NON_INTERACTIVE'] === '1';
  const looksHuman = flags.iAmAHuman && process.stdin.isTTY === true && !nonInteractive;

  if (!looksHuman) {
    process.stdout.write(
      JSON.stringify(
        afError(
          'HUMAN_REQUIRED',
          'af login needs a human at the keyboard.',
          {
            stdin_is_tty: process.stdin.isTTY === true,
            confirmation_flag: flags.iAmAHuman,
            af_non_interactive: nonInteractive,
          },
          {
            human: `Run interactively: af login ${url} --i-am-a-human`,
            agent:
              'This command opens a visible browser window on a person\'s desktop and must not be invoked by an agent. Report to the user that a human needs to run it; do not retry.',
          },
        ),
        null,
        2,
      ) + '\n',
    );
    return EXIT.HUMAN_REQUIRED;
  }

  const unavailable = await browserAvailability();
  if (unavailable) {
    process.stdout.write(
      JSON.stringify(
        afError('TIER_UNAVAILABLE', `Cannot open a browser: ${unavailable.reason}.`, unavailable, {
          human: unavailable.remediation,
          agent: 'The browser stage is unavailable on this host, so no session can be established here.',
        }),
        null,
        2,
      ) + '\n',
    );
    return EXIT.TIER_UNAVAILABLE;
  }

  const cfg = await loadConfig();
  const host = new URL(url).host;
  const profile = loginProfileDir(cfg.cacheDir);
  await mkdir(profile, { recursive: true });
  const exe = await findChrome();

  // Exactly one instruction. af detects completion itself, so telling the person to come
  // back, close the window, or press a key would be asking for work it does not need.
  process.stderr.write(`af: opening Chrome for ${host}. Sign in or clear the challenge — that is all.\n`);
  process.stderr.write(`af: af closes the window and saves the session by itself (up to ${flags.waitSeconds}s).\n`);

  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    ...(exe ? { executablePath: exe } : {}),
    headless: false,
    viewport: null,
    args: ['--start-maximized'],
  });

  let ua: string | null = null;
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    ua = await page.evaluate(() => navigator.userAgent).catch(() => null);

    // Watch the page instead of waiting for the person to tell us they finished. The
    // human's whole job is to sign in or clear the challenge; anything beyond that is
    // this tool making its own bookkeeping someone else's problem. See handoff.ts.
    // by design: the mode is decided from the PAGE, not from a flag. A page that is
    // blocking has a gate to clear; a page that is not is one the person wants to sign in
    // to anyway — which is why they typed `af login` about a site that loads fine.
    const preGate = await classifyLiveGate(page);
    const mode = preGate === null ? 'establish_session' : 'clear_gate';
    if (mode === 'establish_session') {
      process.stderr.write('af: this page is not blocking you — waiting for you to sign in.\n');
    }
    const outcome = await waitForGate(ctx, page, {
      timeoutMs: flags.waitSeconds * 1000,
      mode,
      onProgress: (m) => process.stderr.write(`af: ${m}\n`),
    });

    if (outcome.cleared) {
      // `gate` is null in establish_session mode, where nothing was blocking and the person
      // simply signed in — saying "null cleared" there would be nonsense.
      const what = outcome.gate ? `${outcome.gate} cleared` : 'signed in';
      process.stderr.write(`af: ${what} in ${Math.round(outcome.elapsedMs / 1000)}s — saving and closing.\n`);
    }

    // Captured BEFORE the window closes: cookies must come from the live context (Chrome
    // 127+ App-Bound Encryption makes the on-disk store unreadable) and localStorage can
    // only be read from a page that still exists.
    // by design: captured even when the window was closed, PROVIDED something was seen.
    // Closing the window after signing in is the normal way a person ends this, and the
    // earlier version threw that session away — the one case where the command could leave
    // someone worse off than not running it. `ctx.cookies()` still answers for a moment
    // after the page goes, so this is attempted and simply yields nothing if it is too late.
    const state = await captureState(ctx, page).catch(() => ({ cookies: [] as StoredCookie[], origins: [] }));
    const cookies: StoredCookie[] = state.cookies;

    const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
    const session: StoredSession = {
      schema_version: 1,
      id: sessionIdFor(host),
      host,
      created_at: new Date().toISOString(),
      created_with_exit: cfg.proxy.url ?? null,
      origin_user_agent: ua,
      cookies,
      ...(state.origins.length > 0 ? { origins: state.origins } : {}),
      cleared_gate: outcome.cleared ? outcome.gate : null,
    };

    // Saving an empty jar would overwrite a working session with nothing — the one way
    // this command can leave the user worse off than not running it.
    if (cookies.length === 0) {
      process.stdout.write(
        JSON.stringify(
          afError(
            'SESSION_NOT_ESTABLISHED',
            outcome.reason === 'window_closed'
              ? 'The window closed before anything could be captured.'
              : 'No cookies were set, so there is no session to store.',
            { gate: outcome.gate, reason: outcome.reason, elapsed_ms: outcome.elapsedMs, polls: outcome.polls },
            {
              human:
                outcome.reason === 'window_closed'
                  ? 'Run it again and leave the window open — af closes it itself once you are signed in.'
                  : 'Check that the sign-in actually completed, then run it again.',
              agent: 'No session was stored. The previously stored session, if any, is untouched.',
            },
          ),
          null,
          2,
        ) + '\n',
      );
      return EXIT.SESSION_NOT_ESTABLISHED;
    }

    const saved = await vault.save(session);

    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          contract_version: 1,
          session_id: saved.id,
          host,
          cookie_count: cookies.length,
          /** Named separately because only the browser stage can replay it. */
          local_storage_keys: state.origins.reduce((n, o) => n + o.localStorage.length, 0),
          cleared_gate: session.cleared_gate,
          detected_by: outcome.reason,
          waited_seconds: Math.round(outcome.elapsedMs / 1000),
          protection: saved.protection,
          // Said plainly rather than implied: on a non-Windows host this is file
          // permissions, not encryption.
          protection_note:
            saved.protection === 'dpapi'
              ? 'Encrypted with DPAPI (CurrentUser scope).'
              : 'Not encrypted at rest — owner-only file permissions only on this platform.',
          usage: `af get <url> --session ${saved.id}`,
        },
        null,
        2,
      ) + '\n',
    );
    return EXIT.OK;
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function runSessionsLs(asJson: boolean): Promise<number> {
  const cfg = await loadConfig();
  const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
  const rows = await vault.list();
  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: true, contract_version: 1, sessions: rows }, null, 2) + '\n');
  } else if (rows.length === 0) {
    process.stdout.write('no stored sessions\n');
  } else {
    for (const r of rows) process.stdout.write(`${r.id}  ${r.host.padEnd(28)} ${r.protection.padEnd(24)} ${r.created_at}\n`);
  }
  return EXIT.OK;
}

export async function runSessionsRm(id: string): Promise<number> {
  const cfg = await loadConfig();
  const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
  const gone = await vault.remove(id);
  process.stdout.write(JSON.stringify({ ok: gone, contract_version: 1, removed: gone ? id : null }, null, 2) + '\n');
  return gone ? EXIT.OK : EXIT.NOT_FOUND;
}
