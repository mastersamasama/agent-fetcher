/**
 * Subscription parsing, redaction, and the mihomo config.
 *
 * The redaction tests are the ones that matter most: a subscription URL's token IS the
 * account, and `af proxy sub ls` has to be safe to paste into a bug report.
 */
import { describe, it, expect } from 'vitest';
import {
  parseSsUri,
  parseSubscription,
  redactUrl,
  tokenFingerprint,
  subscriptionId,
  isResidential,
} from '../proxy/subscription.js';
import { buildConfig, AF_MIXED_PORT, AF_CONTROLLER_PORT, GROUP_NAME } from '../proxy/mihomo.js';
import { sniff, isMediaUrl } from '../read/sniff.js';
import { vttToMarkdown } from '../read/media.js';
import { describeShape } from '../transform/structured.js';
import { chooseAsset, extractBinary, MIHOMO_VERSION, YTDLP } from '../proxy/download.js';
import { gzipSync } from 'node:zlib';

// Shape taken verbatim from the measured subscription, with the credentials replaced.
const SS = `ss://${Buffer.from('aes-128-gcm:secretpassword').toString('base64')}@node.example.test:9527/?plugin=simple-obfs%3Bobfs%3Dhttp%3Bobfs-host%3Dcdn.example.com#%F0%9F%87%AD%F0%9F%87%B0%20Hong%20Kong`;

describe('parseSsUri', () => {
  it('reads cipher, password, host, port and the display name', () => {
    const n = parseSsUri(SS)!;
    expect(n.type).toBe('ss');
    expect(n.cipher).toBe('aes-128-gcm');
    expect(n.password).toBe('secretpassword');
    expect(n.server).toBe('node.example.test');
    expect(n.port).toBe(9527);
    // Percent-encoded, emoji-bearing names are the norm, not the exception.
    expect(n.name).toBe('🇭🇰 Hong Kong');
  });

  it('translates simple-obfs into the plugin form mihomo expects', () => {
    const n = parseSsUri(SS)!;
    expect(n.plugin).toBe('obfs');
    expect(n['plugin-opts']).toEqual({ mode: 'http', host: 'cdn.example.com' });
  });

  it('rejects anything that is not a usable node', () => {
    expect(parseSsUri('vmess://whatever')).toBeNull();
    expect(parseSsUri('ss://no-at-sign')).toBeNull();
    expect(parseSsUri('ss://' + Buffer.from('nocolon').toString('base64') + '@h:1')).toBeNull();
    expect(parseSsUri('ss://' + Buffer.from('a:b').toString('base64') + '@h:99999')).toBeNull();
  });
});

describe('parseSubscription', () => {
  it('decodes a base64 body and parses every line', () => {
    const body = Buffer.from([SS, SS.replace('9527', '9528')].join('\n')).toString('base64');
    expect(parseSubscription(body)).toHaveLength(2);
  });

  it('accepts a plain-text body too', () => {
    expect(parseSubscription(`${SS}\n`)).toHaveLength(1);
  });

  it('makes duplicate names UNIQUE rather than dropping the node', () => {
    // Measured: the real subscription has two nodes both called "🇭🇰 Hong Kong". mihomo
    // refuses a config with duplicate proxy names outright, and dropping the second would
    // silently discard a working exit.
    const body = Buffer.from([SS, SS.replace('9527', '9528')].join('\n')).toString('base64');
    const nodes = parseSubscription(body);
    expect(nodes[0]!.name).toBe('🇭🇰 Hong Kong');
    expect(nodes[1]!.name).toBe('🇭🇰 Hong Kong #2');
    expect(new Set(nodes.map((n) => n.name)).size).toBe(nodes.length);
  });

  it('skips unparseable lines without failing the batch', () => {
    const body = Buffer.from(['garbage', SS, '', 'vmess://x'].join('\n')).toString('base64');
    expect(parseSubscription(body)).toHaveLength(1);
  });
});

