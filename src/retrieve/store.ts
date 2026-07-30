/**
 * Persistence for adaptors an operator (or an agent on their behalf) adds at runtime.
 *
 * WHY THIS EXISTS: the Adaptor type has carried `source: 'user' | 'project'` since the
 * first version, but nothing ever loaded them — the only adaptors that existed were the
 * ones compiled into BUILTIN_ADAPTORS. So "register this site as a source" meant editing
 * TypeScript and rebuilding, which an agent asked to do it in a conversation cannot do.
 * The declared feature was unreachable.
 *
 * by design: one file per adaptor under the CONFIG directory, not the cache directory.
 * An adaptor is configuration a person authored; `af cache gc` and `af cache set-path`
 * must never be able to sweep or orphan it. The cache is disposable, this is not.
 *
 * by design: one file each rather than a single adaptors.json. Adding and removing become
 * atomic single-file operations with no read-modify-write race between two concurrent
 * `af adaptor add` calls, and a file that fails to parse takes out one adaptor instead of
 * every adaptor.
 */
import { mkdir, readFile, writeFile, readdir, unlink, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { configPath } from '../config.js';
import { AdaptorRegistry, BUILTIN_ADAPTORS, type Adaptor } from './registry.js';

export function adaptorDir(): string {
  return join(dirname(configPath()), 'adaptors');
}

/** Filesystem-safe id. Rejects rather than sanitises, so the stored id is the real id. */
export function validAdaptorId(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
}

export interface LoadedAdaptors {
  adaptors: Adaptor[];
  /** Files that could not be used, with the reason — never silently skipped. */
  problems: Array<{ file: string; reason: string }>;
}

/**
 * Read every user adaptor.
 *
 * by design: a bad file is REPORTED, not ignored. An adaptor that silently fails to load
 * presents as "the site has no adaptor", and af's implicit-adaptor fallback then makes
 * that look like normal operation — the author would see a `site:` search working and
 * never learn their file has a typo.
 */
export async function loadUserAdaptors(): Promise<LoadedAdaptors> {
  const dir = adaptorDir();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { adaptors: [], problems: [] };
  }
  const adaptors: Adaptor[] = [];
  const problems: LoadedAdaptors['problems'] = [];
  for (const n of names.sort()) {
    if (!n.endsWith('.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, n), 'utf8'));
    } catch (e) {
      problems.push({ file: n, reason: `unreadable or not json: ${String(e).slice(0, 120)}` });
      continue;
    }
    const a = parsed as Adaptor;
    const errs = AdaptorRegistry.validate(a);
    if (errs.length > 0) {
      problems.push({ file: n, reason: errs.join('; ') });
      continue;
    }
    adaptors.push({ ...a, source: a.source === 'project' ? 'project' : 'user' });
  }
  return { adaptors, problems };
}

/**
 * The registry an actual command should use.
 *
 * Layer order is builtin -> user -> project, and later layers shadow earlier ones by id,
 * which is what makes overriding a built-in possible: an operator whose site changed its
 * markup should not have to wait for a release.
 */
export async function buildRegistry(): Promise<{ registry: AdaptorRegistry; problems: LoadedAdaptors['problems'] }> {
  const { adaptors, problems } = await loadUserAdaptors();
  const registry = new AdaptorRegistry(BUILTIN_ADAPTORS);
  for (const a of adaptors) registry.add(a);
  return { registry, problems };
}

export async function saveUserAdaptor(a: Adaptor): Promise<{ path: string; overwrote: boolean }> {
  const dir = adaptorDir();
  await mkdir(dir, { recursive: true });
  const p = join(dir, `${a.id}.json`);
  let overwrote = false;
  try {
    await readFile(p, 'utf8');
    overwrote = true;
  } catch {
    /* new */
  }
  // Written to a temp file and renamed, so a concurrent read never sees a partial file.
  const tmp = `${p}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ ...a, source: 'user' }, null, 2) + '\n', 'utf8');
  await rename(tmp, p);
  return { path: p, overwrote };
}

export async function removeUserAdaptor(id: string): Promise<boolean> {
  try {
    await unlink(join(adaptorDir(), `${id}.json`));
    return true;
  } catch {
    return false;
  }
}
