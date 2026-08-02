/**
 * Fetch the proxy kernel binary on demand.
 *
 * WHY THIS EXISTS: af checked whether mihomo was present and, when it was not, told the
 * human to go to GitHub, work out which of 127 release assets matches their machine,
 * decompress it and put it in the right directory. That is the only step in the whole tool
 * that cannot be done by running af, and it is the reason `af proxy` looked broken on a
 * fresh clone.
 *
 * WHY NOT PURE JAVASCRIPT INSTEAD: because it cannot be done. A proxy kernel must
 * `listen()` on a local port and `dial()` arbitrary hosts, and the mature implementations
 * are all Go or Rust. The npm shadowsocks packages stopped in 2014 and 2017, before AEAD
 * ciphers were standardised — every node in a real subscription today uses one. WASM does
 * not rescue it either: Go's `wasip1` port has no `net.Dial` or `net.Listen` at all, which
 * is why neither mihomo nor sing-box ships a WASM build.
 *
 * So the binary stays, and af earns its keep by making it invisible.
 *
 * WHY AT POINT OF USE AND NOT IN A postinstall SCRIPT: two costs land on the wrong people
 * that way. Someone who never touches `af proxy` would pay 16 MB for a kernel they will
 * never run, and a network fetch during `npm install` fails in exactly the environments
 * least able to explain why it failed — a CI image with no egress, a corporate proxy, an
 * offline machine — where the error surfaces as a broken install rather than as a feature
 * that has not been used yet. Fetching here means the download only ever happens to
 * someone who has already asked for the thing it is for.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile, chmod, rename, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';

/**
 * The kernel version af asks for.
 *
 * by design: PINNED, never `latest`. A kernel that silently changes underneath a user
 * changes how their traffic is routed, and the first they would know of it is different
 * behaviour with no local change to explain it. Moving this is a deliberate edit with a
 * test run behind it.
 *
 * 1.19.29 is the version af's own anytls handling was verified against.
 */
export const MIHOMO_VERSION = 'v1.19.29';

const REPO = 'https://github.com/MetaCubeX/mihomo/releases/download';

/** Platforms with a published asset. Anything else is reported, not guessed at. */
const SUPPORTED = new Set(['darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64', 'windows-amd64', 'windows-arm64']);

export interface AssetChoice {
  /** `darwin-arm64` and friends — the tool's own naming, not node's. */
  slug: string;
  url: string;
  /** `raw` means the asset IS the executable, with no container around it. */
  archive: 'gz' | 'zip' | 'raw';
}

/**
 * A pinned tool af can fetch for itself.
 *
 * by design: DECLARATIVE. Each tool is a row, not a function — the download, verification,
 * temp-write and rename are shared, so adding one is naming its assets rather than writing
 * another copy of the logic that can drift from the first.
 */
export interface ToolSpec {
  name: string;
  version: string;
  /** null when this platform has no published build, so it is reported and not guessed. */
  asset(platform: NodeJS.Platform, arch: string): AssetChoice | null;
}

/**
 * Which release asset this machine needs.
 *
 * by design: node's `process.arch` names are translated rather than used directly. Node
 * says `x64` where Go says `amd64`, and picking the wrong asset downloads 17 MB that will
 * not execute — a failure that surfaces much later and looks like a corrupt binary.
 */
export function chooseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version: string = MIHOMO_VERSION,
): AssetChoice | null {
  const goArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  if (!goArch) return null;
  const goOs = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null;
  if (!goOs) return null;
  const slug = `${goOs}-${goArch}`;
  if (!SUPPORTED.has(slug)) return null;
  const archive = goOs === 'windows' ? 'zip' : 'gz';
  return { slug, url: `${REPO}/${version}/mihomo-${slug}-${version}.${archive}`, archive };
}

/**
 * Pull the single executable out of a release archive.
 *
 * by design: the extracted bytes are checked for an executable signature before being
 * written. GitHub answers a wrong URL with an HTML error page and a 404, and a 404 body
 * saved as `mihomo.exe` fails at spawn time with an error about the *config*, which is a
 * long way from the actual cause.
 */
