# Exits, rate limits and proxies

**Read this when a site is refusing you, rate-limiting you, or you need a specific exit
country.** For an ordinary fetch, none of it applies.

`af` limits itself per host and persists that across processes, so parallel invocations do
not collectively hammer one site. On exit 13, honour `retry_after` rather than retrying.

**Subscription-backed exits.** If the user has a proxy subscription (a clash/mihomo link),
af can manage a pool from it:

```
af proxy sub add "<subscription url>" --label <name>   # token is stored encrypted, never printed
af proxy test "https://the-site-you-want/"             # which nodes reach THAT site
af proxy use --target "https://the-site-you-want/"     # pick the fastest, preferring residential
af get <url> --proxy http://127.0.0.1:7897
af proxy status | af proxy stop
```

**Nothing to install.** af runs its own proxy kernel and downloads it on first use — one
~16 MB fetch, pinned to a known version, then never again. It listens on a port of its own,
so it never disturbs a clash client the user already runs.

Two things worth telling the user rather than discovering for them:

- **A subscription may be time-limited.** Some providers issue a link that only serves the
  config for a few minutes after the user enables it in their web panel; outside that window
  it returns a short notice instead of nodes, and `af proxy sub add` reports 0 nodes. That is
  the provider, not af.
- **A system-wide proxy client changes what node selection means.** If one is running with
  fake-ip or TUN, af's traffic can leave through *its* exit rather than the node af selected
  — measured: two nodes in different countries egressing from the same address. If exit
  selection appears to do nothing, that is the first thing to check.

Reachability is **per target**. Measured on 56 real nodes: 54 reached one test endpoint, 52
reached google.com, 50 reached tech.meituan.com — three different sets. So test against the
site you actually want, not a generic health check.

af runs its **own** mihomo on 7897/9097 and never touches a client the user already runs on
7890. It needs the mihomo binary; `af proxy status` says where to put it.

For a site that needs a different exit:

- **A local proxy kernel** (clash, mihomo, anything with a mixed port). Default
  `proxy.mode: auto` probes `127.0.0.1:7890` once per invocation and routes through it if
  something answers. `af doctor` says whether it found one; `provenance.proxy` on every
  fetch says what actually happened (`local_kernel` / `explicit` / `direct`) — read that
  rather than assuming.
- **One named proxy**: `--proxy <url>`, or `AF_PROXY_URL`. Always wins over the kernel.
- **A pool, for rotation**: `AF_PROXY_POOL="socks5://a:1080@TW,socks5://b:1080@JP"`.
  This is the only thing that makes rotation possible — `provenance.proxy.pool_size` of 1
  means the identity axis cannot rotate however the exit was obtained, and `identity_axis:
  degenerate` says so explicitly.
- `AF_PROXY_MODE=passive` keeps `af` direct while leaving the kernel up for everything else.

`af` reads the kernel's listener and never writes to its controller API — changing the
selected node would change the exit for every other program on the machine.


