// Report which cookie NAMES a stored session holds, and which of them would be sent to a
// given host. Names only — the values are password-equivalent and there is deliberately no
// export command, so this prints what is needed to diagnose and nothing more.
import { join } from 'node:path';
import { SessionVault } from '../dist/store/sessions.js';
import { loadConfig } from '../dist/config.js';

const id = process.argv[2];
const host = process.argv[3] ?? null;
if (!id) {
  console.log('usage: node spike/inspect-session.mjs <session-id> [host]');
  process.exit(2);
}

const cfg = await loadConfig();
const vault = new SessionVault(join(cfg.cacheDir, 'sessions'));
const s = await vault.load(id);
if (!s) {
  console.log('no such session:', id);
  process.exit(1);
}

console.log('host          :', s.host);
console.log('created_at    :', s.created_at);
console.log('cleared_gate  :', s.cleared_gate ?? null);
console.log('cookies       :', s.cookies.length);
for (const c of s.cookies) {
  console.log(`  ${c.name.padEnd(24)} domain=${c.domain.padEnd(20)} httpOnly=${c.httpOnly ?? false}`);
}
console.log('origins       :', (s.origins ?? []).map((o) => `${o.origin} (${o.localStorage.length} keys)`).join(', ') || 'none');

if (host) {
  const sent = SessionVault.cookiesForHost(s, host);
  console.log(`\nwould send to ${host}: ${Object.keys(sent).length}`);
  console.log('  ' + (Object.keys(sent).join(', ') || '(none)'));
}
