# Adaptor recipes

An adaptor tells `af` three things about a source: which **hosts** belong to it, how to
**search inside** it, and optionally how to **extract** from it. Everything but `hosts`,
`id` and `label` is optional — an adaptor with no `search` block still works, falling back
to a `site:`-scoped web search.

A host with no adaptor at all also still works. `af` generates an implicit one on demand
whose only channel is `site:`, which is what makes `--source` accept a bare hostname
without any registration. Register an adaptor when you want something *better* than that.

## Decide the channel kind by probing

```
af get "https://<host>/search?q=test" --json
```

| What you see | Use |
|---|---|
| A JSON body (`provenance.extractor` is `json_passthrough`) | `json_api` |
| HTML containing the result rows | `native` |
| Exit 14 with `evidence.detectors` (client-rendered shell) | `json_api` — find the API the page calls; the HTML will never contain results |
| Exit 11 / 12 | `site_fallback` only; the site's own search is not reachable |

For a client-rendered site, look for the API in this order: an obvious `api.<host>`, a
`/api/` path on the same host, or the endpoints named in the page's own scripts. It is
worth the search — a Docusaurus-style site's HTML can hold no data at all while its API
returns exactly the ranked rows you want.

## `json_api`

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
| `url` | yes | `{query}` percent-encoded, `{limit}`, `{page}`. **No `{query}` is allowed** — a fixed listing endpoint the caller then filters is a legitimate shape. |
| `itemsPath` | yes | Dotted path to the row array, e.g. `data.rows`. Numeric segments index arrays. Resolving to a non-array is reported, not thrown. |
| `urlTemplate` | yes | `{field}` from each row. Must contain at least one field, or every row would produce the same URL and dedup to one result. Substituted values are percent-encoded, but `/` is preserved so `{repo}` = `owner/name` stays a path. |
| `titleTemplate` | yes | `{field}` from each row. **Not** encoded — it is display text. |
| `snippetTemplate` | no | Omitted ⇒ a compact `key=value` rendering of the row's other scalar fields. |
| `requiresSession` | no | Marks the channel degraded rather than failed when no session is attached. |

An unknown field is left in the output as a literal `{name}` rather than blanked. A blank
segment would yield a URL that looks valid and 404s; a visible placeholder is unmistakably
a broken template. A row whose `urlTemplate` still contains a placeholder is skipped
rather than emitted with a broken URL.

An error payload can arrive with a 2xx, and some APIs answer `500` carrying a 404 message.
Both are reported as channel failures, never as "no results" — because telling a caller
that nothing matched when the endpoint does not exist sends them to the wrong fix.

## `native`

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

Selectors are attribute-aware: `a@href` reads the attribute, `a` reads the text. All
selectors except `itemSelector` are **relative to the row**. `baseUrlForRelative` is only
needed when relative hrefs must resolve against something other than the search page's own
URL. Zero `itemSelector` matches means the channel yielded nothing — which is the failure
`af adaptor test` exists to catch, since the schema is still valid.

## `site_fallback`

```json
{ "kind": "site_fallback" }
```

Optionally `{"kind": "site_fallback", "operator": "site:docs.mysite.test inurl:guide"}`.
Omitting `operator` uses `site:<first host>`. This needs no external service — a keyless
engine answers it. **Include it as a trailing channel in almost every adaptor**, so the
source keeps working when the site's API or markup changes underneath you.

## `searxng`

```json
{ "kind": "searxng", "engine": "my-custom-engine" }
```

Only useful when the operator runs a SearXNG instance with a custom engine configured
(`AF_SEARXNG_URL`). It reports `searxng not configured` otherwise. Do not reach for this
unless the user has said they run one.

## Optional blocks

```json
{
  "transform": { "contentSelector": "article.post", "remove": [".ad", ".related"] },
  "acquire":   { "rps": 0.5, "maxConcurrency": 1, "searchRps": 0.2 }
}
```

`transform.contentSelector` is **preferred, not mandatory**: if it selects nothing, `af`
falls back to automatic extraction and records the fallback in provenance. So a selector
that goes stale degrades rather than breaks.

`acquire` is politeness. Set `rps` low (0.5 or less) for a small site or a free community
API. `searchRps` exists separately because search endpoints are usually throttled far
harder than article pages.

## The loop

```
af adaptor add <file.json> --json      # validates BEFORE writing; nothing is stored on error
af adaptor test @label "<query>"       # actually runs every channel; exits non-zero on failure
af adaptor ls --json                   # full definitions of everything registered, plus problems[]
af adaptor rm @label                   # user adaptors only
```

`add` rejects rather than repairs: an `id` that is not `^[a-z0-9][a-z0-9_-]{0,63}$` is
refused because the id becomes a filename, and a sanitised id would no longer be the one
`rm` looks for. Validation errors come back in `evidence.schema_errors` — fix them all and
resubmit.

A **built-in** adaptor cannot be removed, only shadowed: add a user adaptor with the same
`id` and it takes precedence. Deleting one would mean editing the installed package, which
the next update would silently undo.

Adaptors are stored one file per adaptor under the config directory (`af adaptor ls --json`
reports `adaptor_dir`), not under the cache — so `af cache gc` and `af cache set-path` can
never sweep or orphan them.
