/**
 * Media reader: subtitles and comments, currently YouTube.
 *
 * WHY yt-dlp IS PRIMARY, measured rather than assumed. Every candidate was run against the
 * same video (aircAruvnKk) through the same clean exit:
 *
 *   yt-dlp                     subtitles: VTT with timings, auto + translated tracks
 *                              comments:  50 of ~9196, THREADED (parent id), like counts,
 *                                         pinned/author flags, sortable
 *   youtube-caption-extractor  subtitles: 286 segments, 18430 chars, correct language
 *                              comments:  not supported
 *   youtube-transcript         subtitles: 216 segments — IN ARABIC. It has no reliable
 *                              language selection and silently returns whatever track it
 *                              finds, which is worse than failing.
 *   youtubei.js                subtitles: get_transcript fails even from a clean IP.
 *                              comments:  first page works, pagination throws.
 *
 * THE FINDING THAT MATTERS MOST: all four failed initially, and none of them were at fault.
 * yt-dlp reported "Sign in to confirm you're not a bot" — YouTube was refusing the exit IP.
 * Through a residential node every one of them behaved differently. So a media failure here
 * is far more likely to be exit reputation than a broken library, and the error text says so
 * rather than sending the caller to debug a dependency.
 *
 * by design: yt-dlp is an OPTIONAL dependency, like Camoufox. It is a Python binary, which
 * is a real cost; it is also the reference implementation, tracks YouTube's changes within
 * days, and is the only one of these that returns threaded comments at all.
 *
 * NOT YOUTUBE-SPECIFIC, and deliberately so. yt-dlp carries ~1750 extractors, and this
 * reader passes the URL straight through — bilibili, vimeo, niconico and the rest work with
 * no code here mentioning them. The two site-shaped problems both turned out to need no
 * per-site code either:
 *
 *   - bilibili returns `danmaku` (audience bullet comments, XML) where YouTube returns
 *     WebVTT. Handled by dispatching on the TRACK's own bytes — see read/subtitles.ts.
 *   - bilibili's AI subtitles are login-gated (the player shows 登入可享). yt-dlp's own
 *     extractor already reads player/v2, honours `need_login_subtitle` and converts the
 *     result to SRT — so af's existing session vault is the entire fix, exactly as it is
 *     for YouTube. Verified by reading yt-dlp's extractor source; not verifiable end to end
 *     here without a bilibili account.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ytDlpRunner } from './capability.js';
import type { ReadOutcome, ReaderContext } from './types.js';
import { ReaderUnavailable } from './types.js';
import { parseTrack } from './subtitles.js';

export interface MediaOptions {
  /** Preferred subtitle languages, most wanted first. */
  langs?: string[];
  /** 0 disables the comment fetch, which is by far the slowest part. */
  maxComments?: number;
  /**
   * Cookies from a stored session, in name->value form.
   *
   * WHY THIS IS HERE: measured over an hour of testing, a clean residential exit was
   * enough exactly once. After roughly ten requests every node — residential included —
   * came back with "Sign in to confirm you're not a bot", and disabling the comment API
   * changed nothing, so it is not one endpoint being touchy. yt-dlp's own error names the
   * fix: cookies. A signed-in session is not rate-limited the way an anonymous IP is.
   *
   * So the reliable path is `af login youtube.com --i-am-a-human` once, then
   * `af get <video> --session <id>` — which reuses machinery af already has rather than
   * inventing a YouTube-specific credential store.
   */
  cookies?: Record<string, string>;
}

function runYtDlp(
  runner: { cmd: string; prefix: string[] },
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // `python -m yt_dlp` rather than the `yt-dlp` script: on Windows the console script is
    // frequently absent from PATH even when the package is installed. When no Python module
    // is available, `runner` is af's own downloaded executable instead — resolved by the
    // caller so the download happens on a media READ and never on a plain page fetch.
    const child = spawn(runner.cmd, [...runner.prefix, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    timer.unref();
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: 'spawn_failed' });
    });
  });
}

