---
schema_version: 1
id: pit-2026-07-httpcloak-teardown-exit-code
title: "Import httpcloak 讓 Windows 上的 Node process 在 teardown 中止，吃光所有退出碼"
page_type: pitfalls
domain: infra
tags: [httpcloak, native-binding, windows, exit-code, teardown, agent-fetch, quirk]
summary: "Windows 上 import httpcloak 會在 teardown 中止 process(0xC0000409)；隔離到 child process 讀 stdout"
scope: infra
scope_secondary: cli
applies_to: "src/transport/**"
trigger_keywords: [STATUS_STACK_BUFFER_OVERRUN, 3221226505, native binding teardown, 0xC0000409]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/transport/worker.ts
  - type: implementation
    ref: src/transport/client.ts
  - type: implementation
    ref: src/cli.ts
  - type: implementation
    ref: src/cli/doctor.ts
confidence: 0.95
review_status: confirmed
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-07-30T00:00:00Z"
last_validated_at: "2026-07-30T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_phase_enter:DESIGN]
  task_keywords: [transport, exit code, httpcloak, teardown, child process, spawn, worker, agent-fetch]
  domain_match: infra
  entity_match: [httpcloak, agent-fetch, transportFetch, STATUS_STACK_BUFFER_OVERRUN]
reality: implemented
evidence:
  - kind: path
    target: "src/transport/worker.ts"
  - kind: path
    target: "src/transport/client.ts"
  - kind: grep
    target: "STATUS_STACK_BUFFER_OVERRUN"
    path: "src/transport/worker.ts"
  - kind: grep
    target: "does NOT import the transport"
    path: "src/cli.ts"
severity: HIGH
symptom: "母行程 `af` 對任何指令（含成功案例）都回傳 `3221226505`（`0xC0000409` STATUS_STACK_BUFFER_OVERRUN）而非預期退出碼。"
contributing_factors:
  - "@teng-lin/agent-fetch 底層原生 httpcloak Go binding 在 teardown 階段中止，發生在所有 JS 退出路徑執行完之後"
  - "process.exitCode / process.exit() / process.reallyExit() / closeAllSessions() 皆測過，4 次穩定重現，無 JS 層解法"
timeline:
  - { ts: "2026-07-30", event: "確認 import httpcloak 導致 teardown 中止且四種 JS 層修復嘗試皆無效，改採 child process 隔離" }
blast_radius:
  affected_users: "所有透過 af CLI 呼叫的指令，無論成功或失敗"
  duration: "n/a（開發期發現並修復，未進生產）"
  severity_to_user: "任何依賴退出碼分支的 caller（尤其是 AI agent）會把每個結果都誤判成崩潰"
detection_signal: "母行程回傳 3221226505 而非預期退出碼；spawnSync 斷言 `af --help` 應回 0 卻失敗"
what_went_well:
  - "設計期即以 child process 隔離修復，未等到生產環境才發現"
mitigation:
  - "src/transport/worker.ts 是唯一 import @teng-lin/agent-fetch 的模組；src/transport/client.ts 用 spawn + 讀 stdout，忽略 child 的 exit status；src/cli.ts 的 shutdown 刻意不 import transport"
prevention:
  lint_rule: null
  test_pattern: "spawnSync 斷言 `af --help` 的 exit code === 0（勿信 shell $?，會遮蔽真實碼）"
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: []
---

**坑**: Windows 上 import `@teng-lin/agent-fetch`（連 httpcloak 原生 binding）會讓母行程在 teardown 中止，吞掉所有退出碼——連成功案例也一樣。
**症狀**: 母行程回傳 `3221226505`（`0xC0000409` STATUS_STACK_BUFFER_OVERRUN），取代原本的 exit code；`--help` 這類零風險指令也中招。
**原因**: 中止發生在原生函式庫 teardown，晚於所有 JS 退出路徑；`process.exitCode`、`process.exit()`、`process.reallyExit()`、`closeAllSessions()` 皆測過無效（4 次穩定重現）。
**解法**: 把套件隔離進 child process（`src/transport/worker.ts`）；母行程（`client.ts`、`cli.ts`）永不 import 它，shutdown 清理也不行；child 退出狀態直接丟棄，改讀其 stdout（`FetchResult` 已含 `content`/`extractionMethod`，勿再 import `extractFromHtml`——同 root 匯出會把 binding 帶回母行程）。
**預防**: 用 `spawnSync` 斷言 exit code（勿信 shell `$?`）；`--help` 回 0 即可攔截整類問題；`src/cli/doctor.ts` 一律透過 worker 探測 transport，從不直接 import。
