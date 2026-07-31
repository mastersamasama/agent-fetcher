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
    // Everything that is not secret survives, so the row is still identifiable.
    expect(r).toContain('provider.test');
    expect(r).toContain('flag=clash');
  });

  it('redacts every credential-shaped parameter, not just `token`', () => {
    for (const k of ['token', 'key', 'secret', 'auth', 'sid', 'uuid']) {
      expect(redactUrl(`https://x.test/?${k}=SENSITIVE`)).not.toContain('SENSITIVE');
    }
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
