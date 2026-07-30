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

  process.stderr.write(`af: opening Chrome for ${host}. Sign in, then return here.\n`);
  process.stderr.write(`af: waiting up to ${flags.waitSeconds}s; close the window when done.\n`);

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

    // Finish when the human closes the window, or when the budget runs out.
    const closed = new Promise<void>((resolve) => ctx.once('close', () => resolve()));
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, flags.waitSeconds * 1000));
    await Promise.race([closed, timeout]);

    const raw = await ctx.cookies().catch(() => []);
    const cookies: StoredCookie[] = raw.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      ...(typeof c.expires === 'number' ? { expires: c.expires } : {}),
      ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
    }));

    const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
    const session: StoredSession = {
      schema_version: 1,
      id: sessionIdFor(host),
      host,
      created_at: new Date().toISOString(),
      created_with_exit: cfg.proxy.url ?? null,
      origin_user_agent: ua,
      cookies,
    };
    const saved = await vault.save(session);

    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          contract_version: 1,
          session_id: saved.id,
          host,
          cookie_count: cookies.length,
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
