# Wiki 索引（scope 視圖）

_由 kb_reindex.py 自動生成 — 請勿手改。按 scope 分節，檢索時可整節跳過不相關 scope。_
_generated_at: 2026-07-30T08:55:30Z_

## scope: browser-automation (3)

- `conv-2026-07-patchright-real-chrome` [conventions] 瀏覽器階段 MUST 用 real Chrome + persistent context + headed — Patchright 反偵測要求 real Chrome + persistent context + headed + viewport:null
- `pit-2026-07-chrome-cdp-cookie-lockout` [pitfalls] Windows 上 Chrome 已同時堵死附掛既有 profile 與離線讀 cookie 兩條路 — Chrome 127+/136+ 同時擋掉附掛 profile 與離線讀 cookie；改用 af 自建 profile
- `pit-2026-07-turnstile-ip-reputation` [pitfalls] Turnstile 通過率主要由出口 IP 信譽決定，不是瀏覽器指紋 — Turnstile 通過率取決於出口 IP 信譽而非指紋；spike 須跨 ≥2 ASN 比較

## scope: extraction (3)

- `pit-2026-07-agent-fetch-media-export` [pitfalls] agent-fetch 的 extractMedia 只能從 dist/extract 匯入，套件根不 re-export — extractMedia 只能從 dist/extract 匯入，套件根不 re-export；改讀 FetchResult.media
- `pit-2026-07-agent-fetch-target-select` [pitfalls] agent-fetch 的 targetSelector 不會強制走選擇器策略 — targetSelector 不強制選擇器策略，仍與其他策略比字數；需檢查回傳 method
- `pit-2026-07-extractor-figure-loss` [pitfalls] 多策略抽取器按文字量選贏家，圖片零成本被靜默丟棄 — text-density 選 winner 只比字數，圖片零成本被丟棄；需同時評 figure 存活

## scope: infra (1)

- `pit-2026-07-httpcloak-teardown-exit-code` [pitfalls] Import httpcloak 讓 Windows 上的 Node process 在 teardown 中止，吃光所有退出碼 — Windows 上 import httpcloak 會在 teardown 中止 process(0xC0000409)；隔離到 child process 讀 stdout

## scope: robots-compliance (1)

- `conv-2026-07-robots-unreachable-disallow` [conventions] RFC 9309：robots.txt 5xx/逾時視為完全禁止 — RFC 9309：robots.txt 5xx/逾時視為完全禁止，4xx 才是無限制

## scope: search-channel (1)

- `pit-2026-07-searxng-dual-403` [pitfalls] 自架 SearXNG 的 403 有兩種互不相關的成因 — SearXNG 403 有兩種成因（formats 未開/UA 被擋）；空結果需看 unresponsive_engines

