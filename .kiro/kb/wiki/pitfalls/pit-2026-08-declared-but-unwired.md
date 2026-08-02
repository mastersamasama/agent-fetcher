---
schema_version: 1
id: pit-2026-08-declared-but-unwired
title: "schema 宣告了一個能力，卻沒有任何程式讀它"
page_type: pitfalls
domain: architecture
tags: [schema, config, dead-config, contract, validation, documentation-drift]
summary: "欄位通過驗證、文件照著寫、行為永遠不來——四次復發，每次都是獨立發現"
scope: architecture
scope_secondary: contract
applies_to:
  - "src/retrieve/registry.ts"
  - "src/cli/get.ts"
trigger_keywords: [schema field, config option, declared, not read, dead config, 設定沒生效]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/retrieve/registry.ts
  - type: implementation
    ref: src/cli/get.ts
  - type: spec
    ref: skill-acquire/reference/adaptor-authoring.md
confidence: 0.95
review_status: confirmed
reality: implemented
evidence:
  - kind: path
    target: "src/retrieve/registry.ts"
  - kind: grep
    target: "searchRps"
    path: "src/**/*.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 4
last_recurred: "2026-08-01"
severity: HIGH
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_phase_enter:DESIGN, on_review_finds_issue]
  task_keywords: [schema, config, option, field, flag, 設定, 欄位]
  domain_match: architecture
  entity_match: [AdaptorRegistry, AfConfig, GetFlags]
---

# schema 宣告了一個能力，卻沒有任何程式讀它

## 坑

一個設定欄位被加進 schema、通過驗證、寫進文件、甚至在內建設定裡被賦值——
**而沒有任何程式讀它**。使用者設定它、看到它被接受、然後困惑於行為為什麼沒變。

這比缺少功能更糟：缺少的功能會報錯，這個會**靜默地成功**。

## 症狀

- 設定值改了但行為完全一樣
- 文件把某個欄位當成某問題的解方，照做卻無效
- `grep <欄位名> src/` 只命中 schema 定義與文件，命中不到任何讀取點

## 四次復發（同一形態，各自獨立被發現）

| # | 宣告了什麼 | 誰該讀它 | 實際 | 發現方式 |
|---|---|---|---|---|
| 1 | `requiresSession` on a search channel | 供應 cookie 的程式 | 沒有任何呼叫端供應 cookie，這個旗標只能把 channel 標為 degraded，無法讓它可用 | 實測 bilibili 搜尋一直被風控 |
| 2 | `source: 'user'` on an adaptor | 載入使用者 adaptor 的程式 | schema 宣告了這個能力，載入路徑不存在——註冊來源必須改編譯期的 TypeScript 陣列 | 想加一個來源時發現做不到 |
| 3 | `acquire.rps` / `maxConcurrency` / `searchRps` | 限流器 | **完全沒有程式讀**。`HostLimiter` 只在 `cli/get.ts` 建構，search path 上一次都沒有 | 對抗式 reviewer 追查 429 時 grep 出來 |
| 4 | `proxy.mode: 'auto'` | proxy 解析 | 文件描述了，程式沒接 | 先前 session |

**第 3 個最惡劣**：troubleshooting 文件在兩處把「調低 `acquire.searchRps`」當成遇到限流的
**解方**。那個建議從一開始就是無效的，而照著做的人會以為自己解決了問題。

## 原因

schema 與消費端在不同檔案，而**沒有任何機械檢查把兩者綁在一起**。
型別系統只保證「欄位存在且型別正確」，不保證「有人讀」。
文件從 schema 抄，所以文件會忠實地描述一個不存在的行為。

## 解法

1. `grep <欄位名> src/ --include=*.ts` — 命中應該同時包含**定義處與讀取處**
2. 只有定義處 → 要嘛接線、要嘛把欄位標為 **accepted but not enforced** 並在文件寫明
3. **絕不留在中間狀態**：一個被接受但無效的欄位，比一個被拒絕的欄位傷害更大

## 預防

- 新增設定欄位時，同一個 commit 內必須包含讀取它的程式碼或一條讀取它的測試
- 文件宣稱某欄位能解決某問題之前，先實測改它會不會改變行為
- 定期 `scripts/doc_truthcheck.py` — 這正是它要抓的那類漂移

## 為什麼這一頁進得了 KB

每一個**個案**都是 code-derivable（grep 一下就知道某欄位沒人讀），Gate 0 Q1 會逐一拒絕。
但**模式不是**：你可以 grep 到每一次出現，grep 不到「它一直在發生」。
這正是 `kb-tidy-protocol.md` Gate 0「例外一（RECURRENCE）」存在的理由——
在那條例外加入之前，這一頁寫不進來，而它是這個專案累積出來最有價值的一條知識。
