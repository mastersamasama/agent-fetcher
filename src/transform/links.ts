/**
 * Outbound links from an article.
 *
 * WHY THIS IS A SEPARATE CONCERN FROM MARKDOWN: the markdown already carries the links
 * inline, so `[text](url)` is right there for a reader. But a caller planning a crawl
 * needs to answer questions the prose form cannot: which of these are on other hosts,
 * which are documentation versus navigation, which did I already visit. Re-parsing the
 * emitted markdown to recover that is both lossy (link text is not the anchor's context)
 * and a second parser to keep correct.
 *
 * by design: links come from the SELECTED article content, not the whole page. A blog
 * page has 40-200 anchors in its chrome — nav, footer, sidebar, share buttons, tag lists
 * — against perhaps 10 in the body. Handing a crawler the full set means it spends its
 * budget on the site's own navigation, which is the classic way a three-step crawl turns
 * into a site mirror. The article was already identified by the extraction strategy that
 * won, so restricting to it is free.
 *
 * by design: links are CLASSIFIED, not filtered. Deciding that a cross-host link is
 * uninteresting is the caller's judgement, and a wrong guess here silently removes the
 * only path to the thing they were looking for.
 */
import { parseHTML } from 'linkedom';

export interface OutboundLink {
  /** Absolute, normalised. Relative hrefs are resolved against the document URL. */
  url: string;
  /** The anchor's own text, collapsed. Empty for image-only links. */
  text: string;
  /**
   * Where it points relative to the page it came from.
   *
   * `same_page` is a fragment-only link, which is a table-of-contents entry and never
   * worth a fetch; it is reported rather than dropped so a caller counting coverage sees
   * the same total the document has.
   */
  scope: 'same_page' | 'same_host' | 'same_site' | 'external';
  /** Best-effort role, from the URL shape and the anchor's surroundings. */
  kind: 'doc' | 'code' | 'api' | 'download' | 'social' | 'content';
  /** 1-based order of appearance, so a caller can cite position without re-parsing. */
  position: number;
}

/**
 * Matched against the REGISTRABLE DOMAIN, not as a host prefix.
 *
 * by design: a set of exact domains. The first version was a prefix regex containing `x`
 * for x.com, which classified `x.test` — and every other host beginning with `x.` — as a
 * social link, and so pushed it to the bottom of the crawl ranking. A one-letter
 * trademark cannot be matched loosely.
 */
const SOCIAL_DOMAINS = new Set([
  'twitter.com', 'x.com', 'facebook.com', 'linkedin.com', 'reddit.com', 'weibo.com',
  't.me', 'telegram.org', 'mastodon.social', 'bsky.app', 'instagram.com',
  'youtube.com', 'youtu.be', 'threads.net', 'tiktok.com',
]);
const CODE_DOMAINS = new Set([
  'github.com', 'gitlab.com', 'bitbucket.org', 'gitee.com', 'codeberg.org', 'sourceforge.net',
  'github.io', 'huggingface.co',
]);
const DOWNLOAD_EXT = /\.(?:pdf|zip|tar|gz|tgz|whl|exe|dmg|msi|deb|rpm|csv|xlsx?|pptx?|docx?)(?:$|\?)/i;
const DOC_PATH = /\/(?:docs?|documentation|guide|guides|manual|reference|tutorial|handbook|wiki|learn)(?:\/|$)/i;
const API_PATH = /\/(?:api|v\d+|graphql|openapi|swagger|rest)(?:\/|$)/i;

/**
 * Registrable-domain approximation for `same_site`.
 *
 * by design: the same bounded multi-part-suffix list used for search dedup, and the same
 * honest caveat — this is NOT the Public Suffix List. A miss costs one link labelled
 * `external` when it was a sibling subdomain, which changes a hint, not a result. A real
 * PSL is a 15k-entry dependency that needs updating, and nothing here is a security
 * boundary.
 */
const MULTIPART_SUFFIXES = new Set([
  'co.uk', 'co.jp', 'co.kr', 'co.in', 'co.nz', 'co.za', 'com.cn', 'com.tw', 'com.hk',
  'com.au', 'com.br', 'com.mx', 'com.sg', 'com.tr', 'net.cn', 'org.cn', 'gov.cn',
  'edu.cn', 'ac.uk', 'gov.uk', 'org.uk', 'ne.jp', 'or.jp', 'ac.jp',
]);

