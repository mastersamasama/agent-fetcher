---
schema_version: 1
id: pit-2026-07-chrome-cdp-cookie-lockout
title: "Windows 上 Chrome 已同時堵死附掛既有 profile 與離線讀 cookie 兩條路"
page_type: pitfalls
domain: browser
tags: [chrome, cdp, cookies, windows, app-bound-encryption, profile]
summary: "Chrome 127+/136+ 同時擋掉附掛 profile 與離線讀 cookie；改用 af 自建 profile"
scope: browser-automation
scope_secondary: null
applies_to: "src/acquire/browser.ts"
trigger_keywords: [Chrome cookies, CDP attach, App-Bound Encryption, remote-debugging-port]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/acquire/browser.ts
  - type: implementation
    ref: src/cli/login.ts
  - type: spec
    ref: docs/DESIGN.md
    line_range: null
confidence: 0.92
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
  task_keywords: [chrome, cookies, cdp, profile, login, session]
  domain_match: browser
  entity_match: [chromium, launchPersistentContext, DPAPI]
reality: implemented
evidence:
  - kind: path
    target: "src/cli/login.ts"
  - kind: grep
    target: "ctx.cookies()"
    path: "src/cli/login.ts"
  - kind: grep
    target: "launchPersistentContext"
    path: "src/acquire/browser.ts"
severity: HIGH
symptom: "Chrome 136+ 對 default user-data-dir 用 --remote-debugging-port/pipe 回 'DevTools remote debugging requires a non-default data directory'；Chrome 127+ App-Bound Encryption(v20 blob) 讓離線讀 Cookies SQLite 拿到密文。"
contributing_factors:
  - "Chrome 136+ 拒絕對預設 user-data-dir 開 CDP"
  - "Chrome 127+ App-Bound Encryption 使離線 cookie DB 讀取失效"
timeline:
  - { ts: "2026-07-30", event: "確認兩條常見繞法（附掛既有 profile / 離線解密 cookie）在目標 Chrome 版本上皆不可行" }
blast_radius:
  affected_users: "所有需要使用者已登入 session 的抓取任務"
  duration: "n/a（架構設計期發現）"
  severity_to_user: "若採用文件常見繞法（LSASS impersonation、process hollowing）會被 AV 判為惡意軟體"
detection_signal: "CDP 連線報錯 non-default data directory；離線讀 cookie DB 得到密文"
what_went_well:
  - "設計期即排除兩條死路，未走到需要 AV 白名單或誤判處理的地步"
mitigation:
  - "src/acquire/browser.ts 用 af 自建 user-data-dir 呼叫 launchPersistentContext；src/cli/login.ts 在瀏覽器存活時以 context.cookies() 匯出"
prevention:
  lint_rule: null
  test_pattern: null
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: [conv-2026-07-patchright-real-chrome]
---

**坑**: Windows 上 Chrome 已同時關閉「附掛既有 profile 的 CDP」與「離線讀 cookie」兩條路。
**症狀**: Chrome 136+ 對 default user-data-dir 用 `--remote-debugging-port/pipe` 回 `DevTools remote debugging requires a non-default data directory`；Chrome 127+ App-Bound Encryption（v20 blob）讓離線讀 Cookies SQLite 拿到密文。
**原因**: 兩個獨立的安全強化各自堵死一條路；文件常見的繞法（LSASS impersonation、process hollowing）是惡意軟體手法，會觸發 AV。
**解法**: 自己擁有 profile——`chromium.launchPersistentContext` 指向 af 自建的 user-data-dir，讓使用者在其中登入，瀏覽器仍在執行時用 `context.cookies()` 從 LIVE context 匯出，全程不碰加密的落地儲存。
**預防**: 任何「附掛使用者現有 Chrome」或「離線解密 Cookies DB」的方案提案，先對照本頁否決；驗證見 `src/acquire/browser.ts`、`src/cli/login.ts`。
