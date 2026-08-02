---
schema_version: 1
id: pit-2026-08-blocked-vs-empty
title: "「查不到」與「查了沒有」被回報成同一件事"
page_type: pitfalls
domain: contract
tags: [exit-code, contract, error-reporting, silent-failure, provenance, observability]
summary: "阻擋、失敗、空結果共用同一個成功回傳——呼叫端無法分辨，十一次復發"
scope: contract
scope_secondary: architecture
applies_to: "src/cli/**/*.ts"
trigger_keywords: [exit code, ok true, empty result, error swallowed, 回報, 靜默失敗, misreport]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/cli/search.ts
  - type: implementation
    ref: src/cli/adaptor.ts
  - type: implementation
    ref: src/contract/errors.ts
  - type: commit
    ref: 2dac1a6 fix(contract) exit codes and reports that misstated what happened
confidence: 0.95
review_status: confirmed
reality: implemented
evidence:
  - kind: grep
    target: "classifyChecks"
    path: "src/cli/adaptor.ts"
  - kind: grep
    target: "SOFT_DEGRADED"
    path: "src/cli/*.ts"
  - kind: path
    target: "src/contract/errors.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 11
last_recurred: "2026-08-02"
severity: HIGH
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_phase_enter:DESIGN, on_review_finds_issue]
  task_keywords: [exit code, error, empty, result, report, provenance, 回傳, 錯誤]
  domain_match: contract
  entity_match: [classifyChecks, EXIT, provenance]
---

**坑**: 「我們查不到」與「查了但沒有」走同一條回傳路徑，呼叫端拿到的東西一模一樣——而這兩件事需要完全相反的下一步。

**症狀**: `ok: true`、exit 0、`merged: []`，而唯一的 channel 回報 `throttled_or_empty`。呼叫端據此結論「這個主題網路上沒有資料」，實際上是這台機器被限流了。

**原因**: 空集合是失敗與成功的**共同表示**。程式碼把「沒有東西可回」當成回傳條件，而不是把「為什麼沒有」當成回傳內容。錯誤沿路被吞掉、被改寫成更泛的類別，或根本沒有欄位承載。

**十一次復發（同一形態，各自獨立被發現）**

| # | 回報了什麼 | 實際發生什麼 |
|---|---|---|
| 1 | `af search` exit 0 + `ok:true` + `merged:[]` | 唯一 channel 被引擎限流 |
| 2 | `af adaptor test` 同時印「Not an adaptor fault」與 exit 3 | 兩個矛盾的裁決擠在一次輸出 |
| 3 | 404/410 → exit 0 | 站方的 404 頁與文件本身無法分辨 |
| 4 | cache hit 靜默回傳**較少且不同**的內容 | 抽取沒跟 body 一起快取，命中時重抽 |
| 5 | proxied request → `network_error` | 真因是上游對 **proxy 位址**也套 SSRF 保護，只出現在依賴的 logger |
| 6 | `redactUrl` 印出完整可用的訂閱連結 | 憑證在無名的 base64 query blob，沒有 key 匹配到 |
| 7 | `provenance.proxy` 回聲**設定值** | 走了 kernel 與直連的輸出完全相同 |
| 8 | `af proxy status` 吞掉錯誤回報「正常」 | 當場產生的 secret 無法對已在跑的 controller 認證 |
| 9 | Google 阻擋頁 → 「沒有結果」 | `google_blocked_automated_traffic`，另一回事 |
| 10 | bilibili 風控 voucher → 「沒有結果」 | `{"code":0,"data":{"v_voucher":…}}` |
| 11 | 「這部影片沒有字幕」 | 字幕存在但需要登入 |

**解法**: 讓失敗的**理由**成為回傳型別的一部分，而不是註解或 log。

- 三態而非二態：`af adaptor test` 現在是 `0 已驗證 / 3 你得改它 / 19 沒東西可修也沒證明任何事`
- 「因為被擋所以空」→ `EXIT.SOFT_DEGRADED` + `verified:false`；「因為沒有匹配所以空」→ exit 0，那是**真答案**
- 判斷本身抽成可測函式：`classifyChecks`（`src/cli/adaptor.ts`）——它**在相反方向上錯過兩次**，正是必須有測試的理由
- 依賴吞掉的原因要挖出來重新命名。`network_error` 是分類，`SSRF protection: hostname 127.0.0.1 is a private IP` 才是事實

**預防**:

1. 任何回傳空集合的路徑，問：**呼叫端能分辨這是哪一種空嗎？** 分辨不了就缺一個欄位。
2. `grep -n "ok: true" src/cli/` — 每一處都要能指出它憑什麼說 ok。
3. 敘述用語當成契約：一次輸出裡出現兩個互相矛盾的判斷（「沒問題」+ 非零 exit）是這個坑的可見徵狀。
4. 憑證遮蔽一律 **fail-closed**——比對不到就整段拿掉，不是原樣放行。

## 為什麼這一頁進得了 KB

每一個個案都可以 grep（Gate 0 Q1 會逐一拒絕），但**十一次**這件事 grep 不到。
形態橫跨 `cli/search`、`cli/adaptor`、`cli/get`、`transport`、`proxy`、`read` 六個模組，
Q2 的「單模組局部」不成立。參見 [[pit-2026-08-declared-but-unwired]]——那是同一個病灶的
另一面：宣告了卻沒接線；這裡是接了線卻回報錯的事實。