export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  return MULTIPART_SUFFIXES.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo;
}

function classifyScope(target: URL, base: URL, hadFragmentOnly: boolean): OutboundLink['scope'] {
  if (hadFragmentOnly) return 'same_page';
  if (target.host === base.host) return 'same_host';
  return registrableDomain(target.host) === registrableDomain(base.host) ? 'same_site' : 'external';
}

function classifyKind(target: URL, text: string): OutboundLink['kind'] {
  const domain = registrableDomain(target.host);
  if (SOCIAL_DOMAINS.has(domain)) return 'social';
  if (DOWNLOAD_EXT.test(target.pathname + target.search)) return 'download';
  if (CODE_DOMAINS.has(domain)) return 'code';
  // Path before host: api.example.com/docs/ is documentation about an API, and the thing
  // a caller wants to READ is the doc.
  if (DOC_PATH.test(target.pathname) || /\bdocs?\b|documentation/i.test(text)) return 'doc';
  if (API_PATH.test(target.pathname) || /(?:^|\.)api\./i.test(target.host)) return 'api';
  return 'content';
}

/**
 * Extract links from article HTML.
 *
 * `articleHtml` is the winning candidate's content, not the full page — see the header.
 */
export function extractLinks(articleHtml: string, documentUrl: string, limit = 200): OutboundLink[] {
  let base: URL;
  try {
    base = new URL(documentUrl);
  } catch {
    return [];
  }

  const { document } = parseHTML(`<div id="af-links-root">${articleHtml}</div>`);
  const anchors = Array.from(
    (document.querySelector('#af-links-root') as unknown as { querySelectorAll(s: string): unknown[] }).querySelectorAll(
      'a[href]',
    ),
  ) as Array<{ getAttribute(n: string): string | null; textContent: string | null }>;

  const out: OutboundLink[] = [];
  // Deduped by URL: the same target linked three times in one article is one thing to
  // fetch. The FIRST occurrence is kept so `position` stays meaningful.
  const seen = new Set<string>();

  for (const a of anchors) {
    const href = (a.getAttribute('href') ?? '').trim();
    if (!href) continue;
    // Non-navigational schemes are not crawl targets and not content.
    if (/^(?:javascript:|mailto:|tel:|data:|blob:|about:)/i.test(href)) continue;

    const fragmentOnly = href.startsWith('#');
    let target: URL;
    try {
      target = new URL(href, base);
    } catch {
      continue;
    }
    // The fragment is dropped for identity: two links to the same page's different
    // sections are one fetch. It is not dropped for same_page detection above, which is
    // why that is computed from the raw href.
    target.hash = '';
    const key = target.toString();
    if (seen.has(key)) continue;
    seen.add(key);

    const text = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
    out.push({
      url: key,
      text: text.slice(0, 300),
      scope: classifyScope(target, base, fragmentOnly),
      kind: classifyKind(target, text),
      position: out.length + 1,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Rank links by how likely they are to be worth the next fetch in a crawl.
 *
 * by design: this SORTS, it does not cut. The caller decides how deep to go; a hard cut
 * here would silently hide the tail, and `af` reports truncation everywhere else.
 */
export function rankForCrawl(links: OutboundLink[]): OutboundLink[] {
  const kindScore: Record<OutboundLink['kind'], number> = {
    doc: 5,
    code: 4,
    content: 3,
    api: 2,
    download: 1,
    social: 0,
  };
  const scopeScore: Record<OutboundLink['scope'], number> = {
    // External first: a crawl that stays on one host learns only what that host says.
    external: 3,
    same_site: 2,
    same_host: 1,
    same_page: 0,
  };
  return [...links].sort((a, b) => {
    const d = kindScore[b.kind] + scopeScore[b.scope] - (kindScore[a.kind] + scopeScore[a.scope]);
    // Ties break on document order, so the result is stable and bit-reproducible.
    return d !== 0 ? d : a.position - b.position;
  });
}
