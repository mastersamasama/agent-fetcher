# User guide

Task-oriented. Find what you are trying to do; the exhaustive flag list is in the
[command reference](COMMANDS.md).

> **If you use af through an agent, you probably do not need this document.** Install the
> skill ([README](../README.md#install-the-skill-the-usual-way)) and ask for what you want —
> the agent picks the command, reads the exit code, and tells you when something needs a
> human. This guide is for driving the CLI yourself: scripting it, debugging a route the
> agent took, or working out what is possible before you ask for it.

---

## Read a page and keep its figures

```bash
af get "https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html" --images path
```

`--images path` downloads the figures and puts `file://` URIs where they appeared. This is
the reason af exists over `curl | html2md`: the extractor that yields the most *text* on
that page keeps **0 of 17** figures, while another keeps all 17 at identical text length.

The default, `--images caption`, keeps a placeholder and the alt text with no network cost —
use it when you only need to know a figure was there.

## Read a PDF, a Word file, a spreadsheet or a deck

Same command. Format comes from the bytes, so an extensionless URL still works:

```bash
af get "https://arxiv.org/pdf/1706.03762" --full
af get "https://example.com/spec.docx"
af get "https://example.com/data.xlsx"
af get "https://example.com/deck.pptx"
```

What you get:

- **PDF** — text with headings, and figures **rendered at their position**, so a diagram
  lands next to its caption. Vector figures included, which is most figures in papers.
- **docx** — markdown with embedded images extracted inline.
- **xlsx** — one GFM table per sheet, with formula **results** rather than formulas. Long
  or wide sheets are capped and the cap is stated.
- **pptx** — one section per slide, in order, **including speaker notes**.

Also handled: **csv/tsv** (RFC 4180 quoting, delimiter sniffed from the header), **xml**
(an indented outline — no record shape is invented, because an arbitrary XML document has
none), **epub** (chapters in spine order, which is the order the book declares; the zip's
own order is usually alphabetical, so `chapter10` would come before `chapter2`) and
**yaml / toml / ini / .txt / .log** (emitted verbatim in a fenced block — YAML is
whitespace-significant, so reflowing it as prose would change what it means).

Before the text formats were handled, a YAML file fell through to the HTML pipeline and came
back as "the served HTML assembles its body with JavaScript" — false, and expensive, because
the documented remedy is to escalate to a browser.

**A scanned document returns exit 23** and says it has no text layer. af has no OCR and does
not pretend: it would rather tell you than hand you plausible wrong text.

**Legacy `.doc`/`.xls`/`.ppt` are refused by name.** They are OLE2 binaries rather than
zips. Open the file once and save it as `.docx`/`.xlsx` — one action, against a parser this
project cannot validate.

## Read a video

```bash
af get "https://www.youtube.com/watch?v=aircAruvnKk" --session <id>
af get "https://www.bilibili.com/video/BV1qh3W6bEqf"
```

Nothing about this is YouTube-specific. af asks yt-dlp's extractor table whether it knows
the URL, so roughly 1750 sites work with no configuration.

**Nothing to install.** If no `yt_dlp` module is importable, af downloads the standalone
build the first time you read a video — once, pinned, and never on a plain page fetch. Your
own installation always wins; `AF_YTDLP_PATH` overrides both.

You get the title, description, transcript with a timestamp every ~30s, and threaded
comments with like counts.

**Sites differ in what "subtitles" means, and af says which it got.** bilibili's anonymous
track is `danmaku` — audience bullet comments timed to the video — so it appears under
*"Audience comments over time"*, not *"Transcript"*. Those answer different questions and
conflating them would answer the wrong one.

**Both YouTube and bilibili gate the good tracks behind a login.** bilibili's player shows
「登入可享」 and returns an empty subtitle list to anonymous callers; YouTube allows roughly
ten anonymous requests before demanding an account. The fix is the same for both:

```bash
af login "https://www.youtube.com" --i-am-a-human   # or bilibili.com
af sessions ls                                       # note the id
af get "<video url>" --session <id>
```

## Find pages

```bash
af search "kdd cup 2020 debiasing solution"
af search "async runtime" --source news.ycombinator.com     # bare hostname, no setup
af search "how to shard" --source @mysite --hybrid
```

The default needs **no API key and no external service**. `--hybrid` runs every channel in
parallel instead of stopping at the first that answers; use it when you want corroboration
rather than speed.

If a result's `engine` reads `ddg(failover_from_brave:http_429)`, the primary engine
rate-limited you and af substituted the other. That is a degradation — DuckDuckGo honours
`site:` poorly — so a site-scoped search may come back empty when it would otherwise match.

## Register a site as a named source

Check first whether you need to: `--source <hostname>` already works for any host via a
`site:` search. Register an adaptor to do **better** than that.

```bash
af adaptor ls --json                     # working examples of every field
cat > /tmp/hn.json <<'EOF'
{ "schemaVersion": 1, "id": "hackernews", "label": "@hn",
  "description": "Hacker News: technical discussion threads. Use for practitioner opinion and debate on tools and papers, not for primary documentation.",
  "hosts": ["news.ycombinator.com", "hn.algolia.com"],
  "search": [
    { "kind": "json_api", "name": "hn/algolia",
      "url": "https://hn.algolia.com/api/v1/search?query={query}&hitsPerPage={limit}",
      "itemsPath": "hits",
      "urlTemplate": "https://news.ycombinator.com/item?id={objectID}",
      "titleTemplate": "{title}",
      "snippetTemplate": "{points} points, {num_comments} comments, by {author}" },
    { "kind": "site_fallback" }
  ],
  "acquire": { "rps": 1, "maxConcurrency": 2 } }
EOF
af adaptor add /tmp/hn.json
af adaptor test @hn "rust async"         # actually runs every channel
```

**Always run `test`.** A schema-valid adaptor whose selectors match nothing is the normal
failure and validation cannot see it.

**Write a real `description`.** It is what an agent reads to decide whether this source is
worth searching, so "Bilibili" is useless and "Chinese video platform; good for Mandarin
tech talks and tutorials" is actionable. Under 20 characters is rejected, because a
placeholder crowds out the honest "no description" signal.

To add one to a source you already registered, re-add it with the field — `add` overwrites
by `id`, so nothing else changes:

```bash
af adaptor ls --json | jq '.adaptors[] | select(.label=="@hn")'   # see what is stored
# edit the definition, adding "description", then:
af adaptor add /tmp/hn.json
af adaptor ls --markdown                                          # every source and its purpose
```

`af adaptor ls --markdown` is the view worth keeping in front of an agent: one line per
source saying what it is for.

**A channel that needs a login** now works: `af search` and `af adaptor test` both apply a
stored session for the adaptor's hosts. Measured on bilibili — its search endpoint answers a
few anonymous calls and then returns a risk-control voucher indefinitely, which af names as
such rather than reporting "no results". Run `af login <site> --i-am-a-human` once and the
channel works.

**Declaring a site as media** is only needed when yt-dlp does not already know it, or when
it does and you want the article instead:

```json
{ "reads": { "media": true, "langs": ["zh-Hans", "zh", "en"] } }
```

## Get past a block

Read the exit code; it tells you which problem you have.

| You got | It means | Do this |
|---|---|---|
| 11 BLOCKED | Anti-bot challenge | **Not** a login problem. Try a different exit, or another source |
| 12 AUTH_REQUIRED | Login wall | `af login <url> --i-am-a-human` once, then `--session <id>` |
| 14 with `detectors` | Client-rendered | Retry without `--stage http`. **Not** a credentials problem |
| 16 ROBOTS_DISALLOWED | Site policy | Your call whether to override |
| 19 SOFT_DEGRADED | Truncated content — **it is on stdout** | Use it, and say it may be partial |
| 23 UNSUPPORTED_FORMAT | No text layer | A scan. No flag changes this |

`af login` takes **one action** from you: sign in in the window that opens. af watches the
page, closes the window and saves the session itself — no returning to the terminal, no
keypress. It stores cookies *and* localStorage, so token-based sites survive too.

## Use your own proxy subscription

If you have a clash/mihomo subscription link:

```bash
af proxy sub add "https://provider/api/v1/client/subscribe?token=..." --label mine
af proxy test "https://the-site-you-actually-want/"
af proxy use --target "https://the-site-you-actually-want/"
af get "<url>" --proxy http://127.0.0.1:7897
af proxy stop      # when done
```

**Test against the site you want, not a generic health check.** Measured across 56 nodes:
54 reached one test endpoint, 52 reached google.com, 50 reached tech.meituan.com — three
different sets. "Is this node up" is the wrong question.

`af proxy use` with no node picks the fastest reachable one and prefers a residential exit
on a near tie, because services like YouTube and Cloudflare treat residential addresses as
human.

**Nothing to install.** af downloads its own proxy kernel the first time you run
`af proxy use` or `test` — once, pinned to a known version, and only after it has confirmed
you actually have nodes to route through. Set `AF_MIHOMO_PATH` to use your own instead.

Your subscription token is stored `0600` outside the cache, never printed, and redacted in
every output. af runs its **own** mihomo on 7897/9097 and does not touch a client you
already run on 7890.

Two things that will otherwise look like af failing:

- **Some subscription links expire in minutes.** A provider may serve the config only for a
  short window after you enable it in their panel; outside it you get a short notice instead
  of nodes and `af proxy sub add` reports 0. That is the provider.
- **A system-wide proxy client changes what node selection means.** If one is running with
  fake-ip or TUN, your traffic can leave through *its* exit rather than the node af picked —
  measured here: two nodes in different countries egressing from the same address. If
  switching nodes appears to do nothing, check that first.

## Move where af keeps its data

```bash
af cache path                                   # what is where
af cache set-path "/path/with/room" --move      # works across drives
af cache gc                                     # sweep expired entries
```

The setting persists to config.json rather than an environment variable, so it applies to
every later invocation and not just the shell that set it. `sessions/` holds logins — the
one thing there a refetch cannot rebuild — and `gc` never touches it.

## Fetch several URLs

```bash
af get "<a>" "<b>" "<c>" --jsonl
```

One invocation shares a browser context; separate calls each pay an ~8.5s cold start.
**Use `--jsonl`**: batch mode emits one object per URL, and pretty-printed JSON objects back
to back cannot be parsed without a streaming parser.

## Follow what a page cites

```bash
af get "<url>" --json | jq '.links.items[] | select(.kind=="doc" or .kind=="code")'
```

`links.items` is the **article's** links, not the page's navigation, ranked so external
documentation and code come first. A page has 40-200 navigation anchors against maybe 10 in
the body; following the wrong set is how a three-step crawl becomes a site mirror.

Compare `links.total` with `links.items.length` and raise `--links <n>` if you are seeing a
subset.

## Diagnose

```bash
af doctor --json
```

Every dependency with a `status` and a `remediation`. `degraded` entries — no proxy
listener, no SearXNG — are normal and block nothing.
