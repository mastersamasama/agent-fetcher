/**
 * Subtitle track parsing.
 *
 * WHY THIS IS A DISPATCH AND NOT ONE PARSER: "subtitles" is not one format and, on some
 * sites, not one KIND of thing. Measured on bilibili, the only track yt-dlp returns for a
 * popular video is `danmaku` — 600 entries of XML. Feeding that to a WebVTT parser yields
 * an empty transcript and a caller who concludes the video has no captions.
 *
 * More importantly, danmaku is not a transcript at all: it is the audience talking over the
 * video, timestamped to the moment they reacted. Rendering it under a "Transcript" heading
 * would misrepresent what it is, so it gets its own heading and its own name. Someone
 * asking "what does this video say" and someone asking "what did people think of it" are
 * asking different questions, and this is the difference between answering the right one
 * and the wrong one.
 */

export type TrackKind = 'transcript' | 'audience_comments';

export interface ParsedTrack {
  kind: TrackKind;
  /** Heading the markdown should use, so the caller never has to map format to meaning. */
  heading: string;
  markdown: string;
  entries: number;
  format: 'vtt' | 'srt' | 'danmaku' | 'json3';
}

/** Which parser a downloaded subtitle file needs, decided from its own bytes. */
export function detectTrackFormat(filename: string, body: string): ParsedTrack['format'] | null {
  const head = body.slice(0, 400);
  if (/^WEBVTT/m.test(head)) return 'vtt';
  // Checked before generic XML: a danmaku file is XML whose payload is <d p="...">.
  if (/<i>[\s\S]*<d\s+p=/.test(head) || /\.danmaku\.xml$/i.test(filename)) return 'danmaku';
  if (/^\s*\d+\s*\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->/m.test(head)) return 'srt';
  if (/"events"\s*:/.test(head) && /"tStartMs"/.test(head)) return 'json3';
  return null;
}

function timeMarker(sec: number): string {
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(Math.floor(sec % 60)).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

/**
 * Collapse timed cues into prose with a marker every `everySec`.
 *
 * by design: the timings are REDUCED, not dropped. A caller quoting a video needs to point
 * at a moment, but a timestamp on all 286 cues is noise that swamps the text.
 */
function renderCues(cues: Array<{ sec: number; text: string }>, everySec: number): string {
  const out: string[] = [];
  let last = -everySec;
  const seen = new Set<string>();
  let previous = '';
  for (const c of cues) {
    const text = c.text.trim();
    // Auto-generated tracks repeat each line as a rolling caption; without dedup the
    // transcript comes out roughly doubled.
    if (!text || text === previous || seen.has(text)) continue;
    seen.add(text);
    previous = text;
    if (c.sec - last >= everySec) {
      out.push(`\n**[${timeMarker(c.sec)}]**`);
      last = c.sec;
    }
    out.push(text);
  }
  return out.join(' ').replace(/\s+\n/g, '\n').replace(/ {2,}/g, ' ').trim();
}

export function parseVtt(body: string): Array<{ sec: number; text: string }> {
  const cues: Array<{ sec: number; text: string }> = [];
  let sec = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^(\d{2}):(\d{2}):(\d{2})\.\d{3}\s+-->/);
    if (m) {
      sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      continue;
    }
    if (!line.trim() || /^(WEBVTT|Kind:|Language:|NOTE\b)/.test(line)) continue;
    cues.push({ sec, text: line.replace(/<[^>]*>/g, '') });
  }
  return cues;
}

export function parseSrt(body: string): Array<{ sec: number; text: string }> {
  const cues: Array<{ sec: number; text: string }> = [];
  let sec = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^(\d{2}):(\d{2}):(\d{2}),\d{3}\s+-->/);
    if (m) {
      sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      continue;
    }
    if (!line.trim() || /^\d+$/.test(line.trim())) continue;
    cues.push({ sec, text: line });
  }
  return cues;
}

/**
 * bilibili danmaku: `<d p="time,type,size,colour,unix,pool,userhash,dbid,...">text</d>`.
 *
 * by design: parsed with a regex rather than an XML parser. The payload is a flat list of
 * one element type with no nesting, attributes or namespaces to speak of, so a parser
 * dependency would buy nothing; and these files run to thousands of entries, where a DOM
 * costs real memory for a document that is read once, top to bottom.
 */
export function parseDanmaku(body: string): Array<{ sec: number; text: string }> {
  const out: Array<{ sec: number; text: string }> = [];
  for (const m of body.matchAll(/<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g)) {
    const sec = Number(m[1]!.split(',')[0]);
    if (!Number.isFinite(sec)) continue;
    const text = m[2]!
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
      .trim();
    if (text) out.push({ sec, text });
  }
  // Danmaku arrives in the order it was POSTED, not the order it appears in the video.
  // Sorting is what turns it into a readable timeline of reactions.
  return out.sort((a, b) => a.sec - b.sec);
}

export function parseJson3(body: string): Array<{ sec: number; text: string }> {
  try {
    const j = JSON.parse(body) as { events?: Array<{ tStartMs?: number; segs?: Array<{ utf8?: string }> }> };
    return (j.events ?? [])
      .filter((e) => e.segs)
      .map((e) => ({ sec: Math.floor((e.tStartMs ?? 0) / 1000), text: (e.segs ?? []).map((s) => s.utf8 ?? '').join('') }))
      .filter((c) => c.text.trim());
  } catch {
    return [];
  }
}

export function parseTrack(filename: string, body: string): ParsedTrack | null {
  const format = detectTrackFormat(filename, body);
  if (!format) return null;

  if (format === 'danmaku') {
    const cues = parseDanmaku(body);
    if (cues.length === 0) return null;
    // A denser marker than a transcript gets: danmaku is bursty, and the interesting
    // question is usually "what were people saying at THIS moment".
    return {
      kind: 'audience_comments',
      heading: 'Audience comments over time (danmaku)',
      markdown: renderCues(cues, 15),
      entries: cues.length,
      format,
    };
  }

  const cues =
    format === 'vtt' ? parseVtt(body) : format === 'srt' ? parseSrt(body) : parseJson3(body);
  if (cues.length === 0) return null;
  return { kind: 'transcript', heading: 'Transcript', markdown: renderCues(cues, 30), entries: cues.length, format };
}