describe('redaction — this output must be safe to paste anywhere', () => {
  const url = 'https://provider.test/api/v1/client/subscribe?token=deadbeefcafe1234&flag=clash';

  it('removes the token from a subscription url', () => {
    const r = redactUrl(url);
    expect(r).not.toContain('deadbeefcafe1234');
    expect(r).toContain('%3Credacted%3E');
    // The host and path survive, which is what makes the row identifiable.
    expect(r).toContain('provider.test');
    expect(r).toContain('/api/v1/client/subscribe');
  });

  it('drops the WHOLE query, not only parameters whose name looks sensitive', () => {
    // Measured leak: a provider that puts its entire credential in one unnamed base64
    // query blob defeated name-based redaction completely and the full working
    // subscription was printed. A redactor that only removes secrets it recognises fails
    // open on every shape nobody thought of, so the query goes wholesale — including
    // benign parameters, which are not worth the risk of guessing wrong.
    const blob = 'https://cdn.test/?L2Rvd25sb2FkQ29uZmlnL0NsYXNoLmFzcHg_dXJrPVNFTlNJVElWRQ==';
    expect(redactUrl(blob)).not.toContain('SENSITIVE');
    expect(redactUrl(blob)).not.toContain('L2Rvd25sb2Fk');
    for (const k of ['token', 'key', 'secret', 'auth', 'sid', 'uuid', 'unnamed', 'flag']) {
      expect(redactUrl(`https://x.test/?${k}=SENSITIVE`)).not.toContain('SENSITIVE');
    }
  });

  it('redacts a credential carried as a path segment, and keeps ordinary filenames', () => {
    expect(redactUrl('https://x.test/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f00')).not.toContain('9f8a7b6c');
    expect(redactUrl('https://x.test/sub.yaml')).toContain('sub.yaml');
  });

  it('strips userinfo, which is a credential the query rules would never see', () => {
    expect(redactUrl('https://user:hunter2@x.test/sub.yaml')).not.toContain('hunter2');
  });

  it('never leaks the token through the fingerprint', () => {
    const fp = tokenFingerprint(url);
    expect(fp).not.toContain('deadbeef');
    expect(fp).toHaveLength(8);
    // Still distinguishes two subscriptions from the same provider.
    expect(fp).not.toBe(tokenFingerprint(url.replace('deadbeefcafe1234', 'other')));
  });

  it('does not fall back to echoing the url when it cannot be parsed', () => {
    expect(redactUrl('not a url at all ?token=SENSITIVE')).not.toContain('SENSITIVE');
  });

  it('gives the same id for the same url and different ids for different ones', () => {
    expect(subscriptionId(url)).toBe(subscriptionId(url));
    expect(subscriptionId(url)).not.toBe(subscriptionId(url + 'x'));
  });
});

describe('isResidential', () => {
  it('recognises the markers a provider actually uses', () => {
    expect(isResidential({ name: '🇺🇲 United States [Residential]' } as never)).toBe(true);
    expect(isResidential({ name: 'HK Home ISP' } as never)).toBe(true);
    expect(isResidential({ name: '🇯🇵 Japan' } as never)).toBe(false);
  });
});

describe('buildConfig', () => {
  const nodes = [parseSsUri(SS)!, { ...parseSsUri(SS)!, name: 'second' }];

  it('does not use 7890, which the user’s own client almost certainly holds', () => {
    const c = JSON.parse(buildConfig({ nodes, secret: 's' })) as Record<string, unknown>;
    expect(c['mixed-port']).toBe(AF_MIXED_PORT);
    expect(AF_MIXED_PORT).not.toBe(7890);
    expect(c['external-controller']).toBe(`127.0.0.1:${AF_CONTROLLER_PORT}`);
  });

  it('binds the controller to loopback and requires a secret', () => {
    // The controller can change where af's traffic exits; an open one is reachable by every
    // process on the machine.
    const c = JSON.parse(buildConfig({ nodes, secret: 'topsecret' })) as Record<string, string>;
    expect(c['external-controller']!.startsWith('127.0.0.1:')).toBe(true);
    expect(c['secret']).toBe('topsecret');
  });

  it('routes everything through the group, so a per-node result means something', () => {
    const c = JSON.parse(buildConfig({ nodes, secret: 's' })) as { rules: string[]; mode: string };
    expect(c.mode).toBe('global');
    expect(c.rules).toEqual([`MATCH,${GROUP_NAME}`]);
  });

  it('is valid JSON, which is what makes emoji node names safe', () => {
    // mihomo parses YAML and JSON is a subset of it, so there are no quoting rules of our
    // own to get wrong on names full of emoji, brackets and spaces.
    expect(() => JSON.parse(buildConfig({ nodes, secret: 's' }))).not.toThrow();
    expect(buildConfig({ nodes, secret: 's' })).toContain('Hong Kong');
  });

  it('never produces an empty proxy group', () => {
    const c = JSON.parse(buildConfig({ nodes: [], secret: 's' })) as { 'proxy-groups': Array<{ proxies: string[] }> };
    expect(c['proxy-groups'][0]!.proxies).toEqual(['DIRECT']);
  });
});

