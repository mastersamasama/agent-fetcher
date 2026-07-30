/**
 * Session vault.
 *
 * What is stored here is password-equivalent: cookies that grant access to the
 * user's authenticated views. The primary consumer of this tool is an LLM that
 * reads attacker-controlled pages, so the threat model is not "someone steals the
 * laptop", it is "the agent is talked into exfiltrating this".
 *
 * Consequences, all deliberate:
 *  - encrypted at rest with DPAPI on Windows via PowerShell's ProtectedData, which
 *    needs no native module; elsewhere the file is owner-only and the weaker
 *    protection is REPORTED rather than quietly assumed
 *  - cookies are injected per host, never wholesale
 *  - there is no export command. A plaintext export would be a ready-made
 *    exfiltration primitive for exactly the caller this tool serves.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, chmod, readdir, unlink, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface StoredSession {
  schema_version: 1;
  id: string;
  host: string;
  created_at: string;
  /** The exit identity that created it; replaying elsewhere often invalidates it. */
  created_with_exit: string | null;
  /** The UA Chrome sent during login. Reusing the session under a different UA is a signal. */
  origin_user_agent: string | null;
  cookies: StoredCookie[];
  /**
   * localStorage per origin.
   *
   * by design: OPTIONAL, and the schema version stays 1. The field is purely additive, so
   * a vault file written before it existed still loads — it simply has no origins, which
   * is exactly what was true when it was written. Bumping the version would have
   * invalidated every stored login to record that we now save more.
   *
   * Only the BROWSER stage can use this; the HTTP stage has no localStorage to put it in.
   * It is stored anyway because a site holding its token there is logged out at the
   * browser stage without it — see handoff.ts captureState.
   */
  origins?: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
  /** Which gate the human cleared, when this session came from a handoff. */
  cleared_gate?: 'auth' | 'challenge' | null;
}

export type Protection = 'dpapi' | 'file_permissions_only';

function runPowerShell(script: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    ps.stdout.on('data', (d) => (out += String(d)));
    ps.stderr.on('data', (d) => (err += String(d)));
    ps.on('error', reject);
    ps.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
    if (input !== undefined) {
      ps.stdin.write(input);
    }
    ps.stdin.end();
  });
}

/** DPAPI, CurrentUser scope: only this Windows account can decrypt. */
async function dpapiProtect(plain: string): Promise<string> {
  const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd()
$bytes = [System.Text.Encoding]::UTF8.GetBytes($in)
$prot = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
[Convert]::ToBase64String($prot)`;
  return runPowerShell(script, plain);
}

async function dpapiUnprotect(b64: string): Promise<string> {
  const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($in)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
[System.Text.Encoding]::UTF8.GetString($plain)`;
  return runPowerShell(script, b64);
}

export function sessionIdFor(host: string): string {
  return createHash('sha256').update(host.toLowerCase()).digest('hex').slice(0, 12);
}

interface Envelope {
  schema_version: 1;
  protection: Protection;
  host: string;
  id: string;
  created_at: string;
  payload: string;
}

export class SessionVault {
  constructor(private readonly dir: string) {}

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** DPAPI where available; otherwise say so instead of implying encryption. */
  async protection(): Promise<Protection> {
    if (process.platform !== 'win32') return 'file_permissions_only';
    try {
      const round = await dpapiUnprotect(await dpapiProtect('probe'));
      return round === 'probe' ? 'dpapi' : 'file_permissions_only';
    } catch {
      return 'file_permissions_only';
    }
  }

  async save(session: StoredSession): Promise<{ id: string; protection: Protection }> {
    await mkdir(this.dir, { recursive: true });
    const prot = await this.protection();
    const body = JSON.stringify(session);
    const envelope: Envelope = {
      schema_version: 1,
      protection: prot,
      host: session.host,
      id: session.id,
      created_at: session.created_at,
      payload: prot === 'dpapi' ? await dpapiProtect(body) : Buffer.from(body, 'utf8').toString('base64'),
    };
    const p = this.path(session.id);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(envelope), 'utf8');
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, p);
    return { id: session.id, protection: prot };
  }

  async load(id: string): Promise<StoredSession | null> {
    let env: Envelope;
    try {
      env = JSON.parse(await readFile(this.path(id), 'utf8')) as Envelope;
    } catch {
      return null;
    }
    try {
      const body =
        env.protection === 'dpapi'
          ? await dpapiUnprotect(env.payload)
          : Buffer.from(env.payload, 'base64').toString('utf8');
      return JSON.parse(body) as StoredSession;
    } catch {
      return null;
    }
  }

  async forHost(host: string): Promise<StoredSession | null> {
    return this.load(sessionIdFor(host));
  }

  /** Metadata only — never the cookie values. */
  async list(): Promise<Array<{ id: string; host: string; created_at: string; protection: Protection }>> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: Array<{ id: string; host: string; created_at: string; protection: Protection }> = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const env = JSON.parse(await readFile(join(this.dir, n), 'utf8')) as Envelope;
        out.push({ id: env.id, host: env.host, created_at: env.created_at, protection: env.protection });
      } catch {
        /* skip unreadable */
      }
    }
    return out;
  }

  async remove(id: string): Promise<boolean> {
    try {
      await unlink(this.path(id));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Cookies for one host only.
   *
   * by design: a stored session must never contribute cookies to a request for a
   * different domain. Sending the whole jar would leak one site's credentials to
   * every other site the tool touches.
   */
  static cookiesForHost(session: StoredSession, host: string): Record<string, string> {
    const h = host.toLowerCase();
    const out: Record<string, string> = {};
    for (const c of session.cookies) {
      const d = c.domain.replace(/^\./, '').toLowerCase();
      if (h === d || h.endsWith(`.${d}`)) out[c.name] = c.value;
    }
    return out;
  }
}
