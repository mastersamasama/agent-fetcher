/**
 * Response classification: challenge vs paywall vs login wall vs empty.
 *
 * ORDER MATTERS AND IS NOT OBVIOUS. Three separate conditions were originally
 * collapsed onto one signal ("body shorter than a threshold"), which meant a
 * shadow-degraded response at 60% length satisfied all three and reached the
 * caller as truth. They are now distinct detectors with a fixed precedence:
 *
 *   0. success short-circuit — 2xx with a substantial extracted body
 *   1. challenge  — positive evidence only
 *   2. soft-degrade
 *   3. login wall
 *   4. empty extraction
 *
 * by design: soft-degrade is evaluated BEFORE the login wall. Nearly every metered
 * paywall ships a login modal in the article DOM, so the other order classifies a
 * page that legitimately returned most of its text as auth-required — and the
 * auth-required contract forbids returning the body, destroying content we had.
 */

import { detectStructured } from '../transform/structured.js';

export type Classification =
  | { kind: 'ok' }
  | { kind: 'challenge'; vendor: string; evidence: string[] }
  | { kind: 'soft_degraded'; detectors: string[] }
  | { kind: 'auth_required'; detectors: string[] }
  /**
   * The served HTML has no article because the article is assembled by JavaScript.
   *
   * by design: a kind of its OWN rather than folded into auth_required, which is where
   * it landed before. Measured on discuss.pytorch.org — a public thread, 229 KB of HTML,
   * 549 chars of text — the login form Discourse ships on every page conjoined with the
   * thin body to produce auth_required, so af told the user to sign in to read something
   * that needs no account, and `escalate: false` meant the browser stage that would have
   * rendered it never ran. The remedies are opposite: one needs a person, this needs a
   * capability.
   */
  | { kind: 'client_rendered'; detectors: string[] }
  /**
   * A structured (JSON) body: data, and therefore already a success.
   *
   * by design: recognised BEFORE the article checks, because every one of them would
   * report a false negative on it — a JSON document has no article, no paywall and no
   * login form. Measured on api.ossinsight.io: without this, `af get` classified a
   * complete response as `empty`, escalated to the browser stage, opened a VISIBLE window
   * and spent 48s before failing on data it already held.
   *
   * by design: 2xx ONLY. An API answering 401/403 also returns JSON, and there the STATUS
   * is the signal; treating that as a success would report an access denial as content.
   */
  | { kind: 'structured'; format: 'json'; shape: string; rowCount: number | null }
  | { kind: 'empty' };

export interface ClassifyInput {
  status: number;
  /** Lowercased header names. */
  headers: Record<string, string>;
  rawHtml: string;
  /** Text recovered by extraction; the amount actually available to the caller. */
  extractedText: string;
  /** From structured data when the site publishes it; usually absent. */
  declaredWordCount: number | null;
  extractedWordCount: number | null;
  isAccessibleForFree: boolean | null;
}

/**
 * Below this many characters an extracted body is not an article.
 *
 * by design: an absolute floor, not a ratio against a per-host baseline. A research
 * agent's normal case is the first visit to a host, so a baseline does not exist
 * when the decision has to be made — the original design's content_ratio was
 * unpopulatable in exactly the common case.
 */
export const ARTICLE_FLOOR_CHARS = 600;

/** Ratio below which a declared word count implies the body was cut. */
export const WORD_COUNT_SHORTFALL = 0.7;

/**
 * Positive challenge evidence only.
 *
 * by design: `__cf_bm` and "Server: cloudflare plus 403" are deliberately EXCLUDED.
 * The bot-management cookie is set on ordinary successful responses across a large
 * share of the web, and a cloudflare-fronted 403 is just as likely to be the
 * origin's own geo-block or a paywall. Including them classified healthy 200s with
 * full bodies as blocked — turning success into failure, which is worse than the
 * silent failure this tool exists to remove.
 */
