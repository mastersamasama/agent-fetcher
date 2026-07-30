/**
 * Local proxy kernel detection (clash / mihomo / any mixed-port listener).
 *
 * WHY THIS EXISTS: `proxy.mode: 'auto'` was the DEFAULT and did nothing. `af doctor`
 * probed 127.0.0.1:7890 and reported it as a health check with the remediation "start
 * clash/mihomo with a mixed port" — while no code path ever built a proxy URL from that
 * port. So an operator running clash saw af report the proxy as reachable, saw
 * `provenance.proxy.mode: auto`, and every request still went out direct. The health check
 * advertised an integration that did not exist.
 *
 * Sharing one already-configured proxy kernel is the cheapest way to get a different exit:
 * it needs no credentials in af's config, it inherits whatever rules the operator already
 * maintains, and it is the setup they are most likely to already have.
 *
 * by design: af READS the kernel's listener. It never writes to a controller API to change
 * the selected node — that would change the exit for every other program on the machine, a
 * global side effect nobody asked for and nobody can see. Rotation happens over
 * AF_PROXY_POOL, which is af's own list.
 */
import { createConnection } from 'node:net';

/** One TCP connect. Cheap enough to run once per invocation, too slow to run per request. */
export function tcpProbe(port: number, host = '127.0.0.1', timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ port, host });
    const done = (v: boolean): void => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

export interface ResolvedProxy {
  /** The proxy to use, or null for a direct connection. */
  url: string | null;
  /** What actually happened, for provenance. Never inferred by the reader. */
  mode: 'explicit' | 'local_kernel' | 'direct';
  /**
   * Why, in a form an operator can act on. Present even on success, because "auto but no
   * kernel found" and "auto and using the kernel" look identical in every other field.
   */
  detail: string;
}

/**
 * Decide the exit for this invocation.
 *
 * Precedence: an explicit `--proxy` or AF_PROXY_URL always wins — someone who named a
 * proxy meant that one. Then `auto` consults the local kernel. `off` never proxies, and
 * `passive` means "only what I named", which is how to keep af direct while leaving a
 * kernel running for everything else.
 */
export async function resolveProxy(input: {
  mode: 'auto' | 'passive' | 'off';
  mixedPort: number;
  explicit?: string | undefined;
}): Promise<ResolvedProxy> {
  if (input.explicit) {
    return { url: input.explicit, mode: 'explicit', detail: 'an explicit proxy was given and always wins' };
  }
  if (input.mode === 'off') {
    return { url: null, mode: 'direct', detail: 'proxy.mode is off' };
  }
  if (input.mode === 'passive') {
    return { url: null, mode: 'direct', detail: 'proxy.mode is passive: only an explicitly named proxy is used' };
  }
  const up = await tcpProbe(input.mixedPort);
  return up
    ? {
        // http:// rather than socks5://: a clash/mihomo mixed port speaks both, and the
        // HTTP CONNECT path is the one every transport here supports without extra work.
        url: `http://127.0.0.1:${input.mixedPort}`,
        mode: 'local_kernel',
        detail: `local proxy kernel answering on 127.0.0.1:${input.mixedPort}`,
      }
    : {
        url: null,
        mode: 'direct',
        detail: `proxy.mode is auto but nothing is listening on 127.0.0.1:${input.mixedPort}`,
      };
}
