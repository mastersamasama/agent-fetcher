# af — AI-first data acquisition

Getting web data into a form an agent can actually use: an article with its figures intact,
a PDF's diagrams next to their captions, a spreadsheet as a table, a video's transcript, or
an answer to "which pages exist for this question".

**Most people should install the skill and never type a command.** The CLI underneath is
what the agent drives, and it is documented in full for when you want to drive it yourself.

## Install the skill (the usual way)

Build the CLI once, then point your agent's skills directory at the bundled skill:

```bash
git clone https://github.com/mastersamasama/agent-fetcher && cd agent-fetcher
npm install && npm run build && npm link      # `af` on PATH
```

```bash
# macOS / Linux
ln -s "$PWD/skill-acquire" ~/.claude/skills/acquire
```

```powershell
# Windows (junction — no admin rights needed, unlike a symlink)
New-Item -ItemType Junction -Path "$env:USERPROFILE\.claude\skills\acquire" `
         -Target "$PWD\skill-acquire"
```

A link rather than a copy, so `git pull` updates the skill too. If you would rather not
link, copy `skill-acquire/` to that path instead and re-copy when you update.

### Then just ask

The skill triggers on the intent, not on a command name. You never choose a subcommand and
never name the tool:

> *"What does this paper actually say — and what do the figures show?"*
> *"Find me what practitioners think about X, not the vendor pages."*
> *"Why can't you read that page?"*
> *"Make dev.to searchable so you can look things up there directly."*
> *"Summarise this video for me."*

The agent picks the route, reads the exit code when something fails, and tells you what
needs a human — a login, a robots decision, a rate limit that will pass.

## Or drive it yourself

```bash
af get https://example.com/article          # article as markdown, figures kept
af get https://arxiv.org/pdf/1706.03762     # PDF: text + figures rendered at their place
af get https://www.youtube.com/watch?v=...  # transcript with timestamps + threaded comments
af search "kdd cup 2020 debiasing"          # find pages; no API key, no external service
af doctor                                   # what is installed, what is missing, how to fix
```

Every command writes one payload to **stdout**, diagnostics to **stderr**, and returns an
exit code you can branch on. [docs/USER-GUIDE.md](docs/USER-GUIDE.md) is task-oriented;
[docs/COMMANDS.md](docs/COMMANDS.md) is the full reference.

## Why it exists

Plain extraction throws away things you need and does not tell you it did.

- **Figures vanish.** Multi-strategy extractors pick the candidate with the most *text*. On
  a Meituan engineering post, that strategy kept **0 of 17** article figures while a
  different one kept all 17 at byte-identical text length. af scores figure survival, not
  just character count.
- **Failures are ambiguous.** "It didn't work" could be a challenge page, a login wall, a
  client-rendered shell, a robots policy or a rate limit — and each needs a different next
  step. af returns a distinct exit code and a `next_action` for each.
- **Documents are not web pages.** A PDF put through an HTML pipeline yields nothing, and
  escalating to a browser to try again spends 40+ seconds to obtain the same nothing.

## Dependencies

Run `af doctor` after installing; it reports what is present and what each missing piece
would unlock.

**Required:** Node 20+. Nothing else.

> **Platform support, stated honestly.** The code branches for Windows, macOS and Linux
> throughout — config locations, Chrome discovery, process termination, binary names — and
> the tools af downloads for itself resolve to a published build on all six
> platform/architecture combinations. **But every test run behind this project so far has
> been on Windows.** The macOS and Linux paths are written and typechecked, not exercised.
> If you run it on either, `af doctor` is the fastest way to find out what this sentence is
> hiding, and a bug report is welcome.
>
> One known difference rather than an unknown: stored logins are encrypted with DPAPI on
> Windows and protected by file permissions alone elsewhere. `af sessions ls` reports which,
> so it is never implied.

**Optional, each unlocking one capability.** `af doctor` reports which are present.

Two of them af downloads for itself, once, the first time you use the feature that needs
them — pinned to a known version, never during `npm install`, and never if you already have
your own. Nothing below is a prerequisite for cloning and running.

| Dependency | Unlocks | Install |
|---|---|---|
| Google Chrome | The browser stage, for client-rendered pages and `af login` | Usually already present |
| `yt-dlp` | Video transcripts and comments (~1750 sites) | **af fetches it on first video read.** `pip install yt-dlp` if you prefer your own — an importable module always wins |
| `curl_cffi` | Browser TLS impersonation for yt-dlp | `pip install curl_cffi` |
| `camoufox` | The stealth stage, a different browser engine | `npx camoufox-js fetch` |
| `mihomo` | Proxy subscriptions and per-site node testing | **af fetches it on first `af proxy use`.** Set `AF_MIHOMO_PATH` to point at your own |

Nothing here needs an API key or a paid service. That is a constraint of the project, not
an accident.

## Documentation

| | |
|---|---|
| **[User guide](docs/USER-GUIDE.md)** | Task-oriented: how to do the thing you came here to do |
| **[Command reference](docs/COMMANDS.md)** | Every command, flag, exit code and output field |
| **[Agent skill](skill-acquire/SKILL.md)** | What an AI agent reads; routing rules and the untrusted-content contract |
| **[Adaptor authoring](skill-acquire/reference/adaptor-authoring.md)** | Registering a site as a named, searchable source |
| **[Adaptor troubleshooting](skill-acquire/reference/adaptor-troubleshooting.md)** | Every measured failure, indexed on the exact error string |
| **[Design](docs/DESIGN.md)** | Why it is built this way, with the measurements behind each decision |

## What it does

**Reads** — web pages, JSON APIs, PDF, docx, xlsx, pptx, csv, xml, epub, and video
(transcripts, comments).
Format is decided from the *bytes*, not the extension, so `arxiv.org/pdf/1706.03762` is
recognised as a PDF despite having no extension.

**Searches** — a keyless engine by default, with no external service; optionally SearXNG,
or a named source you register.

**Gets past things** — a cheap HTTP stage with a real TLS fingerprint, escalating to real
Chrome, then to a different browser engine, rotating exits along the way. It tells you which
stage answered and why it escalated.

**Remembers a login** — one human sign-in, stored encrypted (DPAPI on Windows), reused
afterwards. Cookies *and* localStorage, because token-based sites keep the session in the
latter.

**Routes traffic** — through a local proxy kernel, or through a pool built from your own
subscription, with per-target reachability testing.

## Honest limitations

- **No OCR.** A scanned PDF returns exit 23 and says so. It does not guess.
- **No legacy `.doc`/`.xls`/`.ppt`.** Those are OLE2 binaries, not zips, and the npm
  options are unmaintained. af refuses them by name and tells you to save as `.docx`/`.xlsx`
  — one action for you, against a parser this project could not validate.
- **YouTube needs a session in practice.** A clean exit works for about ten requests before
  YouTube demands a signed-in account. `af login` is the fix; a proxy alone is not.
- **No linter configured.** TypeScript strict mode carries the load. `npm test` and
  `npm run typecheck` are the gates.
- **`af login` is human-only, by design.** It opens a visible browser window and refuses
  without an explicit confirmation flag. An agent must not be able to trigger it.

## Development

```bash
npm run typecheck
npm test              # 300+ tests
node spike/verify-skill-claims.mjs   # runs every command the skill documents and checks it
```

The `spike/` directory holds the measurement scripts behind the design decisions. They are
reproducible: each one probes a real site and prints what it found.
