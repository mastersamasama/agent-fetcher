# Adaptor troubleshooting

**Read this only when something failed.** It is indexed on the exact string `af` printed —
find your row, read that row, stop. Field definitions are in
[adaptor-authoring.md](adaptor-authoring.md).

> **`af login` is human-only.** Several rows below say a session is needed. You must
> **never run `af login` yourself** — it opens a visible browser window on someone's
> desktop. Tell the user to run it and stop; the command refuses without an explicit
> human-confirmation flag for exactly this reason.

---

## The one move that resolves most of these

Before theorising about the adaptor, **look at what the endpoint actually returned**:

```bash
af get "<the exact url your channel builds>" --json --full
```

`af adaptor test` tells you a channel failed. This tells you *what came back*. Every
diagnosis below was reached this way, and guessing at the shape instead is what makes
adaptor authoring feel like trial and error.

The URL the channel built is printed in the failure detail, so copy it from there rather
than reconstructing it by hand — an encoding difference would send you after the wrong bug.

**When `af get` returns exit 16 on the whole host, this move is unavailable** — robots is
enforced on reads. Use the channels themselves as the probe instead: **register two or
three candidate channels at once**, since `af adaptor test` exercises every one and reports
them separately. A channel's own request is not robots-gated, so this works on a host you
cannot `af get` at all. Read the per-channel error strings and sample rows the same way you
would have read the dump.

---

## Symptom index

| What you saw | What it means | What to do |
|---|---|---|
| `itemsPath_missing:<path>` | The rows are not where you said. Either the path is wrong, **or the response is not a result set at all** — an error envelope, a risk-control voucher, an empty-state payload. The URL that was requested is printed after the ` — requested ` marker in the same line. | Dump that URL (above) and read the real shape. Do **not** just try other paths. If the response IS the row array, `itemsPath` is `"."`. |
| `http_<n>: <the site's own words>` | The endpoint answered with a non-2xx and **said why**. A 400 usually means your `url` carries a parameter the API rejects. | Read the site's sentence; it names the fix. Strip the query string back to the minimum and add parameters one at a time. **If nothing works, the endpoint may not exist as a search API at all** — measured on lobste.rs, whose `search.json` answers `400 Unpermitted query or form parameter` to *every* form including a bare `?q=`, while `hottest.json` and `t/<tag>.json` return rows normally. Then stop tuning the URL and change channel kind: its HTML `/search?q=` page works as a `native` channel. |
| `af get` on the site returns exit 16 | robots.txt disallows it. **This does not block a search channel** — robots is enforced on reads, not on a channel's own request — so a `json_api` channel may still work. | Probe the API anyway. If the host is fully disallowed and has no API, ship `site_fallback` + `description` and tell the user its results will not be readable without their say-so. |
| `risk_control_voucher: …` | The site decided this client must prove itself. It answers `code: 0` and a `v_voucher` **instead of** results — a success status carrying a refusal. | `af login <site> --i-am-a-human` once, then retry. The channel is fine. |
| `risk_control_voucher_despite_session` | Same, with a session already attached. | The stored session is stale or was captured anonymously. Check with the site's own "am I logged in" endpoint, then log in again. |
| `not_json` | The endpoint returned HTML. Almost always a login redirect or an error page. | Dump it. If it is a login page, the channel needs a session. |
| `api_message:<text>` | The envelope reported a failure in words, with a 2xx status. Read under `error`, `message`, `error_message` or `detail`, whichever the site used. | Read the text — it is the site's own explanation. |
| `http_<n>_no_body` | Nothing came back at all. | A transport problem, not an adaptor one. Try the URL in a browser. |
| `requires_session: run af login for this host` | The channel declares `requiresSession` and no session is stored for any of the adaptor's hosts. | `af login <host> --i-am-a-human`. |
| `item_selector_no_match` | A `native` channel's `itemSelector` matched zero rows. | The page is very likely client-rendered — the results are not in the served HTML at all. Switch to `json_api`; see *Choosing a channel kind* in the authoring guide. |
| `throttled_or_empty` on a `site_fallback` | The keyless search engine rate-limited **you**, not the site. Also appears from `af search` as `status: degraded` with an empty `merged` — **an empty result set there does not mean nothing exists**. | Wait, or run `af search --hybrid` to put every channel out at once. This is not an adaptor bug and no edit will fix it. |
| `searxng_not_configured` | A `searxng` channel with no `AF_SEARXNG_URL`. | Remove the channel unless the operator actually runs an instance. |
| `no rows at itemsPath <path>` with a 200 | The endpoint answered but returned an empty list. | Genuinely no matches, **or** a silent refusal. Dump it and check for a voucher or an error field before concluding the query was wrong. |

---

## Validation errors — `af adaptor add` refused to store it

