# Design: source routing, unified aggregation, deep trace

Status: draft, revision 2. Nothing here is implemented.

Revision 2 exists because revision 1 proposed a deterministic source selector, and building
a prototype of it disproved it. The measurements are kept below, because the negative
result is the most useful thing in this document.

## The problem, measured

Every registered source carries a `description` written to say when to prefer it. Measured:

```
af search "temporal workflow durable execution"
  channels: ['general/web[ddg]']
```

No registered source is consulted. The descriptions are only reachable by a caller who
already knows which label to name — which is the knowledge the description was meant to
supply.

Two further measurements bound the work:

```
af search "recommendation system" --source @meituan --source @bilibili
  channels: ['meituan/site_fallback#0', 'bilibili/search']   merged: 6
```
Cross-source aggregation **already works**. It does not need designing.

```
af search "rust async" --source @hn
  general web present? False
```
Naming any source **removes** the general web channel, so "my sources plus a general
search, merged" is currently not expressible.

---

## 1. Selection — REJECTED, with evidence

Revision 1 proposed scoring each adaptor by term overlap against `description`, `label` and
`hosts`, with the reasoning that this is deterministic and needs no model. A prototype of
exactly that rule, run against the four real registered descriptions:

| query | selected | verdict |
|---|---|---|
| `temporal vs airflow durable execution` | nothing | **this document's own opening example** |
| `meituan recommendation system architecture` | `@meituan` (host, label, "recommendation") | correct, for the right reason |
| `推薦系統 架構` | nothing | `@meituan` was the right answer |
| `what do practitioners think about rust async` | `@hn`, matched `["about"]` | right answer, **stopword reason** |
| `most starred workflow engine on github` | `@ossinsight` ("github") | correct |
| `how to make sourdough bread` | nothing | correct rejection |

Three reasons this is not shippable:

1. **It fails the motivating case.** No description contains "temporal" or "airflow"; the
   query this feature exists to serve selects nothing.
2. **It is monolingual.** Descriptions are English, `@meituan`'s content is Chinese, and a
   Chinese query reaches nothing. This is not an edge case for this project.
3. **`["about"]` is the real damage.** An auditable reason that is a stopword is worse than
   no reason: it manufactures confidence in a coin flip. Revision 1 argued selection must be
   auditable; it did not notice that auditable and meaningful are different properties.

Descriptions are **125–210 characters**. That is enough for a reader to choose with, and
not enough for term overlap to choose with.

**The router already exists and is better.** The calling agent reads
`af adaptor ls --markdown`, understands "practitioner discussion threads, candid opinion,
failure reports" semantically, and picks `@hn` for a question about what practitioners
think — for the actual reason, not because both strings contain "about". It costs nothing
and needs no new code.

**What was actually missing was the pointer**, and it has been added: SKILL.md's route table
now sends a caller who is unsure which source to use to `af adaptor ls --markdown`, and that
listing now also names what it does not list (any host works unregistered; ~1750 media sites
are readable with no adaptor at all).

### The one deterministic hint worth adding

An optional `keywords: []` on the adaptor schema, for the cases an author knows their
description will not carry: other languages, product names, spellings. Terms an author
lists are matched exactly and reported as the reason. This is a **hint for the agent's
listing**, not an automatic selector — it makes `af adaptor ls` more useful to the reader
rather than putting a weak heuristic in the request path.

---

## 2. Union: sources AND general, merged

Today the general channel is planned **only when no source is named**. Proposed:

- `af search "q"` — general only. Unchanged.
- `af search "q" --source @hn` — @hn **and** general, merged. **Behaviour change.**
- `af search "q" --source @hn --only-sources` — @hn alone. Today's behaviour, opt-in.

**Why change the default:** a caller naming a source is saying "look here especially", not
"look here exclusively". Narrowing silently means an empty result from one source reads as
"nothing exists" — the same class of mistake as a throttled search exiting 0.

### Correction to revision 1: the ranking payoff does not exist yet

Revision 1 claimed a result found by both `@hn` and the general web would rank above one
found by either alone, and that this needed no new code. Measured, that is false:

```
index_families: ['unknown:hn/algolia']    corroboration: 1
```

`merge.ts` assigns `unknown:` to any channel outside its table of known web indexes, and
unknown families deliberately contribute at most 1 — "cannot be shown to be independent".
That conservatism is correct: without knowing what index a channel queries, claiming
corroboration would be inventing evidence.

So the union as designed merges and de-duplicates but **cannot rank by agreement**, which
was its stated payoff. Making it real needs one small schema addition:

