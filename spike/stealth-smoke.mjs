// Verify the STEALTH stage against a plain page, then against Cloudflare-fronted ones.
import { stealthFetch, stealthAvailability } from '../dist/acquire/stealth.js';

const un = await stealthAvailability();
console.log('availability:', un ?? 'ok');
if (un) process.exit(1);

const targets = [
  ['plain', 'https://example.com/'],
  // Cloudflare's own demo endpoint for a managed challenge.
  ['cf-managed-demo', 'https://nopecha.com/demo/cloudflare'],
  ['cf-fronted', 'https://www.cloudflare.com/'],
];

for (const [label, url] of targets) {
  const t0 = Date.now();
  const r = await stealthFetch(url, { timeoutMs: 60000, region: 'TW' });
  console.log(
    [
      label.padEnd(16),
      `ok=${r.ok}`,
      `status=${r.status ?? '-'}`,
      `bytes=${String(r.html.length).padStart(7)}`,
      `challengeSeen=${r.challengeSeen}`,
      `${Date.now() - t0}ms`,
      `err=${r.error ?? '-'}`,
    ].join('  '),
  );
  if (r.observedUserAgent) {
    console.log(`                  observedUA: ${r.observedUserAgent.slice(0, 95)}`);
    // The whole point of this stage is a different engine fingerprint.
    console.log(`                  firefox=${/Firefox/i.test(r.observedUserAgent)} headlessMarker=${/Headless/i.test(r.observedUserAgent)}`);
  }
}
