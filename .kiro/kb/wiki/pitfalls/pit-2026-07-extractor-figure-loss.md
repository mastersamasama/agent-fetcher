---
schema_version: 1
id: pit-2026-07-extractor-figure-loss
title: "多策略抽取器按文字量選贏家，圖片零成本被靜默丟棄"
page_type: pitfalls
domain: extraction
tags: [extraction, agent-fetch, readability, figures, text-density, image-aware]
summary: "text-density 選 winner 只比字數，圖片零成本被丟棄；需同時評 figure 存活"
scope: extraction
scope_secondary: null
applies_to: "src/transform/extract.ts"
trigger_keywords: [figure loss, image extraction, readability, text-density, media]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: test
    ref: spike/strategy-compare.mjs
  - type: test
    ref: spike/verify-placement.mjs
  - type: implementation
    ref: src/transform/extract.ts
  - type: spec
    ref: docs/DESIGN.md
    line_range: null
confidence: 0.93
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
  task_keywords: [extract, extraction, readability, figures, images, text-density]
  domain_match: extraction
  entity_match: [agent-fetch, readability, extractFromHtml]
reality: implemented
evidence:
  - kind: path
    target: "src/transform/extract.ts"
  - kind: grep
    target: "score candidates on text AND figure survival"
    path: "src/transform/extract.ts"
severity: HIGH
symptom: "text-density wins on char count but drops all figures; readability ties on text and keeps all figures at original position with correct alt text."
contributing_factors:
  - "@teng-lin/agent-fetch 0.1.6 的 7+ 策略只比較 text length 挑 winner"
  - "沒有任何策略把 figure 存活率納入評分"
timeline:
  - { ts: "2026-07-30", event: "spike/strategy-compare.mjs 在 tech.meituan.com KDD-Cup 文章上量測到 text-density 與 readability 文字字數相同（10,456），但圖片數分別是 0 與 17" }
blast_radius:
  affected_users: "所有走此抽取路徑、原文含圖的頁面"
  duration: "n/a（設計期發現，未上線即修正）"
  severity_to_user: "抽取結果無錯誤無警告，但漏失全部圖表；下游誤以為抽取完整"
detection_signal: "spike/verify-placement.mjs 比對抽取前後 figure 數量"
what_went_well:
  - "在 spike 階段（上線前）以對照實驗發現，未流入生產"
mitigation:
  - "src/transform/extract.ts 已改為同時對 text 與 figure 存活評分，見程式內 by design 註解"
prevention:
  lint_rule: null
  test_pattern: "spike/verify-placement.mjs 回歸比對 figureCount"
action_items: []
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: []
---

**坑**: @teng-lin/agent-fetch 0.1.6 的多策略抽取器只比文字量選贏家，圖片零成本也照丟。
**症狀**: `tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html`（2026-07-30 量測）：`text-density` 贏（10,456 字，0/17 圖）；`readability` 文字字數完全相同（10,456），卻保留全部 17 張圖、原位置、alt=圖說。保留圖片文字零代價，tie-break 卻直接丟圖，且無錯誤、無警告。
**原因**: 7+ 策略只比較 text length，不比較 figure 存活數，讀者拿到乾淨 markdown 卻不知道漏了圖。
**解法**: 同時對 text 與 figure 存活評分；text 成本在容忍度內（~5%）一律優先保圖。不要無條件永遠選 readability——框架專屬策略（Next.js data / RSC / WP REST）在本文不在served HTML的站點會贏過它。
**預防**: 抽取後 assert `figureCount` 與來源 DOM 圖片數量級相符；`spike/strategy-compare.mjs` 與 `spike/verify-placement.mjs` 可重跑回歸。
