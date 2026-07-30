---
schema_version: 1
id: pit-2026-07-searxng-dual-403
title: "自架 SearXNG 的 403 有兩種互不相關的成因"
page_type: pitfalls
domain: search
tags: [searxng, search, "403", botdetection, unresponsive-engines]
summary: "SearXNG 403 有兩種成因（formats 未開/UA 被擋）；空結果需看 unresponsive_engines"
scope: search-channel
scope_secondary: null
applies_to: "src/retrieve/channels.ts"
trigger_keywords: [SearXNG 403, json format disabled, botdetection, unresponsive_engines]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/retrieve/channels.ts
  - type: implementation
    ref: src/cli/doctor.ts
confidence: 0.9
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
  events: [on_task_start]
  task_keywords: [searxng, search, 403, doctor, unresponsive]
  domain_match: search
  entity_match: [SearXNG, probeSearxng, unresponsive_engines]
reality: implemented
evidence:
  - kind: path
    target: "src/retrieve/channels.ts"
  - kind: grep
    target: "probeSearxng"
    path: "src/retrieve/channels.ts"
  - kind: grep
    target: "unresponsive_engines"
    path: "src/retrieve/channels.ts"
severity: MEDIUM
symptom: "(a) search.formats 預設不含 json，API 回 403；(b) botdetection 拒絕通用 HTTP client UA，即使關掉 rate limiter 仍 403。單次可達性探測顯示健康但所有搜尋失敗；上游限流時回 200 但 results 為空並帶 unresponsive_engines。"
contributing_factors:
  - "兩種 403 外觀相同（皆為 403），根因分屬設定與 botdetection 兩個不同子系統"
  - "空 results 與真的無結果在 HTTP 層無法區分"
timeline:
  - { ts: "2026-07-30", event: "確認自架 SearXNG 需區分兩種 403 並暴露 unresponsive_engines" }
blast_radius:
  affected_users: "所有依賴 search channel 的抓取任務"
  duration: "n/a（設計/實作期發現）"
  severity_to_user: "誤判修錯設定，也可能誤讀空結果為『查無資料』"
detection_signal: "src/cli/doctor.ts 的雙 UA 探測結果不一致"
what_went_well:
  - "在實作 doctor 診斷時即建立雙探測，未流入生產才發現"
mitigation:
  - "probeSearxng 用不同 UA 探測兩次區分成因；一律對自架實例送瀏覽器風格 UA；channel 狀態改為明確 ok/degraded/failed"
prevention:
  lint_rule: null
  test_pattern: "src/cli/doctor.ts 雙探測"
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: []
---

**坑**: 自架 SearXNG 的 403 有兩種互不相關的成因，修錯設定等於白修。
**症狀**: (a) `search.formats` 預設不含 `json`，API 回 403；(b) botdetection 拒絕通用 HTTP client UA，即使關掉 rate limiter 依然 403（SearXNG 自己也會被上游當機器人擋）。單次可達性探測會顯示「健康」，但所有搜尋仍失敗。另外：上游被限流時 SearXNG 回 200 但 `results` 為空並帶 `unresponsive_engines`，呼叫端誤讀成「查無結果」。
**原因**: 兩種 403 外觀相同、根因不同；空結果與「真的沒有」在 HTTP 層無法區分。
**解法**: 用不同 UA 探測兩次以區分兩種 403；一律對自架實例送瀏覽器風格 UA；把 `unresponsive_engines` 往上暴露，每個 channel 給明確 ok/degraded/failed 狀態。
**預防**: `src/cli/doctor.ts` 跑雙探測；見 `src/retrieve/channels.ts` 的 `probeSearxng`。
