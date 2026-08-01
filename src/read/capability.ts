/**
 * Is this URL a media page?
 *
 * WHY THIS REPLACED A HOSTNAME LIST: `isMediaUrl` used to hardcode four YouTube hostnames.
 * That is wrong in both directions — it says no to bilibili, vimeo, niconico and the other
 * ~1750 sites yt-dlp handles, and it commits af to maintaining a list that a dependency
 * already maintains far better.
 *
 * yt-dlp exposes exactly the right oracle: every extractor has a `suitable(url)` predicate,
 * and asking it is a LOCAL check with no network. Measured — youtube URLs match a youtube
 * extractor, `bilibili.com/video/BV...` matches `BiliBili`, and an ordinary article page
 * matches nothing but the generic fallback (which is excluded, since "generic" means yt-dlp
 * would try to scrape a video out of a web page — precisely what af's HTML pipeline is for).
 *
 * THE TWO DIRECTIONS ARE NOT SYMMETRIC, and getting that wrong caused a real failure.
 *
 *   `reads.media: false` is a HARD override. It says "never treat this host as media", and
 *   refusing is always safe — the URL just goes down the normal path.
 *
 *   `reads.media: true` is a HINT, not an override. An adaptor declares media against a
 *   HOST LIST, while yt-dlp's `suitable()` inspects the PATH — and the path is the more
 *   specific fact. Measured: the bilibili adaptor lists `api.bilibili.com` alongside the
 *   site, so a blanket host-wide `true` routed `api.bilibili.com/x/web-interface/search`
 *   to the media reader, which reported a search endpoint as "media with no text layer".
 *   yt-dlp would never have matched that URL. So `true` only decides when yt-dlp has no
 *   opinion — a site it does not know yet — which is the only case an adaptor can know
 *   something the extractor table does not.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ensureTool, YTDLP } from '../proxy/download.js';

export interface MediaCapability {
  isMedia: boolean;
  /** Which authority decided, so a surprising answer can be traced. */
  via: 'adaptor' | 'yt_dlp_extractor' | 'cache' | 'none';
  /** The extractor yt-dlp would use, when it knows one. Useful in provenance. */
  extractor: string | null;
}

/**
 * Ask yt-dlp whether any non-generic extractor claims the URL.
 *
 * by design: `generic` is EXCLUDED. It matches everything, and letting it through would
 * route every article to the media reader, which would then try to find a video in it.
 */
/**
 * How to invoke yt-dlp on this machine.
 *
 * by design: an EXISTING Python module wins over af's own download. Someone with yt-dlp
 * installed — a package manager, a pinned corporate build, a nightly they are debugging
 * against — should keep using it, and a second copy fetched behind their back would make
 * af behave differently from the same command run by hand. af's copy is the fallback that
 * makes "no Python on this machine" stop being a dead end.
 *
 * Resolved lazily and cached for the process: a caller who never reads a video never pays
 * the probe, and never triggers the download.
 */
let runnerPromise: Promise<{ cmd: string; prefix: string[]; via: 'python' | 'bundled' } | null> | null = null;

export function resetYtDlpRunner(): void {
  runnerPromise = null;
}

export async function ytDlpRunner(
  cacheDir: string,
  onProgress?: (m: string) => void,
): Promise<{ cmd: string; prefix: string[]; via: 'python' | 'bundled' } | null> {
  runnerPromise ??= (async () => {
    if (await pythonModulePresent()) return { cmd: 'python', prefix: ['-m', 'yt_dlp'], via: 'python' as const };
    const got = await ensureTool(cacheDir, YTDLP, {
      onProgress,
      envOverride: process.env['AF_YTDLP_PATH'],
    });
    if (!got.ok) return null;
    return { cmd: got.path, prefix: [], via: 'bundled' as const };
  })();
  return runnerPromise;
}

