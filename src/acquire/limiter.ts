/**
 * Cross-process per-host rate limiter.
 *
 * WHY IT CANNOT LIVE IN THE PROCESS: every `af get` is an independent short-lived
 * process. An agent that fires ten fetches at one host in parallel — the normal
 * way agents work — would issue ten simultaneous requests no matter what an
 * in-process limiter said. The declared rps would be unenforceable by construction.
 *
 * by design: state is plain files under the cache dir, guarded by an exclusive-create
 * lockfile. A native SQLite binding would be the obvious choice, but it needs a
 * prebuild per platform and Node ABI; when one is missing the failure is a node-gyp
 * compile error on a machine without build tools, which is both unactionable and
 * fatal to a tool whose selling point is that it just runs.
 *
 * by design: concurrency slots are LEASES carrying a pid and an expiry. Agents
 * routinely kill fetches on timeout, and on Windows a killed process does not
 * reliably run cleanup handlers — so a slot that is only released on exit would
 * leak, and after two kills every later fetch to that host would block forever.
 */
import { open, readFile, writeFile, rename, mkdir, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface HostPolicy {
  /** Requests per second. 0 disables the rate component. */
  rps: number;
  /** Simultaneous in-flight requests to this host across all processes. */
  maxConcurrency: number;
  /** Tokens the bucket may accumulate, allowing a short burst after idling. */
  burst: number;
  /** Hard ceiling per UTC day. 0 disables. */
  dailyCap: number;
}

export const DEFAULT_POLICY: HostPolicy = { rps: 2, maxConcurrency: 2, burst: 4, dailyCap: 0 };

/**
 * Floor for a concurrency lease.
 *
 * by design: taking a slot costs a lock plus two file operations, which on a cold
 * filesystem is comfortably over a hundred milliseconds. A caller that asked for a
 * shorter lease would hold a slot that expires while the request is still in
 * flight — the reaper would hand the same slot to someone else and the concurrency
 * guarantee would silently stop holding. Clamping is safer than trusting the caller.
 */
export const MIN_LEASE_TTL_MS = 1000;

interface Lease {
  pid: number;
  expiresAt: number;
}

interface HostState {
  schema_version: 1;
  /** Token bucket. */
  tokens: number;
  lastRefillMs: number;
  /** Live concurrency leases. */
  leases: Lease[];
  /** UTC day string -> count. Only today's entry is retained. */
  dayKey: string;
  dayCount: number;
}

export type AcquireOutcome =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; reason: 'rate'; retryAfterSeconds: number }
  | { ok: false; reason: 'concurrency'; retryAfterSeconds: number }
  | { ok: false; reason: 'daily_cap'; retryAfterSeconds: number };

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Exclusive-create lock with stale detection, so a crashed holder cannot wedge a host. */
async function withLock<T>(lockPath: string, fn: () => Promise<T>, staleMs = 5000): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      await fh.writeFile(String(process.pid));
      await fh.close();
      try {
        return await fn();
      } finally {
        await unlink(lockPath).catch(() => {});
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // Someone holds it. Break a stale lock rather than deadlock.
      try {
        const s = await stat(lockPath);
        if (Date.now() - s.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error(`limiter: lock timeout on ${lockPath}`);
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
    }
  }
}

export class HostLimiter {
  constructor(
    private readonly dir: string,
    private readonly policy: HostPolicy = DEFAULT_POLICY,
  ) {}

  private base(host: string): string {
    return join(this.dir, createHash('sha1').update(host).digest('hex').slice(0, 16));
  }

  private async load(host: string): Promise<HostState> {
    try {
      const s = JSON.parse(await readFile(`${this.base(host)}.json`, 'utf8')) as HostState;
      if (s.schema_version === 1) return s;
    } catch {
      /* fresh state */
    }
    return {
      schema_version: 1,
      tokens: this.policy.burst,
      lastRefillMs: Date.now(),
      leases: [],
      dayKey: utcDayKey(),
      dayCount: 0,
    };
  }

