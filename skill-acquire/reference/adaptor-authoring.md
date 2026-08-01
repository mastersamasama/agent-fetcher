# Adaptor authoring

**How to read this file.** Do the procedure, then read the section for **the kind you
chose, plus `site_fallback`** — that one is not a choice, every adaptor ends with it. Skip
the other two; they are independent and reading them teaches you nothing about yours.

Coming back for a second kind later is normal, not a failure of this advice: the
troubleshooting guide sends a `native` author here to switch to `json_api`, and that is the
moment to read that section.

If something already failed, go to
[adaptor-troubleshooting.md](adaptor-troubleshooting.md) instead — it is indexed on the
exact error string.

---

## What an adaptor is, and when you do not need one

An adaptor tells `af` three things about a source: which **hosts** belong to it, how to
**search inside** it, and optionally how to **extract** from it.

**A host with no adaptor already works.** `af search "<q>" --source example.com` generates
an implicit adaptor whose only channel is a `site:`-scoped web search. Register an adaptor
to do something *better* than that — a real search API, a native search page, or a
description that helps an agent choose this source over another.

---

## Procedure

```
1. probe    → af get "<the site's search url>" --json --full
2. choose   → the table below, from what the probe returned
2b. PROBE AGAIN, if step 2 sent you to a different endpoint (an API):
              af get "<that endpoint, with a real query>" --json --full
              You cannot write itemsPath or any {field} without seeing this response.
3. write    → the one channel section for your kind, + a trailing site_fallback
4. store    → af adaptor add <file.json>          (validates before writing)
5. test     → af adaptor test @label "<a query you expect to match>"
6. verify   → read the SAMPLE ROW in the test output, not just the counts
7. iterate  → on failure, adaptor-troubleshooting.md
```

**Step 2b is where the field names come from.** `itemsPath`, and every `{field}` in
`urlTemplate` / `titleTemplate` / `snippetTemplate`, are read off that response. Guessing
them is what makes this feel like trial and error, and the guess usually survives step 5
because a wrong field name produces rows, just wrong ones.

If the probe returns exit 16, robots.txt disallows that path. **That is a decision for the
user, not for you** — report it and ask, rather than adding `--ignore-robots`.

You can still finish the job. Robots governs what `af get` will **read**; it does not gate a
search channel, so:

- **A `json_api` OR a `native` channel may still work.** Robots is enforced on reads, not on
  a channel's own request, so both kinds go out normally on a host `af get` refuses. Measured
  on lobste.rs, which disallows everything: a `native` channel on its HTML `/search?q=` page
  returned correct thread rows and passed with exit 0.
- **You cannot probe with `af get` here** — it returns exit 16 for every path, including the
  URL your channel will fetch successfully. Use the channels as the probe: register two or
  three candidates in one adaptor and read `af adaptor test`'s per-channel lines.
- Try in this order: `json_api` → `native` on the site's HTML search page → and only if both
  fail, `site_fallback` alone. Going straight to `site_fallback` costs a round trip and
  usually does not give the user what they asked for.
- If both really do fail, register **`site_fallback` and a `description`, and nothing else**.
  Results become findable and describable, which is real value.
- **Say so when you report back**: the rows that source returns will each hit exit 16 if the
  user asks to read one. Findable is not readable, and the user decides what to do about it.

**Step 5 is not optional.** A schema-valid adaptor whose selectors or paths match nothing
is the *normal* failure, and validation cannot see it — only running the channel can.

### A complete adaptor, to copy

Everything is one JSON object. `search` is an **array** of channel objects; `reads`,
`transform` and `acquire` are **nested objects** (the dotted names in the tables below are
paths, not literal keys).

```json
{
  "schemaVersion": 1,
  "id": "hackernews",
  "label": "@hn",
  "description": "Hacker News: practitioner discussion threads. Use for candid opinion and debate about tools and papers, not for primary documentation.",
  "hosts": ["news.ycombinator.com"],
  "search": [
    {
      "kind": "json_api",
      "name": "hn/algolia",
      "url": "https://hn.algolia.com/api/v1/search?query={query}&hitsPerPage={limit}&tags=story",
      "itemsPath": "hits",
      "urlTemplate": "https://news.ycombinator.com/item?id={objectID}",
      "titleTemplate": "{title}",
      "snippetTemplate": "{points} points, {num_comments} comments, by {author}"
    },
    { "kind": "site_fallback" }
  ],
  "transform": { "contentSelector": "article", "remove": [".ad"] },
  "acquire": { "rps": 1, "maxConcurrency": 2, "searchRps": 0.5 }
}
```

