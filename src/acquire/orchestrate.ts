/**
 * The acquisition matrix: identity axis x transport axis.
 *
 * Traversal order and the reason for it:
 *   ① ② ③   walk every exit at the CURRENT transport stage first
 *   ④ ...    then step up a stage, restarting from the LEAST-FAILED exit
 *
 * Identity first because it is the cheapest variable and, on a challenge, the most
 * effective one. Restarting from the least-failed exit on a transport step-up because
 * the alternative — row-major traversal — puts the expensive stage on the exit the
 * cheap stage already burned, which is exactly the mistake this matrix exists to
 * avoid.
 *
 * An empty extraction is the one case that skips the identity axis entirely: a
 * client-rendered shell is a missing capability, not a damaged reputation, so
 * spending clean exits on it wastes the cheapest thing we have.
 *
 * HONEST LIMITATION, recorded in provenance rather than glossed: the HTTP stage runs
 * through @teng-lin/agent-fetch, whose options accept a TLS preset and cookies but no
 * arbitrary headers. The persona's declared UA, Accept-Language and Client Hints
 * therefore CANNOT be applied there — httpcloak derives a coherent UA from the preset
 * itself. The persona still governs which preset is chosen, cookie carry-over and
 * identity-bound cookie dropping, and it fully governs the browser stages. Anything
 * else would be a claim the transport cannot honour.
 */
import { transportFetch } from '../transport/client.js';
import { browserFetch, browserAvailability, profileDir, type BrowserSession } from './browser.js';
import { stealthFetch, stealthAvailability } from './stealth.js';
import { classify, escalationAdvice, type Classification } from './detect.js';
import { ExitPool, mintPersona, rotate, type ExitIdentity, type Persona } from './persona.js';
import { LadderMemory, exitClass, stageRank, type StageClass } from './ladder.js';
import { extract, type ExtractOutcome, type UpstreamExtraction } from '../transform/extract.js';

export interface Attempt {
  stage: StageClass;
  exit: string;
  result: 'ok' | 'blocked' | 'error';
  reason: string | null;
  /** What the persona could actually impose at this stage. */
  persona_applied: 'preset_only' | 'browser_observed' | 'none';
  persona_id: string;
  tookMs: number;
}

export interface AcquireInput {
  url: string;
  host: string;
  deadlineMs: number;
  maxStage: StageClass;
  /** Cookies from a stored session, already filtered to this host. */
  sessionCookies?: Record<string, string> | undefined;
  cacheDir: string;
  exitPool: ExitPool;
  ladder: LadderMemory;
  /** Escape hatch for the gated top stage; never inferred. */
  allowChallenge: boolean;
  onNotice?: (msg: string) => void;
  /**
   * Reused across a batch so an 8.5s browser cold start is paid once, not per URL.
   * Absent for a single fetch, where a throwaway context is simpler.
   */
  browserSession?: BrowserSession | undefined;
}

export interface AcquireOutput {
  ok: boolean;
  rawHtml: string;
  finalUrl: string;
  status: number | null;
  stageUsed: StageClass;
  outcome: ExtractOutcome | null;
  classification: Classification;
  attempts: Attempt[];
  persona: Persona;
  identityAxis: 'available' | 'degenerate';
  ladderStart: { stage: StageClass; reason: string; clamped: boolean };
  observedUserAgent: string | null;
  /**
   * The upstream extractor that ran, e.g. `pdf-parse`.
   *
   * by design: surfaced so a caller can distinguish a FORMAT it cannot read from a page it
   * merely failed to extract. Both arrive as an empty body and they need opposite next
   * actions — one says try a browser, the other says a browser cannot help.
   */
  upstreamMethod: string | null;
}

interface StageResult {
  ok: boolean;
  status: number | null;
  finalUrl: string;
  html: string;
  error: string | null;
  observedUserAgent: string | null;
  personaApplied: Attempt['persona_applied'];
  /**
   * Only the HTTP stage carries one — the transport worker computes it for free.
   * Browser stages return raw HTML alone, so extraction there has one candidate.
   */
  upstream?: UpstreamExtraction | null;
}