  private async save(host: string, s: HostState): Promise<void> {
    const p = `${this.base(host)}.json`;
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s), 'utf8');
    await rename(tmp, p);
  }

  /**
   * Try to take one slot plus one token. Non-blocking; the caller decides whether
   * to wait, because only the caller knows its deadline.
   */
  async tryAcquire(host: string, leaseTtlMs: number): Promise<AcquireOutcome> {
    const ttl = Math.max(MIN_LEASE_TTL_MS, leaseTtlMs);
    await mkdir(this.dir, { recursive: true });
    const lock = `${this.base(host)}.lock`;
    return withLock(lock, async () => {
      const s = await this.load(host);
      const now = Date.now();

      // Reap leases that expired or whose holder is gone.
      s.leases = s.leases.filter((l) => l.expiresAt > now && pidAlive(l.pid));

      const today = utcDayKey(now);
      if (s.dayKey !== today) {
        s.dayKey = today;
        s.dayCount = 0;
      }
      if (this.policy.dailyCap > 0 && s.dayCount >= this.policy.dailyCap) {
        await this.save(host, s);
        // by design: the cap resets at the UTC boundary, so the retry hint is
        // honest about being hours away rather than pretending a short backoff helps.
        const msToMidnight = Date.parse(`${today}T23:59:59.999Z`) - now + 1;
        return { ok: false, reason: 'daily_cap', retryAfterSeconds: Math.ceil(msToMidnight / 1000) };
      }

      if (this.policy.rps > 0) {
        const elapsed = (now - s.lastRefillMs) / 1000;
        s.tokens = Math.min(this.policy.burst, s.tokens + elapsed * this.policy.rps);
        s.lastRefillMs = now;
        if (s.tokens < 1) {
          await this.save(host, s);
          return {
            ok: false,
            reason: 'rate',
            retryAfterSeconds: Math.max(1, Math.ceil((1 - s.tokens) / this.policy.rps)),
          };
        }
      }

      if (s.leases.length >= this.policy.maxConcurrency) {
        const soonest = Math.min(...s.leases.map((l) => l.expiresAt));
        await this.save(host, s);
        return {
          ok: false,
          reason: 'concurrency',
          retryAfterSeconds: Math.max(1, Math.ceil((soonest - now) / 1000)),
        };
      }

      if (this.policy.rps > 0) s.tokens -= 1;
      s.dayCount += 1;
      const lease: Lease = { pid: process.pid, expiresAt: now + ttl };
      s.leases.push(lease);
      await this.save(host, s);

      return {
        ok: true,
        release: async () => {
          await withLock(lock, async () => {
            const cur = await this.load(host);
            cur.leases = cur.leases.filter((l) => !(l.pid === lease.pid && l.expiresAt === lease.expiresAt));
            await this.save(host, cur);
          }).catch(() => {});
        },
      };
    });
  }

  /**
   * Wait for a slot up to `deadlineMs`.
   *
   * by design: on timeout this reports the *rate-limited* condition, not a plain
   * timeout, and carries retryAfter. A bare timeout would strip the one piece of
   * information the caller needs in exactly the case where backing off is correct.
   */
  async acquire(
    host: string,
    deadlineMs: number,
    leaseTtlMs: number,
  ): Promise<AcquireOutcome> {
    const until = Date.now() + deadlineMs;
    let last: AcquireOutcome = { ok: false, reason: 'rate', retryAfterSeconds: 1 };
    let waitMs = 50;
    for (;;) {
      last = await this.tryAcquire(host, leaseTtlMs);
      if (last.ok) return last;
      if (last.reason === 'daily_cap') return last; // waiting cannot help
      if (Date.now() + waitMs >= until) return last;
      await new Promise((r) => setTimeout(r, waitMs + Math.floor(Math.random() * 25)));
      waitMs = Math.min(waitMs * 2, 1000);
    }
  }

  /** Diagnostics for `af doctor` / debugging. */
  async inspect(host: string): Promise<HostState> {
    return this.load(host);
  }
}