**To read an existing adaptor, use `af adaptor get @label`** — it emits exactly the shape
above, so you can edit it and pipe it straight back to `af adaptor add`. That is the
supported way to change one field (adding a `description`, fixing a template) without
retyping the document.

```bash
af adaptor get @hn > a.json    # edit a.json
af adaptor add a.json          # replaces it
```

**Note `&tags=story`.** Without it this endpoint returns COMMENTS as well, and a comment
row has `title: null` — the story's title is under `story_title`. So `"{title}"` rendered
as the literal `{title}` for any query that happened to match comments, while queries that
matched stories looked perfect. A filter that narrows a shared endpoint to the record type
your templates describe is part of writing the channel, not an optimisation.

`af adaptor ls --json` is a **display** view and is NOT re-addable: it wraps each channel as
`{name, kind, definition}` and omits `schemaVersion`, so feeding it back describes an
adaptor with no channels. `add` now refuses a replacement that would drop every channel
rather than accepting it, but reach for `get` and the question never comes up.

### What "it passed" looks like

`af adaptor test` prints one line per channel and a verdict, and **exits non-zero when a
channel the adaptor controls is broken**:

```
[ok  ] hn/algolia (json_api): 5 usable row(s) from https://hn.algolia.com/...
         e.g. Why asynchronous Rust doesn't work -> https://news.ycombinator.com/item?id=26406989
[ok  ] hackernews/site_fallback#1 (site_fallback): 5 result(s) via brave
         e.g. Async Rust never left the MVP state | Hacker News -> https://news.ycombinator.com/item?id=48019163

PASS: every channel the adaptor controls is working.
```

**The `e.g.` line is the only thing that shows correctness.** The counts prove the channel
returned rows; the sample proves they are the *right* rows. Before calling step 6 done,
check that sample for all three of:

- the **title** is the result's title, not an id, a date or an empty string
- the **URL** is a real page on the site — open one if you are unsure
- neither contains a literal `{field}`, which means that placeholder found nothing

A count alone cannot catch a wrong field name, and a `[ok ]` with five wrongly-built URLs
looks identical to a `[ok ]` with five correct ones.

Two kinds of failure, distinguished on purpose:

- `FAILED: n channel(s) the adaptor itself got wrong` → **exit 3**. Fix the adaptor.
- `UNVERIFIED (exit 19)` → nothing is broken, but **no channel was exercised**, so the
  adaptor has not been shown to work. Do not edit it; retry when the environment clears.
  This is its own exit code precisely so it is not confused with the line above.
- `NOTE: n channel(s) blocked by the environment` → rate limit, missing session, no
  SearXNG. **Not an adaptor fault**, so it never produces exit 3 — but a NOTE on a
  `json_api` or `native` channel means **the channel whose url and paths you authored was
  never exercised**, so step 5 has not happened for it. Retry later, or tell the user that
  channel is unverified. A NOTE on the trailing `site_fallback` is routine when other
  channels passed — you did not author anything it could get wrong. But when
  `site_fallback` is your **only** channel, a `throttled_or_empty` NOTE means nothing at
  all was verified; that is the exit-19 case, and `af search "<query>" --source <host>` is
  the cheaper way to confirm it later.

**Three outcomes, three exit codes:** `0` verified · `3` you must edit the adaptor ·
`19` nothing to fix, nothing proven.

A `[FAIL]` line directly above `PASS` is normal and is not damage — it is what an
environment-blocked channel looks like next to a working one:

```
[ok  ] devto/articles (json_api): 5 usable row(s) from https://dev.to/api/...
[FAIL] devto/site_fallback#1 (site_fallback): throttled_or_empty

NOTE: 1 channel(s) blocked by the environment ... Not an adaptor fault.

PASS: every channel the adaptor controls is working.
```

Exit 0. The channel you authored was exercised and worked; the keyless engine was busy.
Read the verdict line and the exit code, not the `[FAIL]` tag.

---

## 2. Choosing a channel kind

Decide from what the probe returned, not from what the site looks like. The probe's exit
code and its `provenance.extractor` field are what you read — `af` prints the exit code to
your shell, and `provenance` is a top-level key of the `--json` output.