describe('format sniffing', () => {
  const u8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'binary'));

  it('recognises a pdf by its magic bytes, whatever the url says', async () => {
    expect(await sniff(u8('%PDF-1.7\nrest'), 'https://x.test/looks-like-a-page')).toMatchObject({
      format: 'pdf',
      via: 'magic',
    });
  });

  it('recognises html and json from the body', async () => {
    expect((await sniff(u8('<!doctype html><html>'), 'https://x.test/')).format).toBe('html');
    expect((await sniff(u8('{"a":1}'), 'https://x.test/')).format).toBe('json');
  });

  it('does NOT call a template a json document', async () => {
    // A false positive routes a real page away from extraction entirely.
    expect((await sniff(u8('{{ template }}'), 'https://x.test/')).format).not.toBe('json');
  });

  it('falls back to html rather than to a binary reader', async () => {
    // The html path degrades gracefully on things that are not html; a binary reader
    // fails outright, so html is the safe default.
    expect((await sniff(u8('some plain words'), 'https://x.test/')).format).toBe('html');
  });

  it('recognises youtube in every url shape it serves', () => {
    for (const u of [
      'https://www.youtube.com/watch?v=abc',
      'https://youtu.be/abc',
      'https://m.youtube.com/watch?v=abc',
      'https://music.youtube.com/watch?v=abc',
    ]) {
      expect(isMediaUrl(u), u).toBe(true);
    }
    expect(isMediaUrl('https://example.com/watch?v=abc')).toBe(false);
  });
});

describe('vttToMarkdown', () => {
  const VTT = `WEBVTT
Kind: captions
Language: en

00:00:04.220 --> 00:00:05.400
This is a 3.

00:00:06.060 --> 00:00:10.713
It's sloppily written.

00:00:40.000 --> 00:00:42.000
Much later.
`;

  it('keeps the text and drops the container noise', () => {
    const md = vttToMarkdown(VTT);
    expect(md).toContain('This is a 3.');
    expect(md).not.toContain('WEBVTT');
    expect(md).not.toContain('-->');
  });

  it('reduces timestamps instead of dropping them', () => {
    // A caller quoting a video needs to point at a moment; a marker on all 286 cues is
    // noise that swamps the text.
    const md = vttToMarkdown(VTT, 30);
    expect(md).toContain('[00:00:04]');
    expect(md).toContain('[00:00:40]');
    // The cue at 6s is inside the first 30s window and gets no marker of its own.
    expect(md).not.toContain('[00:00:06]');
  });

  it('dedupes the rolling repeats auto-generated tracks emit', () => {
    const rolling = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello world\n\n00:00:02.000 --> 00:00:03.000\nhello world\n';
    expect(vttToMarkdown(rolling).match(/hello world/g)).toHaveLength(1);
  });
});

describe('describeShape stays useful on reader meta', () => {
  it('summarises rather than dumping a schema', () => {
    expect(describeShape({ pages: 15, figures: 3 })).toContain('pages');
  });
});

