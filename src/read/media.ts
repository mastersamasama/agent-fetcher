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
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ReadOutcome, ReaderContext } from './types.js';
import { ReaderUnavailable } from './types.js';

export interface MediaOptions {
  /** Preferred subtitle languages, most wanted first. */
  langs?: string[];
  /** 0 disables the comment fetch, which is by far the slowest part. */
  maxComments?: number;
}

function runYtDlp(args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // `python -m yt_dlp` rather than the `yt-dlp` script: on Windows the console script is
    // frequently absent from PATH even when the package is installed.
    const child = spawn('python', ['-m', 'yt_dlp', ...args], { windowsHide: true });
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

export async function ytDlpAvailable(): Promise<string | null> {
  const r = await runYtDlp(['--version'], 15000);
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

export async function readMedia(ctx: ReaderContext, opts: MediaOptions = {}): Promise<ReadOutcome> {
  const langs = opts.langs ?? ['en'];
  const maxComments = opts.maxComments ?? 50;
  const version = await ytDlpAvailable();

  if (version) return readViaYtDlp(ctx, langs, maxComments, version);
  return readViaCaptionExtractor(ctx, langs);
}

async function readViaYtDlp(
  ctx: ReaderContext,
  langs: string[],
  maxComments: number,
  version: string,
): Promise<ReadOutcome> {
  const dir = await mkdtemp(join(tmpdir(), 'af-media-'));
  try {
    const args = [
      '--skip-download',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      langs.join(','),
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
      ...(ctx.proxy ? ['--proxy', ctx.proxy] : []),
      ctx.sourceUrl,
    ];
    const r = await runYtDlp(args, ctx.deadlineMs);

    const files = await readdir(dir).catch(() => [] as string[]);
    const infoFile = files.find((f) => f.endsWith('.info.json'));
    const vttFile = files.find((f) => f.endsWith('.vtt'));

    if (!infoFile && !vttFile) {
      // The measured failure mode, and it is almost never the tool: name the exit rather
      // than sending the caller to reinstall a dependency that is working.
      const botWall = /confirm you.{0,3}re not a bot|sign in to confirm/i.test(r.stderr);
      throw new ReaderUnavailable(
        botWall ? 'YouTube refused this exit IP' : 'yt-dlp returned nothing',
        botWall
          ? 'YouTube blocks datacentre and heavily-shared IPs. Route through a residential exit (af proxy) and retry; the tool itself is fine.'
          : r.stderr.split('\n').filter((l) => /ERROR/i.test(l)).slice(0, 2).join(' ') || 'no output and no error line',
      );
    }

    const info: InfoJson = infoFile ? (JSON.parse(await readFile(join(dir, infoFile), 'utf8')) as InfoJson) : {};
    const parts: string[] = [];
    if (info.title) parts.push(`# ${info.title}`);
    const facts = [
      info.channel ?? info.uploader,
      info.duration ? `${Math.floor(info.duration / 60)}m${info.duration % 60}s` : null,
      info.view_count ? `${info.view_count.toLocaleString('en-US')} views` : null,
      info.upload_date ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}` : null,
    ].filter(Boolean);
    if (facts.length) parts.push(`_${facts.join(' · ')}_`);
    if (info.description) parts.push(`## Description\n\n${info.description}`);

    let transcriptChars = 0;
    if (vttFile) {
      const md = vttToMarkdown(await readFile(join(dir, vttFile), 'utf8'));
      transcriptChars = md.length;
      parts.push(`## Transcript\n\n${md}`);
    } else {
      parts.push('## Transcript\n\n_No subtitle track was available for the requested languages._');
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