| Exit | Means, for this purpose |
|---|---|
| `0` | It answered. Look at `provenance.extractor` |
| `11` | An anti-bot challenge stood in the way |
| `12` | A login wall |
| `14` | Nothing extractable. **With `evidence.detectors` present it is client-rendered** |
| `16` | robots.txt disallows this path. See below — it does not end the job |

Then:

| The probe returned | Use | Because |
|---|---|---|
| JSON (`provenance.extractor` is `json_passthrough`) | **`json_api`** | Faster, stabler, and the only thing that works on a site whose HTML holds nothing |
| HTML containing the result rows | **`native`** | The rows are addressable with CSS selectors |
| Exit 14 with `evidence.detectors` (client-rendered shell) | **`json_api`** | The HTML will never contain results — find the API the page calls (see below) |
| Exit 11 or 12 (challenge / login wall) | **`site_fallback` only** | The site's own search is not reachable without credentials you may not have |

**Finding a client-rendered site's API is worth the search.** A Docusaurus-style site can
serve a page whose entire text is CSS while its API returns exactly the ranked rows you
want.

**Look first at what the site's OWN search page calls.** Whatever that is, it is by
definition the best search this site has — better than anything its REST API exposes,
because it is what the site ships to its users. Very often it is a hosted search service
(Algolia, Elasticsearch, Typesense, Meilisearch) whose **public search-only key is embedded
in the page**, because it has to be for the browser to use it:

```bash
af get "https://mysite.test/" --raw | grep -io 'algolia[^"<>]\{0,60\}'
```

Measured on dev.to: the homepage carries `algolia-id` and `algolia-search-key`, and that
index answers a query with 3,875 full-text hits over titles *and* bodies back to 2016 —
where the documented REST endpoint returns a far thinner result. Nothing about that index
appears anywhere in the developer documentation, and it is invisible in extracted prose.
An author who only reads the docs will ship the weaker channel and never know.

Then, in order: an obvious `api.<host>`; an `/api/` or `/v1/` path on the same host; **a
different domain entirely** (Stack Overflow's is `api.stackexchange.com`, Hacker News' is
`hn.algolia.com`); or the site's own developer documentation.

A hosted-search endpoint is a `json_api` channel like any other — the key goes in the
`url`, and being on a third-party host is fine, since `hosts` describes whose *pages* these
are, not where the query goes. Treat an embedded key as public but not stable: it is
rotatable, so if the channel starts failing with a 401 or 403, re-read the page before
assuming the adaptor is wrong.

A channel's `url` may point at a host that is **not** in `hosts` — see the `hosts` row for
the rule. The HN example lists `hn.algolia.com` because that adaptor predates the rule; a
new adaptor should not copy that part.

### Always end with `site_fallback`

Whatever else you use, make the **last** channel `{"kind": "site_fallback"}`. Rate limits,
risk control and request signing each take out an API or selector channel and none of them
touch a `site:` web search. The source degrades instead of disappearing.

---

## 3. Writing it

### Top-level fields

| Field | Required | Meaning |
|---|---|---|
| `schemaVersion` | yes | Always `1` |
| `id` | yes | `^[a-z0-9][a-z0-9_-]{0,63}$` — it becomes a filename |
| `label` | yes | Must start with `@` |
| `hosts` | yes | Bare hostnames, no scheme. **Subdomains are matched automatically** — `example.com` covers `www.example.com` and `api.example.com`. **The rule: list only hosts whose PAGES belong to this source.** A channel's `url` may point anywhere; it does not need its host listed. So Stack Overflow lists `stackoverflow.com` and *not* `api.stackexchange.com`, because nobody fetches an article from the API host |
| `description` | no, but write one | One line saying what this source is **good for**, written for an agent choosing between sources. "Bilibili" is useless; "Chinese video platform; good for Mandarin tech talks with no English equivalent" is actionable. Minimum 20 characters, or omit entirely |
| `search[]` | no | Channels, tried in declaration order, **stopping once one returns 3 or more deduped results**. A channel that returns nothing does NOT stop the chain, which is what makes a trailing `site_fallback` work. `af search --hybrid` overrides this and runs them all in parallel |
| `reads.media` | no | **Omit it.** Media detection is automatic and right almost always. Set `false` only to stop a site yt-dlp recognises from being read as video when you want the article; set `true` only for a video site yt-dlp does *not* know. `true` is host-wide while yt-dlp's own check is path-aware, so it is treated as a hint and consulted only when yt-dlp has no opinion |
| `reads.langs` | no | Preferred subtitle languages, most wanted first |
| `transform.contentSelector` | no | **Preferred, not mandatory**: if it selects nothing, `af` falls back to automatic extraction and records the fallback. A stale selector degrades rather than breaks |
| `transform.remove[]` | no | Applied after `contentSelector` |
| `acquire.rps` / `maxConcurrency` | no | **Accepted but not yet enforced** — recorded in the adaptor and read by nothing today. The limiter is wired into `af get` only. Set them to document intent; they do not currently change behaviour |
| `acquire.searchRps` | no | Same: **not yet enforced**. It exists separately because search endpoints are throttled far harder than article pages, which is the shape the setting will need when the search path is paced |

