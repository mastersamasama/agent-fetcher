---
schema_version: 1
id: pit-2026-08-one-impl-not-the-format
title: "把一個實作的失敗當成整個格式或能力的失敗"
page_type: pitfalls
domain: diagnosis
tags: [diagnosis, root-cause, dependency, premature-conclusion, measurement, layering]
summary: "換一個庫就從 0 字元變成 38958——失敗屬於實作，結論卻寫成格式不支援"
scope: diagnosis
scope_secondary: architecture
applies_to: "src/read/**/*.ts"
trigger_keywords: [unsupported, not supported, cannot read, 不支援, library failed, 換庫, 根因]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/read/pdf.ts
  - type: implementation
    ref: src/read/media.ts
  - type: commit
    ref: 22fde02 docs correct exit 23, and record what the measurements overturned
  - type: commit
    ref: 74c45d1 feat(read) a reader layer
confidence: 0.95
review_status: confirmed
reality: implemented
evidence:
  - kind: path
    target: "src/read/*.ts"
  - kind: grep
    target: "UNSUPPORTED_FORMAT|no text layer"
    path: "src/**/*.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 5
last_recurred: "2026-08-02"
severity: HIGH
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_review_finds_issue, on_phase_enter:DESIGN]
  task_keywords: [unsupported, library, fails, cannot, 換庫, 診斷, root cause]
  domain_match: diagnosis
  entity_match: [mupdf, yt-dlp, pdf-parse]
---

**坑**: 測了一個實作，結論卻寫成整個格式、整個能力、或整個依賴的性質。錯的層被歸咎，而正確的修法從此看不見。

**症狀**: 文件或錯誤訊息說「本工具無法處理 X」。實際成立的句子是「我試的那個庫在我試的那個環境下沒有處理 X」。

**五次復發**

| # | 當時的結論 | 真正成立的事 | 怎麼被推翻 |
|---|---|---|---|
| 1 | 「af 讀不了 PDF」→ exit 23 | 上游 `pdf-parse` 在四個檔案上都回收 **0 字元**，只吐 `-- 1 of 15 --` 頁碼標記 | 同一個檔案換 mupdf → **38958 字元**，還渲染出第 3 頁的架構圖 |
| 2 | 「四個 media 庫都壞了」 | **沒有一個有錯**。YouTube 在拒絕這個出口 IP（`Sign in to confirm you're not a bot`） | 換住宅節點：yt-dlp 回 27 KB VTT + 50 則留言 |
| 3 | 搜尋頁載入逾時 | `networkidle` **永遠不會**在搜尋引擎上觸發——它把連線一直開著 | 第一次嘗試白燒 135s；改 `domcontentloaded` 後正常 |
| 4 | 「這份 HTML 用 JavaScript 組出內文」 | 那是一個 **YAML 檔**，裡面一行 script 都沒有 | 它掉進 HTML pipeline，還把呼叫端送上整條瀏覽器階梯 |
| 5 | 「這部影片沒有字幕」 | 匿名唯一可取的軌是 `danmaku`（觀眾彈幕），不是逐字稿 | 餵給 VTT parser 得到空字串 |

**原因**: 失敗發生在最外層，而最外層是最容易命名的那一層。「PDF 讀不出來」比「pdf-parse 對這類 content stream 回收不到 text run」好寫也好記。**但寫下去之後，換庫這條路就從選項裡消失了。**

**解法**:

1. 歸咎某一層之前，先**換掉那一層**再測一次。成本通常是十分鐘，收益是把「不支援」變成「支援」。
2. 讓錯誤訊息陳述**被觀測到的事**而非推論。exit 23 現在的意思是「這個檔案沒有文字層」——那是檔案的性質；「af 讀不了 PDF」是 af 的性質，而且是假的。
3. 依賴看似壞掉時，先問是不是**環境**在拒絕你（IP、登入、限流）。四個庫同時壞掉幾乎必然不是四個庫的問題。
4. 兩件不同的事就要有兩個名字：「沒有字幕」vs「字幕需要登入」，「沒有結果」vs「被擋」。

**預防**:

- `grep -n "UNSUPPORTED\|not supported\|cannot" src/` — 每一句都要能回答「我換過實作了嗎？」
- 通用等待/解析策略套到特化站點前，先量一次它是否真的會觸發（`networkidle` 就是這樣白燒的）。
- 文件裡任何呈現為「量測過」的宣稱，必須真的量測過。這一條在本專案被違反過一次（lobste.rs 的查詢參數是從推論寫出來的，事後重測並更正）。

## 為什麼這一頁進得了 KB

個案可推導（去 `src/read/pdf.ts` 就看得到用的是 mupdf），但「這個判斷方式一再出錯」推導不出來。
`22fde02` 的 commit message 自己記下了這一課：**「先前的發現是誠實的，但過早——失敗在於測了一個實作就推廣到整個格式。」**
KB 存在的意義就是讓下一次不必再付一次這個學費。相關：[[pit-2026-08-blocked-vs-empty]]。