export function extractBinary(archive: Buffer, kind: 'gz' | 'zip' | 'raw'): Buffer {
  const bytes = kind === 'raw' ? archive : kind === 'gz' ? Buffer.from(gunzipSync(archive)) : unzipSingle(archive);
  if (!looksExecutable(bytes)) {
    throw new Error(`the archive did not contain an executable (got ${bytes.length} bytes starting ${bytes.subarray(0, 4).toString('hex')})`);
  }
  return bytes;
}

function unzipSingle(zip: Buffer): Buffer {
  const entries = unzipSync(new Uint8Array(zip));
  // The release zip holds exactly one file; taking the largest is robust to a stray
  // readme without needing to know its name.
  const biggest = Object.values(entries).sort((a, b) => b.length - a.length)[0];
  if (!biggest) throw new Error('the zip archive was empty');
  return Buffer.from(biggest);
}

/** PE, ELF and both Mach-O flavours. Enough to tell a binary from an error page. */
function looksExecutable(b: Buffer): boolean {
  if (b.length < 4 * 1024) return false;
  const m = b.readUInt32BE(0);
  return (
    b[0] === 0x4d && b[1] === 0x5a // MZ  — PE
      ? true
      : b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46 // ELF
        ? true
        : m === 0xfeedface || m === 0xfeedfacf || m === 0xcafebabe || m === 0xcffaedfe || m === 0xcefaedfe
  );
}

export interface FetchOutcome {
  ok: boolean;
  path: string;
  downloaded: boolean;
  version: string;
  bytes: number;
  sha256: string | null;
  error: string | null;
}

/**
 * Ensure the kernel binary exists, downloading it once if it does not.
 *
 * by design: written to a temp name and renamed into place. A half-written binary that is
 * already at the final path would be found by the next run's existence check and spawned.
 */
export async function ensureBinary(
  target: string,
  opts: { onProgress?: (msg: string) => void; version?: string } = {},
): Promise<FetchOutcome> {
  const version = opts.version ?? MIHOMO_VERSION;
  const say = opts.onProgress ?? (() => {});

  try {
    await access(target);
    return { ok: true, path: target, downloaded: false, version, bytes: 0, sha256: null, error: null };
  } catch {
    /* not there yet — that is what this function is for */
  }

  const asset = chooseAsset(process.platform, process.arch, version);
  if (!asset) {
    return {
      ok: false,
      path: target,
      downloaded: false,
      version,
      bytes: 0,
      sha256: null,
      error: `no published mihomo build for ${process.platform}/${process.arch}`,
    };
  }

  return fetchTo(target, asset, version, say, 'mihomo');
}

/**
 * Download one asset and put it in place. Shared by every tool af fetches.
 *
 * by design: written to a temp name and renamed. A half-written executable already at the
 * final path would be found by the next run's existence check and spawned.
 */
async function fetchTo(
  target: string,
  asset: AssetChoice,
  version: string,
  say: (m: string) => void,
  toolName: string,
): Promise<FetchOutcome> {
  const fail = (error: string, bytes = 0, sha256: string | null = null): FetchOutcome => ({
    ok: false,
    path: target,
    downloaded: false,
    version,
    bytes,
    sha256,
    error,
  });

  say(`fetching ${toolName} ${version} for ${asset.slug} (once)`);
  let archive: Buffer;
  try {
    // Plain fetch on purpose: a release artefact from a known URL, not a page being read on
    // the caller's behalf, so it wants neither the extraction pipeline nor a fingerprint.
    const res = await fetch(asset.url, { redirect: 'follow' });
    if (!res.ok) return fail(`http_${res.status} from ${asset.url}`);
    archive = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return fail(`download failed: ${String(e).slice(0, 160)}`);
  }

  let bin: Buffer;
  try {
    bin = extractBinary(archive, asset.archive);
  } catch (e) {
    return fail(String(e).slice(0, 200));
  }

  const sha256 = createHash('sha256').update(bin).digest('hex');
  try {
    await mkdir(dirname(target), { recursive: true });
    const tmp = join(dirname(target), `.${toolName}-${process.pid}.part`);
    await writeFile(tmp, bin);
    // POSIX needs the execute bit; on Windows chmod is a no-op and is allowed to fail.
    await chmod(tmp, 0o755).catch(() => {});
    await rename(tmp, target);
  } catch (e) {
    return fail(`could not write ${target}: ${String(e).slice(0, 160)}`, bin.length, sha256);
  }

  say(`${toolName} ${version} ready at ${target}`);
  return { ok: true, path: target, downloaded: true, version, bytes: bin.length, sha256, error: null };
}

