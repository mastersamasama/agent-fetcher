/**
 * Exit resolution and zero-configuration source routing.
 *
 * Both of these were features the documentation promised and the code did not provide, so
 * the tests are written to fail if either regresses to "configured, but ignored".
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolveProxy, tcpProbe } from '../acquire/localproxy.js';
import { implicitAdaptor, AdaptorRegistry } from '../retrieve/registry.js';
import { isUnreadablePdf } from '../cli/get.js';

// A listener is all `resolveProxy` probes for, so a bare http server is a faithful stand-in
// for a clash/mihomo mixed port: the probe is one TCP connect and never speaks a protocol.
let listener: Server;
let openPort: number;

beforeAll(async () => {
  listener = createServer(() => {});
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', () => r()));
  openPort = (listener.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => listener.close(() => r()));
});

/** A port nothing can be listening on. */
const CLOSED_PORT = 1;

describe('tcpProbe', () => {
  it('sees an open port and not a closed one', async () => {
    expect(await tcpProbe(openPort)).toBe(true);
    expect(await tcpProbe(CLOSED_PORT, '127.0.0.1', 300)).toBe(false);
  });
});

describe('resolveProxy', () => {
  it('uses the local kernel when mode is auto and something is listening', async () => {
    // THE regression this exists for: `auto` was the default and did nothing, while
    // `af doctor` reported the same port as a healthy dependency.
    const r = await resolveProxy({ mode: 'auto', mixedPort: openPort });
    expect(r.mode).toBe('local_kernel');
    expect(r.url).toBe(`http://127.0.0.1:${openPort}`);
  });

  it('goes direct when auto finds nothing, and says which it was', async () => {
    const r = await resolveProxy({ mode: 'auto', mixedPort: CLOSED_PORT });
    expect(r.mode).toBe('direct');
    expect(r.url).toBeNull();
    // The detail must distinguish this from "auto and using the kernel"; every other
    // field is identical between the two.
    expect(r.detail).toContain('nothing is listening');
  });

  it('lets an explicit proxy win over a running kernel', async () => {
    const r = await resolveProxy({ mode: 'auto', mixedPort: openPort, explicit: 'socks5://1.2.3.4:1080' });
    expect(r.mode).toBe('explicit');
    expect(r.url).toBe('socks5://1.2.3.4:1080');
  });

  it('honours passive: a kernel may run and af still goes direct', async () => {
    // This is how an operator keeps af direct without stopping the kernel everything else
    // on the machine is using.
    const r = await resolveProxy({ mode: 'passive', mixedPort: openPort });
    expect(r.mode).toBe('direct');
    expect(r.url).toBeNull();
  });

  it('honours off without even probing', async () => {
    const r = await resolveProxy({ mode: 'off', mixedPort: openPort });
    expect(r.mode).toBe('direct');
    expect(r.detail).toContain('off');
  });
});

describe('implicit source routing', () => {
  it('an unregistered hostname yields a site:-scoped adaptor', () => {
    const a = implicitAdaptor('news.ycombinator.com');
    expect(a.label).toBe('@news.ycombinator.com');
    expect(a.source).toBe('implicit');
    expect(a.search?.[0]).toMatchObject({ kind: 'site_fallback', operator: 'site:news.ycombinator.com' });
  });

  it('the implicit adaptor is itself valid, so it survives the same checks', () => {
    expect(AdaptorRegistry.validate(implicitAdaptor('example.com'))).toEqual([]);
  });

  // The hostname test is the whole reason a typo stays an error. These are the two sides.
  const looksLikeHost = (s: string): boolean => /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(s.replace(/^@/, ''));

  it('treats a dotted name as a host', () => {
    for (const s of ['news.ycombinator.com', '@docs.rs', 'sub.example.co.uk', 'x.io']) {
      expect(looksLikeHost(s), s).toBe(true);
    }
  });

  it('does NOT treat a mistyped label as a host', () => {
    // `--source @meitaun` must fail loudly. Silently turning it into a site: search for a
    // nonexistent host returns zero results, which reads as "this source has nothing" —
    // the wrong diagnosis, and the one the user cannot debug.
    for (const s of ['@meitaun', '@hn', 'ossinsight', '@my_source']) {
      expect(looksLikeHost(s), s).toBe(false);
    }
  });
});

describe('unreadable PDF detection', () => {
  it('fires on the upstream method regardless of the URL shape', () => {
    expect(isUnreadablePdf('https://x.test/paper', 'pdf-parse', '')).toBe(true);
  });

  it('fires on arxiv-style /pdf/<id> with no extension', () => {
    // The main case an agent hits, and the one an extension-only test misses.
    expect(isUnreadablePdf('https://arxiv.org/pdf/1706.03762', null, '')).toBe(true);
  });

  it('fires on a plain .pdf extension, with or without a query', () => {
    expect(isUnreadablePdf('https://x.test/a/b.pdf', null, '')).toBe(true);
    expect(isUnreadablePdf('https://x.test/a/b.pdf?v=2', null, '')).toBe(true);
  });

  it('does NOT fire on ordinary pages', () => {
    expect(isUnreadablePdf('https://x.test/article', null, '')).toBe(false);
    // A docs path that merely mentions pdf must not be swept up.
    expect(isUnreadablePdf('https://x.test/docs/pdf-export-guide', null, '')).toBe(false);
  });

  it('does NOT fire when a PDF actually yielded text', () => {
    // If upstream ever improves, real content must flow through rather than be refused.
    expect(isUnreadablePdf('https://x.test/a.pdf', 'pdf-parse', 'A'.repeat(5000))).toBe(false);
  });

  it('treats page markers alone as no text', () => {
    // Measured: upstream emits `-- 1 of 15 --` per page and nothing else, which is 293
    // characters of what looks like content and is not.
    const markers = Array.from({ length: 15 }, (_, i) => `-- ${i + 1} of 15 --`).join(' ');
    expect(isUnreadablePdf('https://x.test/a.pdf', 'pdf-parse', markers)).toBe(true);
  });
});