These come back in `evidence.schema_errors`. Nothing is written when any of them fire.

| Message | Why it exists |
|---|---|
| `id must be lowercase letters, digits, dash or underscore` | The id becomes a filename. It is rejected rather than sanitised, because a sanitised id is no longer the one `af adaptor rm` would look for. |
| `label must start with "@"` | `--source` accepts both `@label` and a bare hostname; the `@` is what tells them apart. |
| `description must be at least 20 characters, or omitted entirely` | A one-word description crowds out the honest "no description" signal while telling a reader nothing. Omitting it is allowed; faking it is not. |
| `search[n]: url must contain a {query} placeholder` | **`native` only.** A `json_api` channel may be a fixed listing endpoint the caller then filters, so it is not required there. |
| `search[n]: urlTemplate has no {field} placeholder, so every row would share one url` | Every row would produce the same URL and dedup down to a single result. The symptom — one result from a 138-row response — looks like an API problem, which is why this is caught at write time. |
| `search[n]: itemsPath is required` / `urlTemplate is required` / `titleTemplate is required` | A `json_api` channel cannot address rows without them. |

---

## Failures that look like the adaptor and are not

| Symptom | Actual cause |
|---|---|
| An API endpoint on your adaptor's host is read as a **video** and returns "no text layer" | The adaptor lists an API host (`api.example.com`) and declares `reads.media: true`. That declaration is host-wide; yt-dlp's own check is path-aware and would never have matched. `true` is now only consulted when yt-dlp has no opinion, but **prefer not to list API hosts in an adaptor that declares media at all.** |
| Titles contain `<em class="keyword">…</em>` | The site returns the query highlighted. `af` strips markup from display values, so seeing this means an old build. |
| A URL in the results contains raw spaces | `af` percent-encodes substituted values in `urlTemplate` (but not in `titleTemplate`, which is display text). Seeing this means an old build. |
| The channel worked once and then stopped returning results | Rate-limit or risk control, not a change in your adaptor. Check for a voucher. **`acquire.searchRps` will not help — see below.** |
| `af search --source @label` says the label is unknown | An unregistered **hostname** works without registration; an unregistered **@label** is treated as a typo and rejected on purpose, because silently turning `@meitaun` into a `site:` search for a nonexistent host returns zero results and reads as "this source has nothing". |
| `af adaptor add` said `ok: true` but `channels: 0` and my channel is gone | You fed back `af adaptor ls --json`, which is a display view: it wraps channels as `{name, kind, definition}` and omits `schemaVersion`, so `add` read an adaptor with no `search` array. | This is now refused rather than written. Use **`af adaptor get @label`**, which emits the re-addable shape. |
| `UNVERIFIED (exit 19)` | Nothing is wrong with the adaptor and nothing was proven either — every channel was blocked by the environment. Most often a `site_fallback`-only adaptor while the keyless engine is throttling. | Do not edit anything. Retry later, or confirm with `af search "<query>" --source <host>`, which does not burn a test run. |
| `af adaptor ls` shows `PROBLEM <file>: …` | A stored adaptor failed to load. It is reported rather than skipped, because a silently absent adaptor presents as "this site has no adaptor" — which the implicit `site:` fallback then makes look normal. |

---

## When a site fights back

Three defences, in the order you will meet them:

1. **Rate limiting** — the endpoint slows or empties out. **There is nothing you can set in
   the adaptor to fix this today.** `acquire.rps` / `maxConcurrency` / `searchRps` are
   accepted by the schema and are currently **read by nothing**: the rate limiter is wired
   into `af get` only, and the search path applies no pacing at all. Write the values if you
   want them recorded for when that is connected, but do not expect them to change
   behaviour, and do not report a throttled channel as fixed because you lowered a number.
   Wait it out, or fall back to `site_fallback` on a different engine.
2. **Risk control** — a success status carrying a refusal (`v_voucher`, `challenge`, an
   empty list with a `code` that is not an error). A session usually clears it.
3. **Request signing** — the endpoint demands a computed parameter (bilibili's `wbi`
   signature, an HMAC, a timestamped nonce). `af` does not sign requests. Either use a
   session, which often bypasses the requirement, or fall back to `site_fallback`.

All three defences take out a `json_api` or `native` channel and none of them touch a
`site:` web search — which is why *Always end with `site_fallback`* in
[adaptor-authoring.md](adaptor-authoring.md) is the rule it is.

---

## Reporting a broken adaptor

Include: the `af adaptor test` output verbatim, the URL from the failure detail, and the
first 500 characters of `af get "<that url>" --json --full`. Those three make almost every
diagnosis above immediate. Never paste a subscription or session token — `af` redacts them
in its own output and there is no export command precisely so they do not travel.
