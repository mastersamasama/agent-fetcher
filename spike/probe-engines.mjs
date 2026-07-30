// Measure which keyless search backends actually answer, and whether the site:
// operator survives. Uses the project's own transport so TLS fingerprinting applies.
import { transportFetch } from '../dist/transport/client.js';

const QUERY = 'KDD Cup debiasing';
const SITE_QUERY = 'KDD Cup debiasing site:tech.meituan.com';

const CANDIDATES = [
  { name: 'ddg-html', url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, marker: /result__a|result__url/ },
  { name: 'ddg-lite', url: (q) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, marker: /result-link|<a[^>]+rel="nofollow"/ },
  { name: 'mojeek', url: (q) => `https://www.mojeek.com/search?q=${encodeURIComponent(q)}`, marker: /class="?ob"?|results-standard/ },
  { name: 'marginalia', url: (q) => `https://old-search.marginalia.nu/search?query=${encodeURIComponent(q)}`, marker: /search-result|result-title/ },
  { name: 'marginalia-new', url: (q) => `https://search.marginalia.nu/search?query=${encodeURIComponent(q)}`, marker: /search-result|result/ },
  { name: 'brave-html', url: (q) => `https://search.brave.com/search?q=${encodeURIComponent(q)}`, marker: /snippet|result-header/ },
  { name: 'startpage', url: (q) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}`, marker: /w-gl__result/ },
  { name: 'searx.be(public)', url: (q) => `https://searx.be/search?q=${encodeURIComponent(q)}&format=json`, marker: /"results"/ },
];

function countLinks(html, host) {
  const re = new RegExp(`https?://(?:[a-z0-9-]+\\.)*${host.replace('.', '\\.')}[^"'\\s<>]*`, 'gi');
  return (html.match(re) || []).length;
}

for (const c of CANDIDATES) {
  for (const [label, q] of [['plain', QUERY], ['site:', SITE_QUERY]]) {
    const t0 = Date.now();
    const r = await transportFetch({ url: c.url(q), timeout: 20000, includeRawHtml: true });
    const html = r.rawHtml ?? '';
    const looksLikeResults = c.marker.test(html);
    // A search page that answered should link to the target host for a site: query.
    const targetLinks = countLinks(html, 'tech.meituan.com');
    console.log(
      [
        c.name.padEnd(17),
        label.padEnd(6),
        `status=${String(r.statusCode ?? '-').padStart(3)}`,
        `bytes=${String(html.length).padStart(7)}`,
        `markers=${looksLikeResults ? 'yes' : 'NO '}`,
        `meituanLinks=${String(targetLinks).padStart(3)}`,
        `${Date.now() - t0}ms`,
        r.error ? `err=${r.error}` : '',
      ].join('  '),
    );
  }
}
