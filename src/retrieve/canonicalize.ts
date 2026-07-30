/**
 * URL canonicalisation for DE-DUPLICATION of search results.
 *
 * by design: this is deliberately a DIFFERENT function from the one used for fetch
 * identity. Folding `m.` subdomains, AMP prefixes and trailing slashes is correct
 * when deciding whether two search hits are the same article, and wrong when
 * deciding what to request or what to cache — those variants routinely serve
 * different documents, so a shared canonicaliser would make the cache return the
 * desktop page for a mobile URL.
 *
 * Without this, dedup barely fires and `found_by` is almost always 1, which
 * silently removes the only cross-source signal the merge provides.
 */

const TRACKING = [
  /^utm_/i,
  /^fbclid$/i,
  /^gclid$/i,
  /^msclkid$/i,
  /^ref$/i,
  /^referrer$/i,
  /^source$/i,
  /^spm$/i,
  /^from$/i,
];

const AMP_PATH_PREFIXES = ['/amp/', '/amp/s/'];
const AMP_PATH_SUFFIXES = ['/amp', '.amp', '/amp.html'];

/** Hosts whose leading label is a device variant rather than a distinct site. */
const DEVICE_LABELS = new Set(['m', 'mobile', 'amp', 'www']);

/**
 * Multi-part public suffixes we must not strip into.
 *
 * by design: an approximation, not the Public Suffix List. Pulling in a PSL would
 * add a megabyte-scale dataset that needs updating, to serve a function whose only
 * job is de-duplicating search hits. The failure mode of a miss is a duplicate row,
 * not a wrong fetch — the fetch path never uses this function.
 */
const MULTIPART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.tw', 'org.tw', 'com.hk', 'com.sg', 'com.my',
  'co.jp', 'or.jp', 'ne.jp', 'co.kr', 'or.kr',
  'com.au', 'net.au', 'org.au', 'co.nz', 'com.br',
  'co.in', 'com.mx', 'com.tr', 'co.za',
]);

/** Would stripping the leading label leave nothing but a public suffix? */
function wouldStripIntoSuffix(labels: string[]): boolean {
  const rest = labels.slice(1);
  if (rest.length < 2) return true;
  return rest.length === 2 && MULTIPART_SUFFIXES.has(rest.join('.'));
}

export function dedupUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim().toLowerCase();
  }

  u.protocol = 'https:';
  u.hash = '';
  u.hostname = u.hostname.toLowerCase().replace(/\.$/, '');
  u.port = '';

  const labels = u.hostname.split('.');
  // Only strip a device label when something meaningful remains — never turn
  // `m.co.uk` into the bare public suffix `co.uk`.
  while (labels.length > 2 && DEVICE_LABELS.has(labels[0]!) && !wouldStripIntoSuffix(labels)) labels.shift();
  u.hostname = labels.join('.');

  let path = u.pathname;
  for (const p of AMP_PATH_PREFIXES) {
    if (path.startsWith(p)) {
      path = '/' + path.slice(p.length);
      break;
    }
  }
  for (const s of AMP_PATH_SUFFIXES) {
    if (path.endsWith(s)) {
      path = path.slice(0, -s.length) || '/';
      break;
    }
  }
  // Collapse duplicate slashes and drop a single trailing slash.
  path = path.replace(/\/{2,}/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  u.pathname = path || '/';

  const keep: [string, string][] = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (!TRACKING.some((re) => re.test(k))) keep.push([k, v]);
  }
  keep.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  u.search = '';
  for (const [k, v] of keep) u.searchParams.append(k, v);

  return u.toString();
}

/**
 * Search engines that share an underlying index.
 *
 * by design: `found_by` counts only DISTINCT families. Two channels that both sit
 * on Google agree by construction, so counting them as independent corroboration
 * makes the signal tautological — which is precisely what a naive per-channel label
 * would do.
 */
const INDEX_FAMILY: Record<string, string> = {
  google: 'google',
  'google news': 'google',
  'google scholar': 'google',
  startpage: 'google',
  bing: 'bing',
  duckduckgo: 'bing',
  ecosia: 'bing',
  mojeek: 'mojeek',
  brave: 'brave',
  yandex: 'yandex',
  baidu: 'baidu',
  marginalia: 'marginalia',
  wikipedia: 'wikipedia',
};

export function indexFamily(engineOrChannel: string): string {
  const key = engineOrChannel.trim().toLowerCase();
  if (key.startsWith('native:')) return key; // a site's own index is its own family
  return INDEX_FAMILY[key] ?? `unknown:${key}`;
}

export function isUnknownFamily(family: string): boolean {
  return family.startsWith('unknown:');
}
