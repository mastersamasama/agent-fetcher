---
schema_version: 1
id: pit-2026-07-agent-fetch-media-export
title: "agent-fetch 的 extractMedia 只能從 dist/extract 匯入，套件根不 re-export"
page_type: pitfalls
domain: extraction
tags: [agent-fetch, exports, media, deep-import]
summary: "extractMedia 只能從 dist/extract 匯入，套件根不 re-export；改讀 FetchResult.media"
scope: extraction
scope_secondary: null
applies_to: null
trigger_keywords: [extractMedia, deep import, package exports, media extraction]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: test
    ref: spike/control-group.mjs
  - type: implementation
    ref: node_modules/@teng-lin/agent-fetch/dist/index.d.ts
  - type: implementation
    ref: node_modules/@teng-lin/agent-fetch/dist/extract/index.js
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
  task_keywords: [media, extractMedia, import, agent-fetch]
  domain_match: extraction
  entity_match: [agent-fetch, extractMedia, FetchResult]
severity: LOW
symptom: "`import { extractMedia } from '@teng-lin/agent-fetch'` 或深路徑匯入失敗；package.json exports 只開放 '.'。"
contributing_factors:
  - "extractMedia/extractMediaFromElement 只在 dist/extract/index.js re-export"
  - "package.json 的 exports map 未開放深路徑"
timeline:
  - { ts: "2026-07-30", event: "spike/control-group.mjs 嘗試深匯入失敗，改讀 dist/index.d.ts 確認套件根未包含此匯出" }
blast_radius:
  affected_users: "任何嘗試直接呼叫 extractMedia 的開發者"
  duration: "n/a（開發期發現）"
  severity_to_user: "import 直接報錯，非靜默問題"
detection_signal: "spike/control-group.mjs import 失敗"
what_went_well:
  - "在對照組 spike 階段即發現，未寫入生產程式碼"
mitigation:
  - "改讀 FetchResult.media / ExtractionResult.media"
prevention:
  lint_rule: null
  test_pattern: "spike/control-group.mjs 升級依賴後重跑"
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: [pit-2026-07-agent-fetch-target-select]
---

**坑**: @teng-lin/agent-fetch 0.1.6 的 `extractMedia` / `extractMediaFromElement` 不能從套件根匯出。
**症狀**: `import { extractMedia } from '@teng-lin/agent-fetch'` 或深路徑 `@teng-lin/agent-fetch/dist/extract` 匯入失敗；`package.json` 的 `exports` 只開放 `"."`。
**原因**: 兩函式僅存在於 `dist/extract/index.js`，未被 `dist/index.js`（套件根）re-export，`exports` map 又鎖死深路徑。
**解法**: 改讀 `FetchResult.media` / `ExtractionResult.media`（頂層抽取結果已內含 media 陣列），不要嘗試深匯入。
**預防**: 升級此依賴後重跑 `spike/control-group.mjs`；若深匯入意外可行，代表 `exports` 已放寬，可更新本頁。
