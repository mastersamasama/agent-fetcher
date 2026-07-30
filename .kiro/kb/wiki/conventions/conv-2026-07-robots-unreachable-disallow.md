---
schema_version: 1
id: conv-2026-07-robots-unreachable-disallow
title: "RFC 9309：robots.txt 5xx/逾時視為完全禁止"
page_type: conventions
domain: robots
tags: [robots, rfc9309, compliance, crawler]
summary: "RFC 9309：robots.txt 5xx/逾時視為完全禁止，4xx 才是無限制"
scope: robots-compliance
scope_secondary: null
applies_to: "src/acquire/robots.ts"
trigger_keywords: [robots.txt, RFC 9309, crawler disallow, 5xx robots]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/acquire/robots.ts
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
  task_keywords: [robots, robots.txt, crawl, disallow, compliance]
  domain_match: robots
  entity_match: [verdictForStatus, RFC 9309]
reality: implemented
evidence:
  - kind: path
    target: "src/acquire/robots.ts"
  - kind: grep
    target: "verdictForStatus"
    path: "src/acquire/robots.ts"
rule: "robots.txt 5xx 或逾時 MUST 視為完全禁止（complete disallow），4xx 才等於無限制。"
examples:
  - "verdictForStatus(status): status>=500 → disallow-all; 400<=status<500 → unrestricted"
exceptions: []
applies_to_paths: ["src/acquire/robots.ts"]
related_pages: []
---

**規則**: robots.txt 5xx 或逾時 MUST 視為完全禁止（complete disallow），不得放行；4xx 才等於無限制。

✅ `verdictForStatus`: `status>=500` → disallow-all；`400<=status<500` → unrestricted。
❌ 5xx 時放行並宣稱「完全遵循 robots」— RFC 9309 §2.3.1.4 明文禁止這種偽合規。

**範圍**: 全站 crawl 前的 robots 判定（`src/acquire/robots.ts`）。另兩條規則同頁：最長匹配優先；長度相同時 Allow 贏 Disallow。
**強制**: `verdictForStatus()` 為唯一入口，其他路徑不得自行判斷狀態碼語意。
