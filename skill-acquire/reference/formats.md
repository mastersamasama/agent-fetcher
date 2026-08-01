# Formats: documents, spreadsheets, decks and video

**Read this when the thing you are fetching is not a web page.** For an ordinary article,
`af get <url>` is all of it and this file adds nothing.

Format is decided from the response **bytes**, not the extension — so `arxiv.org/pdf/<id>`
is recognised as a PDF despite having none.

Same command — `af get <url>` — dispatches on the bytes, not the extension:

| Format | What you get |
|---|---|
| PDF | Text with headings, and **figures rendered at their position in the prose**, so a diagram lands next to its caption. Vector figures included, which is most figures in papers. |
| docx | Markdown with the embedded images extracted and placed inline. |
| xlsx | One GFM table per sheet, with formula **results** rather than formulas. Wide or long sheets are capped and the cap is reported. |
| pptx | One section per slide, in order, **including speaker notes** — which routinely carry the argument the slide only gestures at. |
| csv / tsv | A GFM table. Quoting is RFC 4180, so commas inside quoted fields survive. |
| xml | An indented outline. No record shape is invented — an arbitrary XML document has none. |
| epub | Chapters in **spine order**, with title, author and language. |
| yaml / toml / ini / .txt / .log | Emitted verbatim inside a fenced block. Not reflowed: YAML is whitespace-significant, so prose-ifying it would change what it means. An OpenAPI spec or a CI config reads exactly as written. |
| Video (~1750 sites) | Title, description, transcript with timestamps every ~30s, and threaded comments with like counts. |

**Nothing to install for video.** af fetches yt-dlp itself the first time a video is read
— pinned, once, and skipped entirely if an importable `yt_dlp` module is already there. A
plain page fetch never triggers it.

**Video is NOT YouTube-only.** af asks yt-dlp's own extractor table whether it knows the
URL, so bilibili, vimeo, niconico, TED and the rest work with no configuration. An adaptor
can override with `reads.media` when yt-dlp does not know a site, or when it does and you
want the article instead.

**Check which heading you got.** A site's track is not always a transcript: bilibili's
anonymous track is `danmaku` — audience bullet comments timed to the video — and it appears
under *"Audience comments over time"*, never under *"Transcript"*. "What does this video
say" and "what did people think of it" are different questions; report whichever you
actually received.

**Both YouTube and bilibili gate the real subtitles behind a login.** bilibili's player
shows 登入可享 and returns an empty subtitle list to anonymous callers; YouTube allows about
ten anonymous requests. Same fix for both, and the transcript section says so when it
happens: tell the user to run `af login <site> --i-am-a-human` once, then use
`--session <id>`.

`--images path` still applies: for a PDF the figures are already extracted to disk and the
manifest path is in `assets.manifest_path`.

**YouTube needs a session in practice.** Measured: a clean residential exit worked exactly
once, then every node was refused after about ten requests with "Sign in to confirm you're
not a bot". Tell the user to run `af login https://www.youtube.com --i-am-a-human` once,
then use `af get <video> --session <id>`. A proxy helps and is not sufficient alone.


