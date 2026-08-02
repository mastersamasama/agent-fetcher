---
schema_version: 1
id: pit-2026-08-loose-matching
title: "用字串寬鬆比對做分類，把不相干的東西歸成同一類"
page_type: pitfalls
domain: classification
tags: [regex, matching, classification, prefix, case-insensitive, false-positive]
summary: "前綴/大小寫/子字串比對讓 x.test 變社群連結、匿名 sid 變憑證、OK 變錯誤"
scope: classification
scope_secondary: contract
applies_to: "src/**/*.ts"
trigger_keywords: [regex, startsWith, includes, toLowerCase, 比對, 分類, 前綴, 誤判]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/transform/links.ts
  - type: implementation
    ref: src/acquire/handoff.ts
  - type: commit
    ref: 1b679bc fix(login) detect a real sign-in instead of guessing the mode
confidence: 0.95
review_status: confirmed
reality: implemented
evidence:
  - kind: grep
    target: "registrableDomain"
    path: "src/transform/links.ts"
  - kind: grep
    target: "httpOnly"
    path: "src/**/*.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 4
last_recurred: "2026-08-02"
severity: MAJOR
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_review_finds_issue]
  task_keywords: [regex, match, classify, detect, cookie, hostname, 判斷, 分類]
  domain_match: classification
  entity_match: [registrableDomain, httpOnly, isMediaUrl]
---

**坑**: 拿字串的**表面形狀**（前綴、子字串、大小寫無關的名字）當分類依據，於是結構上完全不同的東西被歸成一類。誤判靜默發生，而且發生在正確路徑上。

**症狀**: 分類函式對明顯不該命中的輸入回 true，或對明顯該命中的回 false。錯誤不會拋出——只是後續走了另一條分支。

**四次復發**

| # | 比對的是 | 誤判成什麼 | 該比對什麼 |
|---|---|---|---|
| 1 | 社群網域正則含 `x`（為了 x.com） | `x.test` 與**每一個** `x.` 開頭的 host 都被判為社群連結，在 crawl 排序裡沉底 | **registrable domain**，不是前綴 |
| 2 | cookie 名稱大小寫無關比對 `SID` | bilibili 的匿名 `sid` 被當成身分憑證 | **`httpOnly` 旗標**——追蹤 cookie 必須 JS 可讀，session 憑證不是 |
| 3 | 「`message` 非空 = 錯誤」 | bilibili 回 `{"code":0,"message":"OK",…}`，好回應因為「有禮貌」被拒 | **先找 rows**；找不到時 envelope 才有發言權 |
| 4 | adaptor 的 host 級 `reads.media: true` | `api.bilibili.com` 的**搜尋端點**被送進 media reader，回報「媒體但沒有文字層」 | 方向不對稱：`false` 是硬覆寫，`true` 只是 yt-dlp 沒意見時才參考的提示——adaptor 宣告的是 host 清單，yt-dlp 檢查的是 path，**path 比較具體** |

`1b679bc` 的 commit message 自己點名了這件事：「和本 session 另外兩個 bug 屬於同一個寬鬆比對類別。」

**原因**: 字串比對寫起來一行就好，而正確的判準通常要多一次解析（拆出 registrable domain）、多讀一個欄位（`httpOnly`）、或換一個提問順序（先找 rows 再看 envelope）。省下的那幾行就是誤判的來源。

**解法**: 找出**結構性**的判準，不要用長得像的東西代替。

✅ `registrableDomain(url) === 'x.com'`
❌ `/^(x|fb|ig)\./.test(host)`

✅ `cookie.httpOnly` — 語意上就是「JS 不可讀」，正是憑證的定義
❌ `name.toLowerCase().includes('sid')`

✅ 先看 `data.result` 有沒有列，再回頭看 `code`/`message`
❌ `if (json.message) throw`

**預防**:

- 分類函式一律配**反例測試**：不只測「該命中的命中了」，要測「長得像但不該命中的沒有命中」（`x.test`、`sid` vs `SESSDATA`、`message:"OK"`）。
- `grep -n "includes(\|startsWith(\|toLowerCase()" src/` 出現在**判斷分支**裡就值得看一眼——出現在顯示或正規化裡沒問題。
- 兩個來源對同一件事有意見時，明確寫下誰贏、為什麼（本專案：path 比 host 具體，所以 yt-dlp 的 `suitable()` 贏過 adaptor 的 host 清單）。

## 為什麼這一頁進得了 KB

四個個案分佈在 `transform/links.ts`、`acquire/handoff.ts`、`retrieve/jsonapi.ts`、`read/capability.ts`——
跨模組，Q2 不成立；而「同一種偷懶反覆造成誤判」不是任何一次 grep 找得到的。
相關：[[pit-2026-08-blocked-vs-empty]]（誤判之後往往就以錯誤的成功回報收場）。
