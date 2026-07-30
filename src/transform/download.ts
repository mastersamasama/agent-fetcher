/**
 * Stage 2: fetch staked assets.
 *
 * by design: this is a separate failure domain from the document. A 404 or a
 * hotlink block on one figure must never turn a successful article fetch into a
 * failure — the caller already has usable text and the placeholder tells it which
 * figure is missing.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import type { AssetManifest, AssetRecord } from './assets.js';

export interface DownloadOptions {
  /** Directory that receives the binaries. */
  outDir: string;
  /** Hotlink-protected CDNs check Referer, so we replay the document's URL. */
  referer: string;
  maxBytes: number;
  minPx: number;
  timeoutMs: number;
  proxy?: string | undefined;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
};

function extFor(url: string, mime: string | null): string {
  if (mime) {
    const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
    if (EXT_BY_MIME[base]) return EXT_BY_MIME[base]!;
  }
  // Meituan-style renditions put directives after '@' in the path, so strip them
  // before trusting the extension.
  try {
    const p = new URL(url).pathname.split('@')[0] ?? '';
    const e = extname(p).toLowerCase();
    if (e && e.length <= 5) return e;
  } catch {
    /* fall through */
  }
  return '.bin';
}

/** Read enough of a PNG/JPEG/GIF/WebP header to learn its pixel size. */
export function sniffDimensions(buf: Uint8Array): { width: number; height: number } | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // PNG
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  // GIF
  if (buf.length > 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }
  // JPEG: walk the segment chain to SOFn
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) {
        o++;
        continue;
      }
      const marker = buf[o + 1]!;
      const len = dv.getUint16(o + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { height: dv.getUint16(o + 5), width: dv.getUint16(o + 7) };
      o += 2 + len;
    }
  }
  // WebP (VP8X / VP8L / VP8 simple)
  if (buf.length > 30 && String.fromCharCode(...buf.slice(0, 4)) === 'RIFF') {
    const fourcc = String.fromCharCode(...buf.slice(12, 16));
    if (fourcc === 'VP8X') {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width: w, height: h };
    }
  }
  return null;
}

async function headProbe(
  url: string,
  referer: string,
  timeoutMs: number,
): Promise<{ status: number; bytes: number | null; mime: string | null } | null> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { referer }, signal: ac.signal, redirect: 'follow' });
    const len = res.headers.get('content-length');
    return {
      status: res.status,
      bytes: len ? Number.parseInt(len, 10) : null,
      mime: res.headers.get('content-type'),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function downloadAssets(
  manifest: AssetManifest,
  opts: DownloadOptions,
): Promise<AssetManifest> {
  await mkdir(opts.outDir, { recursive: true });

  for (const a of manifest.assets) {
    if (a.status !== 'pending' || !a.fetch_url) continue;
    const res = await downloadOne(a, opts);
    Object.assign(a, res);
  }
  manifest.counts = recount(manifest.assets);
  return manifest;
}

function recount(assets: AssetRecord[]): AssetManifest['counts'] {
  const c = { total: assets.length, pending: 0, downloaded: 0, failed: 0, skipped: 0, uncapturable: 0 };
  for (const a of assets) {
    if (a.status === 'pending') c.pending++;
    else if (a.status === 'downloaded') c.downloaded++;
    else if (a.status === 'failed') c.failed++;
    else if (a.status === 'uncapturable_http') c.uncapturable++;
    else c.skipped++;
  }
  return c;
}

async function downloadOne(a: AssetRecord, opts: DownloadOptions): Promise<Partial<AssetRecord>> {
  const url = a.fetch_url!;

  // Cheap pre-filter: HEAD tells us size and type before we pay for the body.
  const head = await headProbe(url, opts.referer, opts.timeoutMs);
  if (head && head.status >= 400) {
    return {
      status: 'failed',
      status_reason: a.replay_unsafe ? `http_${head.status}_possibly_expired_signature` : `http_${head.status}`,
    };
  }
  if (head?.bytes && head.bytes > opts.maxBytes) {
    return { status: 'skipped_filter', status_reason: `over_max_bytes_${head.bytes}`, bytes: head.bytes };
  }

  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), opts.timeoutMs);
  try {
    const res = await fetch(url, { headers: { referer: opts.referer }, signal: ac.signal, redirect: 'follow' });
    if (!res.ok) {
      return {
        status: 'failed',
        status_reason: a.replay_unsafe ? `http_${res.status}_possibly_expired_signature` : `http_${res.status}`,
      };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > opts.maxBytes) {
      return { status: 'skipped_filter', status_reason: `over_max_bytes_${buf.byteLength}`, bytes: buf.byteLength };
    }
    const dims = sniffDimensions(buf);
    if (dims && opts.minPx > 0 && dims.width < opts.minPx && dims.height < opts.minPx) {
      return {
        status: 'skipped_filter',
        status_reason: `under_min_px_${dims.width}x${dims.height}`,
        width: dims.width,
        height: dims.height,
        size_source: 'downloaded',
        bytes: buf.byteLength,
      };
    }
    const mime = res.headers.get('content-type');
    const file = join(opts.outDir, `${a.id}${extFor(url, mime)}`);
    await writeFile(file, buf);
    return {
      status: 'downloaded',
      status_reason: null,
      local_path: file,
      bytes: buf.byteLength,
      width: dims?.width ?? a.width,
      height: dims?.height ?? a.height,
      size_source: dims ? 'downloaded' : a.size_source,
    };
  } catch (e) {
    const msg = String(e);
    return { status: 'failed', status_reason: msg.includes('abort') ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(t);
  }
}