**`indexFamily` on a search channel.** An author declares what index the channel actually
queries — `"algolia"`, `"elasticsearch"`, the site's own name. Then Algolia and Bing
corroborate each other, while two adaptors that both sit on Algolia do not double-count.
Undeclared stays `unknown:` and behaves exactly as today, so nothing existing changes.

Without this, ship the union for coverage and **say plainly that it does not improve
ranking** — do not repeat revision 1's claim.

---

## 3. Trace: one hop, on cross-domain agreement

`af search "q" --trace <n>`: fetch the top `n` merged results, collect `links.items`
(already ranked by `rankForCrawl`), and report links that **two or more results cite**.

### Correction to revision 1: agreement must be cross-domain

Revision 1 said "a link two independent results both cite is the citation graph telling you
what matters". Measured on two real pages:

- A Hacker News thread yields substantive outbound links — rust-lang issues, a design blog,
  the std docs. `rankForCrawl` already drops navigation.
- A Wikipedia article yields **twelve `doc` links, all internal Wikipedia cross-references**
  — `Software_application`, `Business_process`, `Database_server`.

Two Wikipedia results will "agree" on Wikipedia's own cross-references trivially, and
`Database_server` is not related to a workflow-scheduler question in any useful sense. The
agreement signal is confounded by same-site linking.

**Require the agreeing citations to come from different registrable domains**, and drop
links whose host matches the citing page's host. Same-site links are navigation and
cross-reference, not corroboration.

### Link identity, before counting agreement

Two citations are the same link only after normalisation, or agreement is never detected.
Reuse `dedupUrl` — the function the result merge already uses — so a link and a result URL
compare identically. It folds scheme, strips `www.`, drops the fragment and the known
tracking parameters, and normalises the trailing slash.

### Argument and failure semantics

`--trace <n>`: integer `1..10`. `0`, a negative, a non-integer or `>10` is a usage error
(exit 2) rather than a clamp — a silently clamped number makes the output disagree with the
command that produced it. `n` larger than the merged result count traces what exists and
says so.

**A failed trace fetch never changes the search's exit code.** The search succeeded; a page
it tried to follow did not. Each trace target reports its own status and exit code in the
output, and the search still exits on its own merits. Making one robots-denied link turn a
good search into a failure would punish the caller for asking a second question.

**Cost is visible:** `--trace 5` is five extra fetches, so the flag names the number and has
no default. Robots, rate limiting and the exit-code contract apply to each.

---

## 4. Flags, streams and output — one table each

Every channel plan, so no combination has to be inferred:

| Command | Channels planned |
|---|---|
| `af search "q"` | general only |
| `af search "q" --source @a` | @a's channels **+ general** |
| `af search "q" --source @a --source @b` | both sources' channels **+ general** |
| `af search "q" --source @a --only-sources` | @a's channels only (today's behaviour) |
| `af search "q" --only-sources` | **usage error, exit 2** — nothing to restrict to |
| `--trace <n>` | orthogonal; legal with any of the above, applied after the merge |

**Streams.** The tool's discipline is absolute: stdout carries only the payload. So the
human-readable routing report goes to **stderr**, always, and the machine-readable form
goes in the **JSON body** — never printed into stdout's text form, where it would corrupt
the payload for every caller that parses it.

```jsonc
{
  "sources": [ { "label": "@hn", "channels": ["hn/algolia"], "status": "ok" } ],
  "trace": [ { "url": "...", "cited_by": ["<result url>", "<result url>"], "domains": 2 } ]
}
```

**`--trace` emits the agreed link list only, never the traced pages' content.** Content
belongs to `af get`, which the caller can then run on exactly the links that earned it. A
search command that can return five full documents has no bounded output size, and the
caller cannot ask for the links without also paying for the bodies.

---

## What this exercise also found

Prototyping against real data surfaced a live defect in a shipped adaptor, unrelated to the
design: `@hn`'s channel returned rows whose title rendered as the literal `{title}`. The
Algolia HN index returns **comments** by default, and a comment has `title: null` with the
story's title under `story_title`. Adding `&tags=story` fixes it.

It had survived testing because `af adaptor test @hn "rust"` happens to match stories. The
same channel was correct for one query and emitted placeholders for another — which is the
argument for verifying a channel with **more than one** query shape, and it is now recorded
in the authoring guide alongside the example that carried the bug.

---

## Open questions for review

1. Is §1's rejection right, or is there a selection signal stronger than descriptions and
   cheaper than probing each source?
2. Does the union (§2) need a deprecation period, or is a changelog note enough?
3. Is `indexFamily` worth a schema change, or should the union ship without a ranking claim?
4. ~~Should `--trace` emit content or the link list?~~ **Closed: link list only** (§4).