### Channel kind: `json_api`

```json
{
  "kind": "json_api",
  "name": "hn/algolia",
  "url": "https://hn.algolia.com/api/v1/search?query={query}&hitsPerPage={limit}",
  "itemsPath": "hits",
  "urlTemplate": "https://news.ycombinator.com/item?id={objectID}",
  "titleTemplate": "{title}",
  "snippetTemplate": "{points} points, {num_comments} comments, by {author}"
}
```

| Field | Required | Notes |
|---|---|---|
| `name` | no | Display name in test output and reports. Omitted ⇒ `{adaptorId}/{kind}#{index}`. Purely cosmetic; the convention `source/endpoint` just reads well |
| `url` | yes | Placeholders: `{query}` (percent-encoded), `{query_plus}` (spaces as `+`), `{query_raw}`, `{limit}` (defaults to **10**), `{page}` (defaults to **1**). All optional — including `{query}`, unlike `native`, because a fixed listing endpoint the caller then filters is a legitimate shape. Omitting `{limit}` simply means `af search --limit` cannot reach this channel |
| `itemsPath` | yes | Dotted path to the row array, e.g. `data.rows`. Numeric segments index arrays. **When the response IS the array** — a bare `[{...},{...}]`, which is what most REST list endpoints return — write **`"."`**. Resolving to a non-array is reported, not thrown |
| `urlTemplate` | yes | **Must contain at least one field**, or every row produces the same URL and dedups to one result. If the API already returns the canonical link, `"{link}"` is the whole template and the value passes through **untouched** — absolute `http(s)` values are never escaped. Anything else is treated as a fragment being placed inside a larger URL and its delimiters are escaped, except `/`, so `{repo}` = `owner/name` stays a path |
| `titleTemplate` | yes | `{field}` from each row. **Not** encoded — it is display text, and markup is stripped from it |
| `snippetTemplate` | no | Omitted ⇒ a compact `key=value` rendering of the row's other scalar fields |
| `requiresSession` | no | Refuses the channel when no session is stored for any of the adaptor's hosts. A stored session is **applied** whenever one exists, flag or not |

**What a `json_api` channel cannot do**, so you find out now rather than after writing one:
it issues a **GET** with no custom headers. A POST-only search endpoint, or one that needs
an `Authorization` header, is out of reach — use `site_fallback` instead. An API key that
goes in the **query string** is fine: put it in `url` literally. A stored session's cookies
*are* sent, which is often enough for an endpoint that would otherwise want a header.

**Placeholders take dotted paths**, exactly like `itemsPath`: `{owner.display_name}`
reaches into a nested object. Pointing at a branch rather than a leaf (`{owner}`) leaves the
placeholder visible rather than rendering `[object Object]`.

Two behaviours worth knowing before you debug something else:

- An unknown field stays **visible** in the output as `{name}` rather than being blanked.
  A blank segment yields a URL that looks valid and 404s; a visible placeholder is
  unmistakably a broken template.
- A row whose `urlTemplate` still contains a placeholder is **skipped**, not emitted with
  a broken URL, since every consumer treats `url` as fetchable.

### Channel kind: `native`

```json
{
  "kind": "native",
  "name": "mysite/search",
  "url": "https://mysite.test/search?q={query}&n={limit}",
  "itemSelector": "li.result",
  "urlSelector": "a.title@href",
  "titleSelector": "a.title",
  "snippetSelector": "p.summary",
  "baseUrlForRelative": "https://mysite.test"
}
```

Selectors are attribute-aware: `a@href` reads the attribute, `a` reads the text. Every
selector except `itemSelector` is **relative to the row**. `baseUrlForRelative` is only
needed when relative hrefs must resolve against something other than the search page's own
URL.