describe('subtitle track dispatch — a track is not always a transcript', () => {
  it('parses WebVTT as a transcript', async () => {
    const { parseTrack } = await import('../read/subtitles.js');
    const t = parseTrack('a.en.vtt', 'WEBVTT\n\n00:00:04.220 --> 00:00:05.400\nThis is a 3.\n')!;
    expect(t.kind).toBe('transcript');
    expect(t.heading).toBe('Transcript');
    expect(t.markdown).toContain('This is a 3.');
  });

  it('parses danmaku as AUDIENCE COMMENTS, not as a transcript', async () => {
    // Measured on bilibili: the only anonymous track is `danmaku`, 600 XML entries of the
    // audience talking over the video. Labelling it "Transcript" answers "what does this
    // video say" with "what did people shout at it", which is a different question.
    const { parseTrack } = await import('../read/subtitles.js');
    const xml = '<i><d p="83.605,5,25,1,1,0,x,1,10">確實換了份工作</d><d p="0.95,5,25,1,1,0,y,2,10">再来一遍吧</d></i>';
    const t = parseTrack('v.danmaku.xml', xml)!;
    expect(t.kind).toBe('audience_comments');
    expect(t.heading).toContain('danmaku');
    expect(t.format).toBe('danmaku');
  });

  it('sorts danmaku by video time, not by post order', async () => {
    // It arrives in the order it was POSTED; unsorted it is not a timeline of anything.
    const { parseDanmaku } = await import('../read/subtitles.js');
    const xml = '<i><d p="83.6,5,25,1,1,0,x,1,10">later</d><d p="0.9,5,25,1,1,0,y,2,10">first</d></i>';
    expect(parseDanmaku(xml).map((c) => c.text)).toEqual(['first', 'later']);
  });

  it('detects the format from the bytes, not the filename', async () => {
    const { detectTrackFormat } = await import('../read/subtitles.js');
    expect(detectTrackFormat('mystery.txt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhi')).toBe('vtt');
    expect(detectTrackFormat('mystery.txt', '<i><d p="1,2">x</d></i>')).toBe('danmaku');
    expect(detectTrackFormat('x.srt', '1\n00:00:01,000 --> 00:00:02,000\nhi')).toBe('srt');
    expect(detectTrackFormat('x.txt', 'not a subtitle file at all')).toBeNull();
  });

  it('unescapes xml entities in danmaku text', async () => {
    const { parseDanmaku } = await import('../read/subtitles.js');
    expect(parseDanmaku('<i><d p="1,2">a &amp; b &lt;c&gt;</d></i>')[0]!.text).toBe('a & b <c>');
  });
});

describe('media capability — no hostname list', () => {
  it('the well-known list is a shortcut and covers more than youtube', async () => {
    const { wellKnownMedia } = await import('../read/capability.js');
    // The whole point of the change: the old list said no to every one of these.
    expect(wellKnownMedia('https://www.bilibili.com/video/BV1x')).toBe(true);
    expect(wellKnownMedia('https://vimeo.com/123')).toBe(true);
    expect(wellKnownMedia('https://www.youtube.com/watch?v=x')).toBe(true);
    expect(wellKnownMedia('https://example.com/article')).toBe(false);
  });

  it('honours a REFUSAL immediately — that direction is a hard override', async () => {
    // `false` is a STATEMENT — a site yt-dlp would match where the operator wants the
    // article instead — not merely an absent opinion. Refusing is always safe.
    const { mediaCapability } = await import('../read/capability.js');
    const no = await mediaCapability('https://www.youtube.com/watch?v=x', {
      cacheDir: '/nonexistent',
      adaptorDeclares: false,
    });
    expect(no).toMatchObject({ isMedia: false, via: 'adaptor' });
  });

  it('does NOT let a host-wide `true` outrank a path-aware check', async () => {
    // THE regression: the bilibili adaptor lists api.bilibili.com alongside the site, so a
    // blanket host-wide `true` routed a SEARCH ENDPOINT to the media reader, which then
    // reported it as "media with no text layer". yt-dlp would never match that URL, and
    // its per-path answer is the more specific fact.
    const { wellKnownMedia } = await import('../read/capability.js');
    expect(wellKnownMedia('https://api.bilibili.com/x/web-interface/search')).toBe(false);
    expect(wellKnownMedia('https://www.bilibili.com/video/BV1x')).toBe(true);
  });

  it('treats an /api/ path on a media host as not media', async () => {
    const { wellKnownMedia } = await import('../read/capability.js');
    expect(wellKnownMedia('https://www.youtube.com/api/stats/x')).toBe(false);
  });
});

describe('adaptor description', () => {
  it('rejects a description too short to say anything', async () => {
    const { AdaptorRegistry } = await import('../retrieve/registry.js');
    const errs = AdaptorRegistry.validate({
      schemaVersion: 1, id: 'x', label: '@x', hosts: ['x.test'], description: 'Bilibili',
    } as never);
    expect(errs.join(' ')).toContain('at least 20 characters');
  });

  it('accepts a real one, and omitting it entirely', async () => {
    const { AdaptorRegistry } = await import('../retrieve/registry.js');
    expect(
      AdaptorRegistry.validate({
        schemaVersion: 1, id: 'x', label: '@x', hosts: ['x.test'],
        description: 'Chinese video platform; good for Mandarin tech talks and tutorials.',
      } as never),
    ).toEqual([]);
    expect(AdaptorRegistry.validate({ schemaVersion: 1, id: 'x', label: '@x', hosts: ['x.test'] } as never)).toEqual([]);
  });

  it('every built-in describes itself, since they are the worked examples', async () => {
    const { BUILTIN_ADAPTORS } = await import('../retrieve/registry.js');
    for (const a of BUILTIN_ADAPTORS) {
      expect(a.description, a.label).toBeDefined();
      expect(a.description!.length, a.label).toBeGreaterThanOrEqual(20);
    }
  });

  it('an implicit adaptor says what it is rather than leaving a blank', async () => {
    const { implicitAdaptor } = await import('../retrieve/registry.js');
    expect(implicitAdaptor('example.com').description).toContain('Unregistered');
  });
});