async function runStage(
  stage: StageClass,
  url: string,
  persona: Persona,
  input: AcquireInput,
): Promise<StageResult> {
  const proxy = persona.exit.url ?? undefined;

  if (stage === 'http') {
    try {
      const r = await transportFetch({
        url,
        timeout: input.deadlineMs,
        includeRawHtml: true,
        // The persona chooses the preset; httpcloak derives a coherent UA from it.
        preset: persona.declared.tlsProfile,
        ...(proxy ? { proxy } : {}),
        ...(Object.keys(persona.cookies).length ? { cookies: persona.cookies } : {}),
      });
      return {
        ok: Boolean(r.rawHtml),
        status: r.statusCode,
        finalUrl: r.url,
        html: r.rawHtml ?? '',
        error: r.rawHtml ? null : (r.error ?? 'no_body'),
        observedUserAgent: null,
        personaApplied: 'preset_only',
        // Free of charge: the worker already ran the upstream extractor, so its
        // candidate travels back as data rather than being recomputed here.
        upstream: {
          contentHtml: r.content,
          method: r.extractionMethod,
          title: r.title,
          lang: r.lang,
          byline: r.byline,
          declaredWordCount: r.declaredWordCount,
          isAccessibleForFree: r.isAccessibleForFree,
        },
      };
    } catch (e) {
      return {
        ok: false,
        status: null,
        finalUrl: url,
        html: '',
        error: String(e).slice(0, 160),
        observedUserAgent: null,
        personaApplied: 'preset_only',
      };
    }
  }

  if (stage === 'browser') {
    const un = await browserAvailability();
    if (un) {
      return { ok: false, status: null, finalUrl: url, html: '', error: un.reason, observedUserAgent: null, personaApplied: 'none' };
    }
    input.onNotice?.('escalating to the browser stage — this opens a VISIBLE window and is slow');
    const b = input.browserSession
      ? await input.browserSession.fetch(url, 'networkidle')
      : await browserFetch(url, {
          userDataDir: profileDir(input.cacheDir, 0),
          timeoutMs: Math.max(30_000, input.deadlineMs),
          proxy,
          waitUntil: 'networkidle',
        });
    return { ...b, personaApplied: 'browser_observed' };
  }

  // stealth
  const un = await stealthAvailability();
  if (un) {
    return { ok: false, status: null, finalUrl: url, html: '', error: un.reason, observedUserAgent: null, personaApplied: 'none' };
  }
  input.onNotice?.('escalating to the stealth stage — slowest path, opens a window');
  const s = await stealthFetch(url, {
    timeoutMs: Math.max(60_000, input.deadlineMs),
    proxy,
    region: persona.exit.region,
  });
  return { ...s, personaApplied: 'browser_observed' };
}

/** Extract and classify one stage result. */
async function evaluate(r: StageResult, sessionAttached: boolean) {
  const outcome = r.html ? await extract(r.html, r.finalUrl, r.upstream ?? null) : null;
  const text = outcome?.markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '') ?? '';
  const cls = classify({
    status: r.status ?? 0,
    headers: {},
    rawHtml: r.html,
    extractedText: text,
    declaredWordCount: outcome?.declaredWordCount ?? null,
    extractedWordCount: null,
    isAccessibleForFree: outcome?.isAccessibleForFree ?? null,
  });
  return { outcome, text, cls, sessionAttached };
}

