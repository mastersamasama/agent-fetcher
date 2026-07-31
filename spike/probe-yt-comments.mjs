import { setGlobalDispatcher, ProxyAgent } from 'undici';
setGlobalDispatcher(new ProxyAgent('http://127.0.0.1:7899'));
const { Innertube } = await import('youtubei.js');
const yt = await Innertube.create({ retrieve_player: false });
let c = await yt.getComments('aircAruvnKk');
let all = c.contents.length, pages = 1;
while (c.has_continuation && pages < 3) { c = await c.getContinuation(); all += c.contents.length; pages++; }
console.log('  youtubei.js comments:', all, '| pages:', pages, '| declared:', '(header)');