describe('csv parsing — the failure a naive split has', () => {
  it('keeps a comma that lives inside a quoted field', async () => {
    const { parseDelimited } = await import('../read/structured-docs.js');
    const rows = parseDelimited('name,quote\nAda,"hello, world"\n');
    expect(rows[1]).toEqual(['Ada', 'hello, world']);
  });

  it('unescapes a doubled quote, which is how RFC 4180 spells one', async () => {
    const { parseDelimited } = await import('../read/structured-docs.js');
    expect(parseDelimited('a\n"she said ""hi"""\n')[1]).toEqual(['she said "hi"']);
  });

  it('sniffs the delimiter from the HEADER, not the whole file', async () => {
    // Data containing semicolons must not outvote a comma-separated header.
    const { sniffDelimiter } = await import('../read/structured-docs.js');
    expect(sniffDelimiter('a,b,c\nx;y;z;w;v\n')).toBe(',');
    expect(sniffDelimiter('a;b;c\nx,y\n')).toBe(';');
    expect(sniffDelimiter('a\tb\tc\n')).toBe('\t');
  });

  it('falls back to a comma when the header has no delimiter at all', async () => {
    const { sniffDelimiter } = await import('../read/structured-docs.js');
    expect(sniffDelimiter('singlecolumn\nvalue\n')).toBe(',');
  });
});

describe('format sniffing for the new readers', () => {
  const u8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));

  it('routes an xml document to the outline reader', async () => {
    const { sniff } = await import('../read/sniff.js');
    expect((await sniff(u8('<?xml version="1.0"?><note><to>x</to></note>'), 'https://x.test/f')).format).toBe('xml');
  });

  it('but keeps XHTML on the HTML path, where an article can be found', async () => {
    // Both start with `<?xml`; the ROOT ELEMENT is what decides.
    const { sniff } = await import('../read/sniff.js');
    const xhtml = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>hi</body></html>';
    expect((await sniff(u8(xhtml), 'https://x.test/p')).format).toBe('html');
  });

  it('recognises csv by extension', async () => {
    const { sniff } = await import('../read/sniff.js');
    expect((await sniff(u8('a,b\n1,2\n'), 'https://x.test/data.csv')).format).toBe('csv');
  });

  it('sends legacy office files to the binary path so they can be REFUSED by name', async () => {
    // Left on the HTML path they would be handed to an article extractor as a binary.
    const { needsBinaryFetch } = await import('../read/index.js');
    for (const u of ['https://x.test/a.doc', 'https://x.test/a.xls', 'https://x.test/a.ppt']) {
      expect(needsBinaryFetch(u), u).toBe(true);
    }
  });

  it('covers the new formats in the binary path too', async () => {
    const { needsBinaryFetch } = await import('../read/index.js');
    for (const u of ['https://x.test/a.epub', 'https://x.test/a.csv', 'https://x.test/a.xml']) {
      expect(needsBinaryFetch(u), u).toBe(true);
    }
  });
});

describe('json_api envelope handling', () => {
  it('does not mistake a polite success message for an error', async () => {
    // bilibili answers `{"code":0,"message":"OK","data":{...}}`; treating any non-empty
    // message as an error rejected a perfectly good response.
    const { pluck } = await import('../retrieve/jsonapi.js');
    const body = { code: 0, message: 'OK', data: { result: [{ bvid: 'BV1' }] } };
    expect(pluck(body, 'data.result')).toHaveLength(1);
  });

  it('strips search highlighting out of a title', async () => {
    // bilibili returns `<em class="keyword">推荐系统</em>` inside the title.
    const { fillTemplate } = await import('../retrieve/jsonapi.js');
    const out = fillTemplate('{title}', { title: 'B站 <em class="keyword">推荐系统</em> 教程' });
    expect(out).toBe('B站 推荐系统 教程');
    expect(out).not.toContain('<');
  });

  it('decodes entities only after removing tags', async () => {
    // Otherwise `&lt;script&gt;` would be unescaped into a live tag.
    const { fillTemplate } = await import('../retrieve/jsonapi.js');
    expect(fillTemplate('{t}', { t: '&lt;script&gt;alert(1)&lt;/script&gt;' })).toBe('<script>alert(1)</script>');
  });
});

