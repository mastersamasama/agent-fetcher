/**
 * Extraction with image-aware strategy selection.
 *
 * WHY THIS EXISTS (measured 2026-07-30, see docs/DESIGN.md §1.2.1):
 * On tech.meituan.com the upstream multi-strategy extractor picks `text-density`
 * because it yields the most *text*. Readability yields byte-for-byte the same
 * amount of text (10,369 chars) but keeps all 17 article figures, while
 * text-density keeps 0. Selecting on text length alone therefore destroys every
 * diagram at zero benefit — a silent failure, since the caller receives clean
 * markdown and no error.
 *
 * by design: we score candidates on text AND figure survival, and prefer figures
 * whenever the text cost is within TEXT_TOLERANCE. We do not simply always use
 * Readability: it loses to the framework-specific strategies (Next.js data, RSC,
 * WP REST) on sites where the article body is not in the served HTML at all.
 */
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { extractLinks, type OutboundLink } from './links.js';
// @ts-expect-error -- no bundled types
import { gfm } from 'turndown-plugin-gfm';
import { stakeAssets, type AssetRecord, type MinimalElement } from './assets.js';

/**
 * A candidate may keep fewer figures than the raw page has (Readability
 * correctly drops nav logos and sidebar banners), so we compare candidates
 * against each other, never against the raw count.
 */
export const TEXT_TOLERANCE = 0.95;

export interface Candidate {
  strategy: string;
  contentHtml: string;
  textChars: number;
  figureCount: number;
}

export interface ExtractOutcome {
  strategy: string;
  /** Why this candidate won — surfaced in provenance so the choice is auditable. */
  selection_reason: 'only_candidate' | 'most_text' | 'figures_at_equal_text';
  candidates: Array<Pick<Candidate, 'strategy' | 'textChars' | 'figureCount'>>;
  markdown: string;
  assets: AssetRecord[];
  uncapturableFigures: number;
  title: string | null;
  lang: string | null;
  byline: string | null;
  declaredWordCount: number | null;
  isAccessibleForFree: boolean | null;
  /**
   * Outbound links from the WINNING article content — see transform/links.ts for why it
   * is the article and not the page.
   */
  links: OutboundLink[];
}

function textLengthOf(html: string): number {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

function figureCountOf(html: string): number {
  return (html.match(/<img\b/gi) || []).length;
}

function newTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '_',
  });
  td.use(gfm);
  return td;
}

/** Readability run against a fresh parse — it mutates the document it is given. */
export function readabilityCandidate(rawHtml: string): Candidate | null {
  try {
    const { document } = parseHTML(rawHtml);
    // linkedom's Document is structurally compatible but not the lib.dom one, and
    // this package deliberately does not pull in the DOM lib.
    type ReadabilityDoc = ConstructorParameters<typeof Readability>[0];
    const art = new Readability(document as unknown as ReadabilityDoc, { charThreshold: 100 }).parse();
    if (!art?.content) return null;
    return {
      strategy: 'readability',
      contentHtml: art.content,
      textChars: textLengthOf(art.content),
      figureCount: figureCountOf(art.content),
    };
  } catch {
    return null;
  }
}

/**
 * The upstream extraction, handed in as DATA.
 *
 * by design: this module must not import the transport package. Importing anything
 * from its root pulls in the native binding whose teardown aborts the process on
 * Windows, which would break every exit code the tool reports. The transport worker
 * already computes this result, so it travels as a value instead.
 */
export interface UpstreamExtraction {
  contentHtml: string | null;
  method: string | null;
  title: string | null;
  lang: string | null;
  byline: string | null;
  declaredWordCount: number | null;
  isAccessibleForFree: boolean | null;
}

export interface UpstreamCandidateResult {
  candidate: Candidate | null;
  title: string | null;
  lang: string | null;
  byline: string | null;
  declaredWordCount: number | null;
  isAccessibleForFree: boolean | null;
}

/** The upstream multi-strategy extractor, treated as one candidate among others. */
export function upstreamCandidate(up: UpstreamExtraction | null): UpstreamCandidateResult {
  if (!up) {
    return { candidate: null, title: null, lang: null, byline: null, declaredWordCount: null, isAccessibleForFree: null };
  }
  const html = up.contentHtml ?? '';
  return {
    candidate: html
      ? {
          strategy: up.method ?? 'upstream',
          contentHtml: html,
          textChars: textLengthOf(html),
          figureCount: figureCountOf(html),
        }
      : null,
    title: up.title,
    lang: up.lang,
    byline: up.byline,
    declaredWordCount: up.declaredWordCount,
    isAccessibleForFree: up.isAccessibleForFree,
  };
}

/**
 * Choose between candidates.
 *
 * Rule: take the best text length as the reference. Among all candidates whose
 * text is within TEXT_TOLERANCE of that reference, pick the one with the most
 * figures. Ties break toward more text.
 */
export function selectCandidate(candidates: Candidate[]): {
  winner: Candidate;
  reason: ExtractOutcome['selection_reason'];
} | null {
  const usable = candidates.filter((c) => c.textChars > 0);
  if (usable.length === 0) return null;
  const first = usable[0]!;
  if (usable.length === 1) return { winner: first, reason: 'only_candidate' };

  const bestText = usable.reduce((a, b) => (b.textChars > a.textChars ? b : a));
  const eligible = usable.filter((c) => c.textChars >= bestText.textChars * TEXT_TOLERANCE);
  const bestFigures = eligible.reduce((a, b) => {
    if (b.figureCount !== a.figureCount) return b.figureCount > a.figureCount ? b : a;
    return b.textChars > a.textChars ? b : a;
  });

  if (bestFigures.strategy === bestText.strategy) {
    return { winner: bestText, reason: 'most_text' };
  }
  return { winner: bestFigures, reason: 'figures_at_equal_text' };
}

export async function extract(
  rawHtml: string,
  url: string,
  upstream?: UpstreamExtraction | null,
): Promise<ExtractOutcome | null> {
  const up = upstreamCandidate(upstream ?? null);
  const rd = readabilityCandidate(rawHtml);
  const candidates = [up.candidate, rd].filter((c): c is Candidate => c !== null);

  const picked = selectCandidate(candidates);
  if (!picked) return null;

  // Stake placeholders on the WINNING content html, then convert to markdown.
  const { document } = parseHTML(`<div id="af-root">${picked.winner.contentHtml}</div>`);
  const root = document.querySelector('#af-root') as unknown as MinimalElement;
  const staked = stakeAssets(root, url, document as unknown as { createElement(t: string): MinimalElement });

  const stakedHtml = (document.querySelector('#af-root') as unknown as { innerHTML: string }).innerHTML;
  const markdown = newTurndown().turndown(stakedHtml);

  // From the PRE-staking html: staking rewrites <img src> to af:// placeholders, and
  // while it leaves anchors alone, reading links before any rewriting keeps the two
  // transformations independent of each other's ordering.
  const links = extractLinks(picked.winner.contentHtml, url);

  // Prefer the upstream metadata (it reads JSON-LD / OpenGraph), fall back to
  // Readability's own title when upstream produced nothing.
  return {
    strategy: picked.winner.strategy,
    selection_reason: picked.reason,
    candidates: candidates.map((c) => ({
      strategy: c.strategy,
      textChars: c.textChars,
      figureCount: c.figureCount,
    })),
    markdown,
    assets: staked.assets,
    uncapturableFigures: staked.uncapturable,
    title: up.title,
    lang: up.lang,
    byline: up.byline,
    declaredWordCount: up.declaredWordCount,
    isAccessibleForFree: up.isAccessibleForFree,
    links,
  };
}