function pythonModulePresent(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('python', ['-c', 'import yt_dlp'], { windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 10000);
    timer.unref();
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function askYtDlp(url: string, timeoutMs = 20000): Promise<string | null> {
  const script = `
import sys, json
from yt_dlp.extractor import gen_extractor_classes
url = sys.argv[1]
hit = None
for e in gen_extractor_classes():
    try:
        if e.IE_NAME and e.IE_NAME.startswith('generic'):
            continue
        if e.suitable(url):
            hit = e.IE_NAME
            break
    except Exception:
        pass
print(json.dumps({"extractor": hit}))
`;
  return new Promise((resolve) => {
    const child = spawn('python', ['-c', script, url], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (d) => (out += String(d)));
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve((JSON.parse(out) as { extractor: string | null }).extractor);
      } catch {
        resolve(null);
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

interface CacheFile {
  /** host -> extractor name, or null for "not media". */
  hosts: Record<string, string | null>;
  written_at: string;
}

/**
 * Per-HOST cache.
 *
 * by design: keyed on host, not URL. Every video on a site uses the same extractor, so a
 * URL key would miss on every request and pay the ~1s python startup each time. Keyed on
 * host it is one subprocess per site, ever.
 *
 * by design: no TTL. yt-dlp's extractor table only changes when yt-dlp is upgraded, and a
 * site being newly supported is not something to re-probe hourly. `af cache gc` clears it
 * if it ever goes stale.
 */
export async function mediaCapability(
  url: string,
  opts: { cacheDir: string; adaptorDeclares?: boolean | undefined },
): Promise<MediaCapability> {
  // A refusal is honoured immediately: it is a statement, not an absence — a site where
  // yt-dlp would match but the operator wants the HTML article instead.
  if (opts.adaptorDeclares === false) return { isMedia: false, via: 'adaptor', extractor: null };

  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return { isMedia: false, via: 'none', extractor: null };
  }

  const path = join(opts.cacheDir, 'media-capability.json');
  let cache: CacheFile = { hosts: {}, written_at: new Date().toISOString() };
  try {
    cache = JSON.parse(await readFile(path, 'utf8')) as CacheFile;
  } catch {
    /* first run */
  }
  if (host in cache.hosts) {
    const e = cache.hosts[host] ?? null;
    return { isMedia: e !== null, via: 'cache', extractor: e };
  }

  const extractor = await askYtDlp(url);
  // NOT cached when yt-dlp is absent: a null from "python is missing" would otherwise be
  // written down as "this host has no media" and never re-checked after yt-dlp is
  // installed. `askYtDlp` cannot tell those apart, so a host is only recorded once an
  // answer was actually computed for it.
  if (extractor !== null || (await ytDlpPresent())) {
    cache.hosts[host] = extractor;
    cache.written_at = new Date().toISOString();
    try {
      await mkdir(opts.cacheDir, { recursive: true });
      await writeFile(path, JSON.stringify(cache, null, 2), 'utf8');
    } catch {
      // A cache that cannot be written is a performance problem, not a correctness one.
    }
  }
  if (extractor !== null) return { isMedia: true, via: 'yt_dlp_extractor', extractor };

  // yt-dlp had no opinion. Only now does a host-wide declaration decide — see the header
  // for why `true` cannot outrank a path-aware check.
  if (opts.adaptorDeclares === true) return { isMedia: true, via: 'adaptor', extractor: null };
  return { isMedia: false, via: 'yt_dlp_extractor', extractor: null };
}

/** Whether yt-dlp answered at all, distinguishing "no match" from "not installed". */
async function ytDlpPresent(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('python', ['-c', 'import yt_dlp'], { windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 10000);
    timer.unref();
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/**
 * Hosts recognised without asking anything.
 *
 * by design: a SHORTCUT, never the source of truth. It exists so the common case does not
 * pay a python startup on a cold cache, and every entry here must also be one yt-dlp
 * matches — if the two ever disagree, yt-dlp is right and this list is the bug.
 */
export const WELL_KNOWN_MEDIA_HOSTS = new Set([
  'youtube.com',
  'youtu.be',
  'm.youtube.com',
  'music.youtube.com',
  'bilibili.com',
  'b23.tv',
  'vimeo.com',
  'nicovideo.jp',
  'dailymotion.com',
  'twitch.tv',
  'ted.com',
]);

export function wellKnownMedia(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!WELL_KNOWN_MEDIA_HOSTS.has(h)) return false;
    // by design: an API subdomain or an /api/ path is never a video page, however
    // media-shaped the host is. bilibili serves both from names one character apart, and
    // sending a search endpoint to the media reader reports it as "media with no text".
    if (/^api\./.test(u.hostname.toLowerCase())) return false;
    if (/^\/(?:api|x)\//.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}