export async function acquire(input: AcquireInput): Promise<AcquireOutput> {
  const ec0 = exitClass(input.exitPool.best(input.host).id, input.exitPool.best(input.host).url !== null);
  // The top stage is gated: a remembered stealth verdict must not route around the flag.
  const permitted: StageClass = input.allowChallenge ? input.maxStage : (stageRank(input.maxStage) > 1 ? 'browser' : input.maxStage);
  const start = await input.ladder.startStage(input.host, input.url, ec0, permitted);

  const attempts: Attempt[] = [];
  const usedExits = new Set<string>();
  let exit: ExitIdentity = input.exitPool.best(input.host);
  let persona = mintPersona({
    host: input.host,
    exit,
    ...(input.sessionCookies ? { inheritCookies: input.sessionCookies } : {}),
  });

  let upstreamMethod: string | null = null;
  let stage: StageClass = start.stage;
  let best: {
    r: StageResult;
    ev: Awaited<ReturnType<typeof evaluate>>;
    stage: StageClass;
  } | null = null;

  const deadlineAt = Date.now() + Math.max(input.deadlineMs, 5000) * 3;

  for (;;) {
    const t0 = Date.now();
    usedExits.add(exit.id);
    const r = await runStage(stage, input.url, persona, input);
    const ev = await evaluate(r, Boolean(input.sessionCookies));
    const advice = escalationAdvice(ev.cls, ev.outcome?.uncapturableFigures ?? 0);

    attempts.push({
      stage,
      exit: exit.id,
      result: r.ok ? (ev.cls.kind === 'challenge' ? 'blocked' : 'ok') : 'error',
      reason: r.error ?? (ev.cls.kind === 'ok' ? null : ev.cls.kind),
      persona_applied: r.personaApplied,
      persona_id: persona.id,
      tookMs: Date.now() - t0,
    });

    // Keep the richest result seen so far, so an escalation that returns less does
    // not lose what we already had.
    if (r.ok && (!best || ev.text.length > best.ev.text.length)) best = { r, ev, stage };

    // STICKY across the ladder. The http stage is the only one that reports an upstream
    // extraction method, so escalating past it discards the single piece of evidence that
    // says "this is a PDF" — after which the empty body is indistinguishable from a
    // client-rendered page, which is exactly the wrong diagnosis.
    if (r.upstream?.method) upstreamMethod = r.upstream.method;

    // A PDF is terminal: no browser and no stealth engine extracts PDF text either, so
    // escalating spends the two most expensive stages to obtain the same nothing. Measured
    // before this existed: a PDF fetch opened a real Chrome window on the way to failing.
    if (upstreamMethod === 'pdf-parse') break;

    if (ev.cls.kind === 'challenge') input.exitPool.markBlocked(input.host, exit.id);
    else if (r.ok) input.exitPool.markOk(input.host, exit.id);

    if (!advice.escalate) break;
    if (Date.now() > deadlineAt) {
      attempts.push({
        stage,
        exit: exit.id,
        result: 'error',
        reason: 'global_deadline',
        persona_applied: 'none',
        persona_id: persona.id,
        tookMs: 0,
      });
      break;
    }

    if (advice.axis === 'identity') {
      const nextExit = input.exitPool.next(input.host, usedExits);
      if (nextExit) {
        exit = nextExit;
        // Both axes mint: the same fingerprint from a new address is a worse signal
        // than not rotating at all.
        persona = rotate(persona, { exit });
        continue;
      }
      // Identity axis exhausted; fall through to a transport step-up.
    }

    const nextStage = STAGE_UP[stage];
    if (!nextStage || stageRank(nextStage) > stageRank(permitted)) break;
    stage = nextStage;
    usedExits.clear();
    // Restart from the least-failed exit rather than continuing on a burned one.
    exit = input.exitPool.best(input.host);
    usedExits.add(exit.id);
    persona = rotate(persona, { exit, crossTransport: true });
  }

  const chosen = best ?? { r: await Promise.resolve(emptyStage(input.url)), ev: await evaluate(emptyStage(input.url), false), stage: start.stage };

  await input.ladder.record(input.host, input.url, exitClass(exit.id, exit.url !== null), {
    stage: chosen.stage,
    ok: chosen.ev.cls.kind === 'ok' || chosen.ev.cls.kind === 'soft_degraded',
    reason: chosen.ev.cls.kind,
  });

  return {
    ok: chosen.r.ok,
    rawHtml: chosen.r.html,
    finalUrl: chosen.r.finalUrl,
    status: chosen.r.status,
    stageUsed: chosen.stage,
    outcome: chosen.ev.outcome,
    classification: chosen.ev.cls,
    attempts,
    persona,
    identityAxis: input.exitPool.degenerate() ? 'degenerate' : 'available',
    ladderStart: { stage: start.stage, reason: start.reason, clamped: start.clamped },
    observedUserAgent: chosen.r.observedUserAgent,
    // Threaded out so the caller can tell a format it cannot read from a page it merely
    // failed to extract. Those need opposite next actions and are otherwise identical:
    // both arrive as an empty body.
    upstreamMethod,
  };
}

const STAGE_UP: Partial<Record<StageClass, StageClass>> = { http: 'browser', browser: 'stealth' };

function emptyStage(url: string): StageResult {
  return {
    ok: false,
    status: null,
    finalUrl: url,
    html: '',
    error: 'all_stages_failed',
    observedUserAgent: null,
    personaApplied: 'none',
  };
}
