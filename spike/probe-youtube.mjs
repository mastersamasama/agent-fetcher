// Which YouTube caption path actually works TODAY, across video kinds?
// Download counts cannot answer this: every one of these scrapes an undocumented
// endpoint, so the only evidence that counts is running them on real videos right now.
const VIDEOS = [
  ['3blue1brown (manual EN captions)', 'aircAruvnKk'],
  ['Google I/O keynote (auto captions)', 'ByN5MYd7-Vg'],
  ['TED talk (many translations)', 'iCvmsMzlF7o'],
  ['CJK content', 'Uo3cL4nrGOk'],
];

async function viaCaptionExtractor(id) {
  const { getSubtitles } = await import('youtube-caption-extractor');
  const subs = await getSubtitles({ videoID: id, lang: 'en' });
  const text = subs.map((s) => s.text).join(' ');
  return { segments: subs.length, chars: text.length, timed: subs[0]?.start !== undefined, head: text.slice(0, 70) };
}

async function viaTranscript(id) {
  const { YoutubeTranscript } = await import('youtube-transcript');
  const t = await YoutubeTranscript.fetchTranscript(id);
  const text = t.map((s) => s.text).join(' ');
  return { segments: t.length, chars: text.length, timed: t[0]?.offset !== undefined, head: text.slice(0, 70) };
}

async function viaInnertube(id) {
  const { Innertube } = await import('youtubei.js');
  const yt = await Innertube.create({ retrieve_player: false });
  const info = await yt.getInfo(id);
  const tr = await info.getTranscript();
  const segs = tr.transcript.content.body.initial_segments;
  const text = segs.map((s) => s.snippet.text).join(' ');
  return { segments: segs.length, chars: text.length, timed: segs[0]?.start_ms !== undefined, head: text.slice(0, 70) };
}

const impls = [
  ['caption-extractor', viaCaptionExtractor],
  ['youtube-transcript', viaTranscript],
  ['youtubei.js', viaInnertube],
];

for (const [label, id] of VIDEOS) {
  console.log(`\n### ${label}  (${id})`);
  for (const [name, fn] of impls) {
    try {
      const r = await fn(id);
      console.log(
        `  ${name.padEnd(19)} segs=${String(r.segments).padStart(5)}  chars=${String(r.chars).padStart(6)}  timed=${r.timed}`,
      );
      if (r.chars > 0) console.log(`  ${' '.repeat(19)} "${r.head.replace(/\s+/g, ' ')}"`);
    } catch (e) {
      console.log(`  ${name.padEnd(19)} FAIL ${String(e.message ?? e).slice(0, 80)}`);
    }
  }
}
