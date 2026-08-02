# Wiki 索引（scope 視圖）

_由 kb_reindex.py 自動生成 — 請勿手改。按 scope 分節，檢索時可整節跳過不相關 scope。_
_generated_at: 2026-08-02T09:48:57Z_

## scope: architecture (1)

- `pit-2026-08-declared-but-unwired` [pitfalls] schema 宣告了一個能力，卻沒有任何程式讀它 — 欄位通過驗證、文件照著寫、行為永遠不來——四次復發，每次都是獨立發現

## scope: browser-automation (3)

- `conv-2026-07-patchright-real-chrome` [conventions] 瀏覽器階段 MUST 用 real Chrome + persistent context + headed — Patchright 反偵測要求 real Chrome + persistent context + headed + viewport:null
- `pit-2026-07-chrome-cdp-cookie-lockout` [pitfalls] Windows 上 Chrome 已同時堵死附掛既有 profile 與離線讀 cookie 兩條路 — Chrome 127+/136+ 同時擋掉附掛 profile 與離線讀 cookie；改用 af 自建 profile
- `pit-2026-07-turnstile-ip-reputation` [pitfalls] Turnstile 通過率主要由出口 IP 信譽決定，不是瀏覽器指紋 — Turnstile 通過率取決於出口 IP 信譽而非指紋；spike 須跨 ≥2 ASN 比較

## scope: classification (1)

- `pit-2026-08-loose-matching` [pitfalls] 用字串寬鬆比對做分類，把不相干的東西歸成同一類 — 前綴/大小寫/子字串比對讓 x.test 變社群連結、匿名 sid 變憑證、OK 變錯誤

## scope: contract (1)

- `pit-2026-08-blocked-vs-empty` [pitfalls] 「查不到」與「查了沒有」被回報成同一件事 — 阻擋、失敗、空結果共用同一個成功回傳——呼叫端無法分辨，十一次復發

## scope: diagnosis (1)

- `pit-2026-08-one-impl-not-the-format` [pitfalls] 把一個實作的失敗當成整個格式或能力的失敗 — 換一個庫就從 0 字元變成 38958——失敗屬於實作，結論卻寫成格式不支援

## scope: extraction (3)

- `pit-2026-07-agent-fetch-media-export` [pitfalls] agent-fetch 的 extractMedia 只能從 dist/extract 匯入，套件根不 re-export — extractMedia 只能從 dist/extract 匯入，套件根不 re-export；改讀 FetchResult.media
- `pit-2026-07-agent-fetch-target-select` [pitfalls] agent-fetch 的 targetSelector 不會強制走選擇器策略 — targetSelector 不強制選擇器策略，仍與其他策略比字數；需檢查回傳 method
- `pit-2026-07-extractor-figure-loss` [pitfalls] 多策略抽取器按文字量選贏家，圖片零成本被靜默丟棄 — text-density 選 winner 只比字數，圖片零成本被丟棄；需同時評 figure 存活

## scope: infra (1)

- `pit-2026-07-httpcloak-teardown-exit-code` [pitfalls] Import httpcloak 讓 Windows 上的 Node process 在 teardown 中止，吃光所有退出碼 — Windows 上 import httpcloak 會在 teardown 中止 process(0xC0000409)；隔離到 child process 讀 stdout

## scope: product (1)

- `mind-2026-08-skill-is-the-product` [mindsets] skill 是產品，CLI 是 agent 驅動的工具 — 使用者裝的是 skill 然後直接開口；CLI 是底下被驅動的東西，不是要人學的介面

## scope: proxy (3)

- `dec-2026-08-own-proxy-kernel` [decisions] af 跑自己的 mihomo 實例，永遠不寫共用的 proxy controller — 節點切換必須只影響 af；共用 controller 上切換會改動使用者整台機器的流量
- `pit-2026-08-clash-provider-not-addressable` [pitfalls] mihomo 經 proxy-providers 載入的節點無法經 controller API 定址 — provider 消化 56 個節點都正常，但 /proxies 只回 group，每節點 delay 全部 404
- `pit-2026-08-system-proxy-hijacks-dns` [pitfalls] 系統級 clash 客戶端的 fake-ip / TUN 會挾持每個 process 的 DNS 與出口 — OS 回 198.18.0.206、af 自解得 155.254.102.213；兩國節點量到同一個出口位址

## scope: robots-compliance (1)

- `conv-2026-07-robots-unreachable-disallow` [conventions] RFC 9309：robots.txt 5xx/逾時視為完全禁止 — RFC 9309：robots.txt 5xx/逾時視為完全禁止，4xx 才是無限制

## scope: search-channel (1)

- `pit-2026-07-searxng-dual-403` [pitfalls] 自架 SearXNG 的 403 有兩種互不相關的成因 — SearXNG 403 有兩種成因（formats 未開/UA 被擋）；空結果需看 unresponsive_engines