/**
 * yt-dlp, as a self-contained executable.
 *
 * by design: the STANDALONE build, not `pip install yt-dlp`. pip needs a Python that may
 * not exist, and installing into the user's environment changes a machine af does not own.
 * These assets embed their own interpreter, so "is Python available" stops being a question
 * af has to answer.
 *
 * The macOS asset is universal2 — one file for both architectures, which is why `arm64` and
 * `x64` map to the same name rather than a missing one.
 */
export const YTDLP_VERSION = '2026.07.04';

export const YTDLP: ToolSpec = {
  name: 'yt-dlp',
  version: YTDLP_VERSION,
  asset(platform, arch) {
    const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}`;
    const pick =
      platform === 'win32' && arch === 'x64'
        ? 'yt-dlp.exe'
        : platform === 'win32' && arch === 'ia32'
          ? 'yt-dlp_x86.exe'
          : platform === 'darwin'
            ? 'yt-dlp_macos'
            : platform === 'linux' && arch === 'x64'
              ? 'yt-dlp_linux'
              : platform === 'linux' && arch === 'arm64'
                ? 'yt-dlp_linux_aarch64'
                : null;
    if (!pick) return null;
    // Published as bare executables, so there is nothing to decompress.
    return { slug: pick, url: `${base}/${pick}`, archive: 'raw' };
  },
};

/** mihomo as a spec, so both tools go through one path. */
export const MIHOMO: ToolSpec = {
  name: 'mihomo',
  version: MIHOMO_VERSION,
  asset: (platform, arch) => chooseAsset(platform, arch, MIHOMO_VERSION),
};

/**
 * Where af keeps the tools it fetches for itself.
 *
 * by design: under the CACHE root, beside the kernel. They are reproducible downloads, so
 * `af cache set-path --move` carries them and a wiped cache costs one refetch, not a
 * reinstall.
 */
export function toolPath(cacheDir: string, tool: ToolSpec, platform: NodeJS.Platform = process.platform): string {
  const exe = platform === 'win32' ? '.exe' : '';
  return join(cacheDir, 'tools', `${tool.name}${exe}`);
}

/**
 * Ensure a tool exists, fetching it once if not.
 *
 * by design: `PATH` wins. Someone who already has yt-dlp — a package manager, a pinned
 * corporate build — should keep using theirs; af downloading a second copy behind their
 * back would make its behaviour differ from the same command run by hand.
 */
export async function ensureTool(
  cacheDir: string,
  tool: ToolSpec,
  opts: { onProgress?: (msg: string) => void; envOverride?: string | undefined } = {},
): Promise<FetchOutcome> {
  if (opts.envOverride) {
    try {
      await access(opts.envOverride);
      return { ok: true, path: opts.envOverride, downloaded: false, version: 'external', bytes: 0, sha256: null, error: null };
    } catch {
      /* the override points nowhere; fall through and fetch af's own copy */
    }
  }
  const target = toolPath(cacheDir, tool);
  const asset = tool.asset(process.platform, process.arch);
  if (!asset) {
    return {
      ok: false,
      path: target,
      downloaded: false,
      version: tool.version,
      bytes: 0,
      sha256: null,
      error: `no published ${tool.name} build for ${process.platform}/${process.arch}`,
    };
  }
  return fetchTo(target, asset, tool.version, opts.onProgress ?? (() => {}), tool.name);
}
