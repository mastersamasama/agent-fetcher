import { setGlobalDispatcher, ProxyAgent } from 'undici';
setGlobalDispatcher(new ProxyAgent('http://127.0.0.1:7899'));
const ID='aircAruvnKk';
for (const [name, fn] of [
  ['caption-extractor', async()=>{const {getSubtitles}=await import('youtube-caption-extractor');
     const s=await getSubtitles({videoID:ID,lang:'en'});return {n:s.length,c:s.map(x=>x.text).join(' ').length,head:s.slice(0,2).map(x=>x.text).join(' ')};}],
  ['youtube-transcript', async()=>{const {YoutubeTranscript}=await import('youtube-transcript');
     const t=await YoutubeTranscript.fetchTranscript(ID);return {n:t.length,c:t.map(x=>x.text).join(' ').length,head:t.slice(0,2).map(x=>x.text).join(' ')};}],
  ['youtubei.js', async()=>{const {Innertube}=await import('youtubei.js');
     const yt=await Innertube.create({retrieve_player:false});const i=await yt.getInfo(ID);
     const tr=await i.getTranscript();const s=tr.transcript.content.body.initial_segments;
     return {n:s.length,c:s.map(x=>x.snippet.text).join(' ').length,head:s.slice(0,2).map(x=>x.snippet.text).join(' ')};}],
]) {
  try { const r=await fn(); console.log(`  ${name.padEnd(19)} segs=${String(r.n).padStart(5)} chars=${String(r.c).padStart(6)}  "${r.head.slice(0,50)}"`); }
  catch(e){ console.log(`  ${name.padEnd(19)} FAIL ${String(e.message??e).slice(0,70)}`); }
}
