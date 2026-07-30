// Direct smoke test of the BROWSER stage. Opens a visible Chrome window briefly.
import { browserFetch, browserAvailability, profileDir, hasInteractiveDesktop, findChrome } from '../dist/acquire/browser.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

console.log('interactive desktop:', hasInteractiveDesktop());
console.log('chrome:', await findChrome());
const un = await browserAvailability();
console.log('availability:', un ?? 'ok');
if (un) process.exit(1);

const url = process.argv[2] ?? 'https://example.com/';
const t0 = Date.now();
const r = await browserFetch(url, {
  userDataDir: profileDir(join(tmpdir(), 'af-smoke'), 0),
  timeoutMs: 45000,
  waitUntil: 'domcontentloaded',
});
console.log(
  JSON.stringify(
    {
      ok: r.ok,
      status: r.status,
      finalUrl: r.finalUrl,
      html_bytes: r.html.length,
      error: r.error,
      // The UA is OBSERVED from the live browser, never declared by us.
      observedUserAgent: r.observedUserAgent,
      elapsed_ms: Date.now() - t0,
      has_headless_marker: /HeadlessChrome/i.test(r.observedUserAgent ?? ''),
    },
    null,
    2,
  ),
);