`url` **must** contain `{query}` here, unlike `json_api`.

Zero `itemSelector` matches is the failure `af adaptor test` exists to catch, because the
schema is still perfectly valid.

**Where selectors come from — the `native` equivalent of step 2b.** Use **`--raw`**, which
prints the served body verbatim instead of extracted prose:

```bash
af get "https://mysite.test/search?q=rust" --raw --max-chars 40000
```

Read the markup and write the selectors against what you see. This is the whole reason the
flag exists — every other af output is extracted text, and a selector cannot be written
against extracted text.

Two things to know: robots still applies (`--raw` changes what is printed, never what is
fetched, so a disallowed path still exits 16), and the body can be large — `--max-chars`
keeps it manageable while you look for the row container.

If the markup is unreadable or the page turns out to be client-rendered, fall back to
making the guess cheap: **declare two or three candidate selector sets as parallel channels
in one adaptor.** `af adaptor test` exercises every channel and reports each separately, so
one command adjudicates all of your guesses. Keep the winner, delete the rest.

```json
"search": [
  { "kind": "native", "name": "try/a", "url": "...", "itemSelector": "li.result", "urlSelector": "a.u-url@href", "titleSelector": "a.u-url" },
  { "kind": "native", "name": "try/b", "url": "...", "itemSelector": "li.result", "urlSelector": ".comments_label a@href", "titleSelector": "a.u-url" },
  { "kind": "site_fallback" }
]
```

**A passing selector set can still be the wrong one.** `item_selector_no_match` catches a
selector that matches nothing; nothing catches a selector that matches the wrong element.
Measured on lobste.rs: `a.u-url@href` and `.comments_label a@href` both reported
`[ok  ] 5 usable row(s)` — but the first returns the *external article being linked to* and
the second returns the *discussion thread*, which is what the user asked for. This is why
step 6 says to read the sample row: the counts were identical and only the URLs differed.

### Channel kind: `site_fallback`

```json
{ "kind": "site_fallback" }
```

Optionally `{"kind": "site_fallback", "operator": "site:docs.mysite.test inurl:guide"}`.
Omitting `operator` uses `site:<first host>`. Needs no external service — a keyless engine
answers it.

### Channel kind: `searxng`

```json
{ "kind": "searxng", "engine": "my-custom-engine" }
```

Only useful when the operator runs a SearXNG instance with that engine configured
(`AF_SEARXNG_URL`). It reports `searxng_not_configured` otherwise, so **do not add one**
unless the user has said they run an instance.

---

## 4-5. Store and test

> **On PowerShell, quote the label.** `@name` is splatting syntax, so `af adaptor test
> @hn "q"` reaches af as `['adaptor','test','q']` — the shell eats the label and af answers
> `No adaptor registered for q`. Write `'@hn'`. bash and zsh need no quoting.

```bash
af adaptor add my.json          # a path
cat my.json | af adaptor add    # or stdin, with NO path argument
af adaptor test @label "<query>"
af adaptor ls --json            # full definitions of everything registered, as worked examples
af adaptor rm @label            # user adaptors only
```

`add` **copies** the definition into af's own store, so the file you passed is scratch —
deleting it afterwards changes nothing.

`add` **validates before writing** — nothing is stored on error, and every problem comes
back at once in `evidence.schema_errors`.

A **built-in** adaptor cannot be removed, only shadowed: add a user adaptor with the same
`id`. Deleting one would mean editing the installed package, which the next update undoes.

Adaptors are stored one file per adaptor under the **config** directory (`af adaptor ls
--json` reports `adaptor_dir`), never under the cache — so `af cache gc` and
`af cache set-path` cannot sweep or orphan them.

---

## Adding a description to a source you already registered

`add` overwrites by `id`, so re-adding with the extra field changes nothing else. Get the
current definition with **`af adaptor get`**, which emits the shape `add` accepts:

```bash
af adaptor get @hn > hn.json    # add "description" to hn.json, then:
af adaptor add hn.json
af adaptor ls --markdown        # one line per source, saying what each is for
```

**Not `af adaptor ls --json`.** That is a display view — it wraps channels as
`{name, kind, definition}` and has no `schemaVersion` — so `add` reads it as an adaptor with
no channels. It is refused rather than written, but the two failed commands are avoidable:
`get` is the one that round-trips.

`af adaptor ls --markdown` is the view worth keeping in front of an agent: it is how the
right source gets chosen without fetching anything.