export async function ytDlpAvailable(cacheDir: string): Promise<string | null> {
  // Resolving the runner is what may download it, so this is only ever reached from a
  // media read or an explicit capability question — never from a plain page fetch.
  const runner = await ytDlpRunner(cacheDir, (m) => process.stderr.write(`af: ${m}
`));
  if (!runner) return null;
  const r = await runYtDlp(runner, ['--version'], 15000);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * VTT to plain prose with timestamps kept as headings every so often.
 *
 * by design: the cue timings are REDUCED, not dropped. A caller quoting a video needs to
 * point at a moment, but a timestamp on every one of 286 cues is noise that swamps the
 * text. One marker per ~30s keeps the ability to cite without drowning the transcript.
 */
export function vttToMarkdown(vtt: string, markerEverySec = 30): string {
  const lines = vtt.split(/\r?\n/);
  const out: string[] = [];
  let lastMarker = -markerEverySec;
  let pending: string | null = null;
  const seen = new Set<string>();

  for (const line of lines) {
    const m = line.match(/^(\d{2}):(\d{2}):(\d{2})\.\d{3}\s+-->/);
    if (m) {
      pending = null;
      const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if (sec - lastMarker >= markerEverySec) {
        out.push(`\n**[${m[1]}:${m[2]}:${m[3]}]**`);
        lastMarker = sec;
      }
      continue;
    }
    if (!line.trim() || /^(WEBVTT|Kind:|Language:|NOTE\b)/.test(line)) continue;
    // Auto-generated VTT repeats each line as a rolling caption; without dedup the
    // transcript comes out roughly doubled.
    const text = line.replace(/<[^>]*>/g, '').trim();
    if (!text || text === pending || seen.has(text)) continue;
    seen.add(text);
    pending = text;
    out.push(text);
  }
  return out.join(' ').replace(/\s+\n/g, '\n').replace(/ {2,}/g, ' ').trim();
}

interface InfoJson {
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  view_count?: number;
  upload_date?: string;
  description?: string;
  comment_count?: number;
  webpage_url?: string;
  comments?: Array<{
    text?: string;
    author?: string;
    like_count?: number;
    parent?: string;
    id?: string;
    is_pinned?: boolean;
    author_is_uploader?: boolean;
  }>;
}

function renderComments(info: InfoJson, limit: number): string[] {
  const all = info.comments ?? [];
  if (all.length === 0) return [];
  const top = all.filter((c) => !c.parent || c.parent === 'root');
  const repliesOf = new Map<string, typeof all>();
  for (const c of all) {
    if (c.parent && c.parent !== 'root') {
      const list = repliesOf.get(c.parent) ?? [];
      list.push(c);
      repliesOf.set(c.parent, list);
    }
  }
  const out = [`## Comments (${all.length} fetched of ${info.comment_count ?? '?'} reported)`];
  for (const c of top.slice(0, limit)) {
    const flags = [c.is_pinned ? 'pinned' : null, c.author_is_uploader ? 'uploader' : null].filter(Boolean).join(', ');
    out.push(
      `- **${c.author ?? 'anonymous'}**${flags ? ` _(${flags})_` : ''} — ${c.like_count ?? 0} likes\n  ${(c.text ?? '').replace(/\n+/g, ' ')}`,
    );
    // Replies are nested rather than flattened: a comment thread's meaning is usually the
    // disagreement in the replies, and a flat list loses which reply answers what.
    for (const r of (repliesOf.get(c.id ?? '') ?? []).slice(0, 3)) {
      out.push(`  - ↳ **${r.author ?? 'anonymous'}** — ${r.like_count ?? 0} likes\n    ${(r.text ?? '').replace(/\n+/g, ' ')}`);
    }
  }
  return out;
}

/**
 * Netscape cookie jar, which is the only format yt-dlp reads.
 *
 * by design: written to a temp file that is deleted in a `finally`. These are session
 * cookies for a logged-in account; leaving them on disk under a predictable name would
 * make af's own cache a credential store that nothing cleans up.
 */
function cookieJar(cookies: Record<string, string>, host: string): string {
  const lines = ['# Netscape HTTP Cookie File', '# Written by af; deleted immediately after use.'];
  // A leading dot makes the cookie apply to subdomains, which YouTube needs
  // (www.youtube.com, m.youtube.com and youtubei endpoints all read the same session).
  const domain = host.startsWith('.') ? host : `.${host.replace(/^www\./, '')}`;
  const expiry = Math.floor(Date.now() / 1000) + 86400 * 30;
  for (const [name, value] of Object.entries(cookies)) {
    lines.push([domain, 'TRUE', '/', 'TRUE', String(expiry), name, value].join('\t'));
  }
  return lines.join('\n') + '\n';
}

export async function readMedia(ctx: ReaderContext, opts: MediaOptions = {}): Promise<ReadOutcome> {
  const langs = opts.langs ?? ['en'];
  const maxComments = opts.maxComments ?? 50;
  const version = await ytDlpAvailable(ctx.cacheDir ?? '');

  if (version) return readViaYtDlp(ctx, langs, maxComments, version, opts.cookies);
  return readViaCaptionExtractor(ctx, langs);
}

async function readViaYtDlp(
  ctx: ReaderContext,
  langs: string[],
  maxComments: number,
  version: string,
  cookies?: Record<string, string>,
): Promise<ReadOutcome> {
  const dir = await mkdtemp(join(tmpdir(), 'af-media-'));
  let cookieFile: string | null = null;
  try {
    if (cookies && Object.keys(cookies).length > 0) {
      cookieFile = join(dir, 'cookies.txt');
      const host = (() => {
        try {
          return new URL(ctx.sourceUrl).hostname;
        } catch {
          return 'youtube.com';
        }
      })();
      await writeFile(cookieFile, cookieJar(cookies, host), 'utf8');
    }
    const args = [
      '--skip-download',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      // `danmaku` is appended because bilibili's only anonymous track is named that, and a
      // strict `en`/`zh` filter excludes it — leaving a video that plainly has content
      // reported as having none.
      [...langs, 'danmaku'].join(','),
      '--sub-format',
      'vtt',
      '--write-info-json',
      // Measured: without a JS runtime yt-dlp warns that extraction is deprecated and some
      // formats go missing. `node` is already required by af, so this costs nothing —
      // deno is only yt-dlp's DEFAULT, not its only option.
      '--js-runtimes',
      'node',
      '-o',
      join(dir, '%(id)s.%(ext)s'),
      ...(maxComments > 0
        ? ['--write-comments', '--extractor-args', `youtube:comment_sort=top;max_comments=${maxComments},all,${maxComments}`]
        : []),
      ...(cookieFile ? ['--cookies', cookieFile] : []),
      ...(ctx.proxy ? ['--proxy', ctx.proxy] : []),
      ctx.sourceUrl,
    ];
    const runner = await ytDlpRunner(ctx.cacheDir ?? '', (m) => process.stderr.write(`af: ${m}
`));
    if (!runner) {
      throw new ReaderUnavailable(
        'yt-dlp',
        'af could not find or fetch yt-dlp for this platform. Install it (pip install yt-dlp) or set AF_YTDLP_PATH.',
      );
    }
    const r = await runYtDlp(runner, args, ctx.deadlineMs);

    const files = await readdir(dir).catch(() => [] as string[]);
    const infoFile = files.find((f) => f.endsWith('.info.json'));
    const anyTrack = files.some((f) => /\.(vtt|srt|xml|json3?)$/i.test(f));

    if (!infoFile && !anyTrack) {
      // The measured failure mode, and it is almost never the tool: name the exit rather
      // than sending the caller to reinstall a dependency that is working.
      const botWall = /confirm you.{0,3}re not a bot|sign in to confirm/i.test(r.stderr);
      throw new ReaderUnavailable(
        botWall ? 'YouTube demanded a signed-in session' : 'yt-dlp returned nothing',
        botWall
          ? cookieFile
            ? 'A session was supplied and YouTube still refused. The stored cookies are probably stale — sign in again with `af login https://www.youtube.com --i-am-a-human`.'
            : // Measured: a clean residential exit worked once, then every node was refused
              // after about ten requests. The exit helps; the session is what actually holds.
              'YouTube rate-limits anonymous requests by IP, and a fresh exit only buys a handful. Run `af login https://www.youtube.com --i-am-a-human` once, then pass --session <id>. Routing through a residential exit (af proxy use) helps but is not sufficient on its own.'
          : r.stderr.split('\n').filter((l) => /ERROR/i.test(l)).slice(0, 2).join(' ') || 'no output and no error line',
      );
    }

    const info: InfoJson = infoFile ? (JSON.parse(await readFile(join(dir, infoFile), 'utf8')) as InfoJson) : {};
    const parts: string[] = [];
    if (info.title) parts.push(`# ${info.title}`);
    const facts = [
      info.channel ?? info.uploader,
      info.duration ? `${Math.floor(info.duration / 60)}m${Math.round(info.duration % 60)}s` : null,
      info.view_count ? `${info.view_count.toLocaleString('en-US')} views` : null,
      info.upload_date ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}` : null,
    ].filter(Boolean);
    if (facts.length) parts.push(`_${facts.join(' · ')}_`);
    if (info.description) parts.push(`## Description\n\n${info.description}`);

    // EVERY track, not just the first. A video can carry a transcript AND audience
    // commentary, and they answer different questions — "what does this say" versus "what
    // did people think". Picking one silently answers the wrong one half the time.
    let transcriptChars = 0;
    const trackFiles = files.filter((f) => /\.(vtt|srt|xml|json3?)$/i.test(f));
    const rendered: string[] = [];
    for (const f of trackFiles) {
      const track = parseTrack(f, await readFile(join(dir, f), 'utf8'));
      if (!track) continue;
      transcriptChars += track.markdown.length;
      rendered.push(`## ${track.heading}\n\n${track.markdown}`);
    }
    if (rendered.length > 0) {
      parts.push(...rendered);
    } else {
      // Named precisely, because "no subtitles" and "subtitles exist but need an account"
      // send the user to completely different actions.
      const needsLogin = /only available when logged in|need_login_subtitle/i.test(r.stderr);
      parts.push(
        needsLogin
          ? '## Transcript\n\n_This site gates its subtitles behind a login. Run `af login <site> --i-am-a-human` once, then retry with `--session <id>`._'
          : '## Transcript\n\n_No subtitle track was available for the requested languages._',
      );
    }
    parts.push(...renderComments(info, maxComments));

    return {
      format: 'media',
      reader: `yt-dlp ${version}`,
      markdown: parts.join('\n\n'),
      assets: [],
      links: [],
      title: info.title ?? null,
      lang: null,
      byline: info.channel ?? info.uploader ?? null,
      meta: {
        duration_sec: info.duration ?? 0,
        views: info.view_count ?? 0,
        transcript_chars: transcriptChars,
        comments_fetched: (info.comments ?? []).length,
        comments_reported: info.comment_count ?? 0,
      },
      emptyReason: transcriptChars === 0 && (info.comments ?? []).length === 0 ? 'no_text_layer' : null,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Pure-npm fallback: subtitles only.
 *
 * by design: it reports the comment gap rather than staying silent about it. Measured, the
 * only maintained npm option for comments is youtubei.js, whose pagination throws — and
 * youtube-comment-scraper was last published in 2022 at 62 downloads a month. Pretending
 * comments are merely "unavailable" would read as a property of the video.
 */
async function readViaCaptionExtractor(ctx: ReaderContext, langs: string[]): Promise<ReadOutcome> {
  const { getSubtitles } = (await import('youtube-caption-extractor')) as {
    getSubtitles(o: { videoID: string; lang?: string }): Promise<Array<{ start: string; dur: string; text: string }>>;
  };
  const id = videoIdOf(ctx.sourceUrl);
  if (!id) throw new ReaderUnavailable('the video id', `could not be read out of ${ctx.sourceUrl}`);

  let subs: Array<{ start: string; text: string }> = [];
  let usedLang = '';
  for (const lang of langs) {
    try {
      subs = await getSubtitles({ videoID: id, lang });
      if (subs.length > 0) {
        usedLang = lang;
        break;
      }
    } catch {
      /* try the next language */
    }
  }
  if (subs.length === 0) {
    throw new ReaderUnavailable(
      'subtitles',
      'yt-dlp is not installed and the fallback found no track. Install yt-dlp (pip install yt-dlp) for auto-generated subtitles and comments, and check the exit IP — YouTube refuses datacentre addresses.',
    );
  }

  const parts = ['## Transcript', ''];
  let last = -30;
  for (const s of subs) {
    const t = Number(s.start);
    if (t - last >= 30) {
      const mm = String(Math.floor(t / 60)).padStart(2, '0');
      const ss = String(Math.floor(t % 60)).padStart(2, '0');
      parts.push(`\n**[00:${mm}:${ss}]**`);
      last = t;
    }
    parts.push(s.text);
  }
  parts.push(
    '\n## Comments\n\n_Not available: comments need yt-dlp, and no maintained npm package returns them. Install yt-dlp (pip install yt-dlp) to include them._',
  );

  return {
    format: 'media',
    reader: 'youtube-caption-extractor',
    markdown: parts.join(' ').replace(/\s+\n/g, '\n').trim(),
    assets: [],
    links: [],
    title: null,
    lang: usedLang || null,
    byline: null,
    meta: { segments: subs.length, transcript_chars: subs.map((s) => s.text).join(' ').length, comments_fetched: 0 },
    emptyReason: null,
  };
}

export function videoIdOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname.replace(/^www\./, '') === 'youtu.be') return u.pathname.slice(1) || null;
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}