describe('kernel binary acquisition', () => {
  it('translates node platform names to the ones the release uses', () => {
    // node says x64 where Go says amd64; picking the wrong asset downloads 17 MB that
    // will not execute, and the failure surfaces far from its cause.
    expect(chooseAsset('win32', 'x64')?.slug).toBe('windows-amd64');
    expect(chooseAsset('darwin', 'arm64')?.slug).toBe('darwin-arm64');
    expect(chooseAsset('linux', 'x64')?.slug).toBe('linux-amd64');
  });

  it('picks the archive format each platform actually publishes', () => {
    expect(chooseAsset('win32', 'x64')?.archive).toBe('zip');
    expect(chooseAsset('linux', 'arm64')?.archive).toBe('gz');
  });

  it('reports an unsupported platform instead of guessing a url', () => {
    // A guessed URL 404s, and a 404 body written as the binary fails later with an error
    // about the config — a long way from the real cause.
    expect(chooseAsset('freebsd' as NodeJS.Platform, 'x64')).toBeNull();
    expect(chooseAsset('linux', 'ia32')).toBeNull();
  });

  it('pins the version rather than tracking latest', () => {
    // A kernel that changes underneath a user changes how their traffic routes, with no
    // local edit to explain it.
    expect(chooseAsset('linux', 'x64')?.url).toContain(MIHOMO_VERSION);
    expect(MIHOMO_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
  });

  it('refuses an archive whose contents are not an executable', () => {
    // GitHub answers a wrong URL with an HTML error page; saved as mihomo.exe it would
    // fail at spawn time with a misleading message.
    const html = Buffer.from('<!doctype html><title>404</title>'.repeat(200));
    expect(() => extractBinary(gzipSync(html), 'gz')).toThrow(/did not contain an executable/);
  });

  it('accepts a real executable signature', () => {
    const pe = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(8192)]);
    expect(extractBinary(gzipSync(pe), 'gz').length).toBe(pe.length);
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(8192)]);
    expect(extractBinary(gzipSync(elf), 'gz').length).toBe(elf.length);
  });
});

describe('yt-dlp acquisition', () => {
  it('maps every platform to a published standalone asset', () => {
    expect(YTDLP.asset('win32', 'x64')?.slug).toBe('yt-dlp.exe');
    expect(YTDLP.asset('linux', 'x64')?.slug).toBe('yt-dlp_linux');
    expect(YTDLP.asset('linux', 'arm64')?.slug).toBe('yt-dlp_linux_aarch64');
  });

  it('uses the universal macOS build for both architectures', () => {
    // The macOS asset is universal2 — one file, not one per arch, so arm64 must not be
    // reported as unsupported.
    expect(YTDLP.asset('darwin', 'arm64')?.slug).toBe('yt-dlp_macos');
    expect(YTDLP.asset('darwin', 'x64')?.slug).toBe('yt-dlp_macos');
  });

  it('treats the asset as the executable, with nothing to decompress', () => {
    expect(YTDLP.asset('linux', 'x64')?.archive).toBe('raw');
  });

  it('reports an unsupported platform rather than guessing', () => {
    expect(YTDLP.asset('freebsd' as NodeJS.Platform, 'x64')).toBeNull();
  });

  it('pins a version instead of tracking latest', () => {
    // yt-dlp changes extractor behaviour constantly; an unpinned fetch would change what
    // af can read with no local edit to explain it.
    expect(YTDLP.asset('win32', 'x64')?.url).toContain(YTDLP.version);
    expect(YTDLP.version).toMatch(/^\d{4}\.\d{2}\.\d{2}$/);
  });

  it('passes a raw asset through untouched', () => {
    const pe = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(8192)]);
    expect(extractBinary(pe, 'raw').equals(pe)).toBe(true);
  });
});
