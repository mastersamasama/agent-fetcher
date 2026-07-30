---
schema_version: 1
id: pit-2026-07-agent-fetch-target-select
title: "agent-fetch 的 targetSelector 不會強制走選擇器策略"
page_type: pitfalls
domain: extraction
tags: [agent-fetch, targetSelector, cli, strategy-selection]
summary: "targetSelector 不強制選擇器策略，仍與其他策略比字數；需檢查回傳 method"
scope: extraction
scope_secondary: cli
applies_to: null
trigger_keywords: [targetSelector, --select, strategy selection, forced extraction]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: test
    ref: spike/strategy-compare.mjs
confidence: 0.88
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
  task_keywords: [targetSelector, select, cli flag, strategy]
  domain_match: extraction
  entity_match: [agent-fetch, targetSelector, extractFromHtml]
severity: MEDIUM
symptom: "extractFromHtml({ targetSelector }) 回傳的 result.method 仍是策略競賽贏家；5 種不同 selector 實測皆仍為 text-density。"
contributing_factors:
  - "targetSelector 只是多加入候選池的一個策略，未被賦予優先權"
timeline:
  - { ts: "2026-07-30", event: "spike/strategy-compare.mjs 對 5 個不同 selector 量測，method 皆非 target-selector" }
blast_radius:
  affected_users: "使用 af --select 或 targetSelector 選項的呼叫端"
  duration: "n/a（開發期發現）"
  severity_to_user: "CLI 旗標名不副實，用戶以為指定了抽取範圍實際上未必"
detection_signal: "抽取結果的 method 欄位與預期不符"
what_went_well:
  - "spike 階段以多組 selector 交叉驗證，非單一樣本結論"
mitigation:
  - "不要假設 --select/targetSelector 等於強制抽取；檢查回傳 method 欄位確認實際策略"
prevention:
  lint_rule: null
  test_pattern: "對關鍵頁面斷言 method === 預期策略"
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: [pit-2026-07-agent-fetch-media-export]
---

**坑**: @teng-lin/agent-fetch 0.1.6 的 `targetSelector` 不會強制走選擇器策略。
**症狀**: `extractFromHtml(html, { targetSelector })` 回傳的 `result.method` 仍是策略競賽的贏家；換 5 種不同 selector 實測皆仍為 `text-density`。CLI 的 `--select` 因此名不副實，不保證真的用該選擇器抽取。
**原因**: `targetSelector` 只是加入候選池的一個策略，並未被賦予優先權或強制模式，仍與其他 6+ 策略比字數。
**解法**: 不要假設 `--select`/`targetSelector` 等於強制抽取；抽取後檢查回傳的 `method` 欄位確認實際使用的策略，必要時自行過濾或重跑。
**預防**: 對關鍵頁面的抽取結果斷言 `method === 'target-selector'`（或預期策略），失敗即示警；見 `spike/strategy-compare.mjs`。