export function detectChallenge(input: ClassifyInput): { vendor: string; evidence: string[] } | null {
  const ev: string[] = [];
  const h = input.headers;
  const html = input.rawHtml;

  if ((h['cf-mitigated'] ?? '').toLowerCase().includes('challenge')) ev.push('header:cf-mitigated=challenge');
  if (/\/cdn-cgi\/challenge-platform\//i.test(html)) ev.push('script:cdn-cgi/challenge-platform');
  if (/cf_chl_opt/i.test(html)) ev.push('inline:cf_chl_opt');
  if (/name=["']?__cf_chl_/i.test(html)) ev.push('form:__cf_chl_*');
  if (/challenges\.cloudflare\.com/i.test(html)) ev.push('iframe:challenges.cloudflare.com');
  if (ev.length > 0) return { vendor: 'cloudflare', evidence: ev };

  if (/_Incapsula_Resource|incap_ses_/i.test(html)) return { vendor: 'imperva', evidence: ['incapsula_resource'] };
  if (/\/_sec\/cp_challenge\/|akam\/\d+\/\w+/i.test(html)) return { vendor: 'akamai', evidence: ['akamai_cp_challenge'] };
  if (/px-captcha|_pxhd|captcha\.px-cdn/i.test(html)) return { vendor: 'perimeterx', evidence: ['perimeterx_captcha'] };

  return null;
}

/** Phrases that advertise truncation. Kept small and specific to avoid firing on prose. */
const PAYWALL_CTA = [
  '登入後繼續閱讀',
  '登录后继续阅读',
  '開通會員',
  '开通会员',
  '繼續閱讀全文',
  '继续阅读全文',
  '阅读全文',
  '閱讀全文',
  'continue reading',
  'subscribe to read',
  'subscribe to continue',
  'become a member to read',
  'this article is for subscribers',
  'members only',
];

/** Article text that stops mid-sentence is the classic server-side cut. */
export function endsMidSentence(text: string): boolean {
  const tail = text.trimEnd();
  if (tail.length < 40) return false;
  const last = tail.at(-1)!;
  // Includes CJK terminators; a body ending on a comma or a bare word was cut.
  return !'.!?。！？」』”"）)…'.includes(last);
}

export function detectSoftDegrade(input: ClassifyInput): string[] {
  const found: string[] = [];
  const html = input.rawHtml;

  if (input.isAccessibleForFree === false) found.push('json_ld_not_free');

  if (
    input.declaredWordCount !== null &&
    input.declaredWordCount > 0 &&
    input.extractedWordCount !== null &&
    input.extractedWordCount / input.declaredWordCount < WORD_COUNT_SHORTFALL
  ) {
    found.push('word_count_shortfall');
  }

  // A fade/blur/clip container around the body is a rendered paywall.
  if (/(?:paywall|premium-?mask|article-?mask|content-?fade|blur-?content)/i.test(html)) {
    found.push('paywall_container_class');
  }
  if (/-webkit-mask-image|filter:\s*blur\(|mask-image:\s*linear-gradient/i.test(html)) {
    found.push('paywall_visual_mask');
  }

  const lower = html.toLowerCase();
  for (const phrase of PAYWALL_CTA) {
    if (lower.includes(phrase.toLowerCase())) {
      found.push('paywall_cta_phrase');
      break;
    }
  }

  if (input.extractedText.length >= ARTICLE_FLOOR_CHARS && endsMidSentence(input.extractedText)) {
    found.push('ends_mid_sentence');
  }

  return found;
}

/**
 * Login-wall signals.
 *
 * by design: a password field alone is NOT sufficient. Major Chinese tech blogs
 * (zhihu, csdn, juejin) ship a hidden login modal in the DOM of every normal
 * article, so presence-only matching flags that entire corpus. Visibility cannot
 * be computed without layout at this stage, so the signal is conjoined with a body
 * floor instead: a real login wall has no article behind it.
 */
export function detectAuthWall(input: ClassifyInput): string[] {
  const found: string[] = [];
  const html = input.rawHtml;
  const bodyIsThin = input.extractedText.length < ARTICLE_FLOOR_CHARS;

  const hasPassword = /<input[^>]+type\s*=\s*["']?password/i.test(html);
  const currentPassword = /autocomplete\s*=\s*["']?current-password/i.test(html);
  const loginForm = /<form[^>]+action\s*=\s*["'][^"']*(?:login|signin|sign-in|auth)/i.test(html);
  const canonicalLogin = /<link[^>]+rel=["']?canonical["']?[^>]+href=["'][^"']*\/(?:login|signin)/i.test(html);

  if (hasPassword && bodyIsThin) found.push('password_field_and_thin_body');
  if (currentPassword && bodyIsThin) found.push('autocomplete_current_password');
  if (loginForm && bodyIsThin) found.push('login_form_action');
  if (canonicalLogin) found.push('canonical_points_to_login');
  if ((input.status === 401 || input.status === 403) && /<html/i.test(html)) {
    found.push(`http_${input.status}_with_html`);
  }
  return found;
}

/**
 * Markers that the body is assembled client-side.
 *
 * by design: the framework hydration payloads are checked, not just an empty mount
 * point. A bare `<div id="root">` also appears in plenty of server-rendered pages, while
 * a `__NEXT_DATA__` / `data-preloaded` blob beside a thin body is close to proof: the
 * page shipped its content as data for a script to render.
 */
export function detectClientRendered(input: ClassifyInput): string[] {
  const html = input.rawHtml;
  const found: string[] = [];
  if (/__NEXT_DATA__|__NUXT__|__remixContext|window\.__INITIAL_STATE__/i.test(html)) found.push('framework_hydration_payload');
  if (/data-preloaded|data-discourse-setup|<meta[^>]+name=["']discourse/i.test(html)) found.push('discourse_preload');
  if (/<noscript>[^<]*(?:enable|turn on)[^<]*javascript/i.test(html)) found.push('noscript_requires_js');
  if (/<div[^>]+(?:id|class)=["'](?:root|app|__next|q-app)["'][^>]*>\s*<\/div>/i.test(html)) found.push('empty_mount_point');
  // A large document that yields almost no text has spent its bytes on script and data.
  if (html.length >= 50_000 && input.extractedText.length < ARTICLE_FLOOR_CHARS) found.push('large_html_thin_text');
  return found;
}

/**
 * Auth detectors that only fire in CONJUNCTION with a thin body, and so cannot tell a
 * login wall from a page whose body has not been rendered yet.
 */
const THIN_BODY_CONJOINED = new Set(['password_field_and_thin_body', 'login_form_action']);

export function classify(input: ClassifyInput): Classification {
  // Structured data first — see the `structured` arm for why, and why only on a 2xx.
  if (input.status >= 200 && input.status < 300) {
    const st = detectStructured(input.rawHtml);
    if (st) return { kind: 'structured', format: st.format, shape: st.shape, rowCount: st.rowCount };
  }

  // 0. A 2xx that yielded a substantial body is a success. Run soft-degrade over it
  //    (the body can be real and still be truncated) but never call it blocked.
  const substantial = input.status >= 200 && input.status < 300 && input.extractedText.length >= ARTICLE_FLOOR_CHARS;

  if (!substantial) {
    const ch = detectChallenge(input);
    if (ch) return { kind: 'challenge', vendor: ch.vendor, evidence: ch.evidence };
  }

  const degraded = detectSoftDegrade(input);
  if (degraded.length > 0) return { kind: 'soft_degraded', detectors: degraded };

  if (substantial) return { kind: 'ok' };

  const auth = detectAuthWall(input);
  if (auth.length > 0) {
    // Only the ambiguous detectors fired, and the page looks client-rendered: the
    // evidence is equally consistent with "not rendered yet", and that reading is the
    // one with a cheap automated remedy. Sending a person to sign in to a public page
    // is the more expensive mistake, so it requires unambiguous evidence.
    const ambiguousOnly = auth.every((d) => THIN_BODY_CONJOINED.has(d));
    const cr = detectClientRendered(input);
    if (ambiguousOnly && cr.length > 0) return { kind: 'client_rendered', detectors: cr };
    return { kind: 'auth_required', detectors: auth };
  }

  // No auth signals at all, but a large document with no text: still worth a browser.
  const crOnly = detectClientRendered(input);
  if (crOnly.length > 0 && input.extractedText.length < ARTICLE_FLOOR_CHARS) {
    return { kind: 'client_rendered', detectors: crOnly };
  }

  if (input.extractedText.trim().length === 0) return { kind: 'empty' };
  return { kind: 'ok' };
}

/**
 * Whether the transport axis should escalate.
 *
 * by design: an empty extraction IS an escalation trigger. The most common modern
 * failure is a client-rendered shell whose served HTML has no article at all; the
 * original design routed that straight to an error without ever trying a browser,
 * which defeated the entire purpose of having a browser stage.
 *
 * by design: an empty extraction escalates the TRANSPORT axis directly, skipping
 * exit rotation — the cause is a missing capability, not a damaged reputation, and
 * burning clean exits on it wastes the cheapest variable we have.
 */
export function escalationAdvice(
  c: Classification,
  uncapturableFigures: number,
): { escalate: boolean; axis: 'identity' | 'transport' | null; reason: string } {
  switch (c.kind) {
    case 'challenge':
      return { escalate: true, axis: 'identity', reason: `challenge:${c.vendor}` };
    case 'empty':
      return { escalate: true, axis: 'transport', reason: 'extraction_empty_needs_rendering' };
    case 'soft_degraded':
      return { escalate: true, axis: 'transport', reason: `soft_degraded:${c.detectors.join('+')}` };
    case 'auth_required':
      return { escalate: false, axis: null, reason: 'needs_session_not_capability' };
    case 'structured':
      // Terminal by construction: no renderer turns JSON into prose, so escalating would
      // spend the most expensive stages to obtain the identical bytes.
      return { escalate: false, axis: null, reason: 'structured_body_is_already_the_content' };
    case 'client_rendered':
      // Transport, not identity: rendering is a missing capability and rotating exits
      // cannot supply it.
      return { escalate: true, axis: 'transport', reason: `client_rendered:${c.detectors.join('+')}` };
    case 'ok':
      return uncapturableFigures > 0
        ? { escalate: true, axis: 'transport', reason: 'uncapturable_figures_present' }
        : { escalate: false, axis: null, reason: 'terminal' };
  }
}
