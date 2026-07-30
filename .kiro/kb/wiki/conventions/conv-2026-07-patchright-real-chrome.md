---
schema_version: 1
id: conv-2026-07-patchright-real-chrome
title: "瀏覽器階段 MUST 用 real Chrome + persistent context + headed"
page_type: conventions
domain: browser
tags: [patchright, chrome, undetectability, persistent-context, headed]
summary: "Patchright 反偵測要求 real Chrome + persistent context + headed + viewport:null"
scope: browser-automation
scope_secondary: null
applies_to: "src/acquire/browser.ts"
trigger_keywords: [patchright, undetected chromium, real chrome, persistent context]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: src/acquire/browser.ts
  - type: test
    ref: spike/browser-smoke.mjs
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
  task_keywords: [patchright, browser, headless, chrome, concurrency, deploy]
  domain_match: browser
  entity_match: [patchright, chromium, launchPersistentContext]
reality: implemented
evidence:
  - kind: path
    target: "src/acquire/browser.ts"
  - kind: grep
    target: "channel: 'chrome'"
    path: "src/acquire/browser.ts"
  - kind: grep
    target: "headless: false"
    path: "src/acquire/browser.ts"
rule: "瀏覽器階段 MUST 用真實 Chrome + persistent context + headed + viewport:null，不得覆寫 UA/headers。"
examples:
  - "chromium.launchPersistentContext(userDataDir, { channel:'chrome', headless:false, viewport:null })"
exceptions: []
applies_to_paths: ["src/acquire/browser.ts"]
related_pages: [pit-2026-07-chrome-cdp-cookie-lockout]
---

**規則**: 瀏覽器階段 MUST 用真實 Chrome + persistent context + headed + `viewport:null`，且不得覆寫 UA/headers，否則 Patchright 的反偵測失效。

✅ `chromium.launchPersistentContext(userDataDir, { channel:'chrome', headless:false, viewport:null })`
❌ 內建 headless Chromium + 假造 UA — 正是 Patchright 文件警告一定會被偵測的組合。

**後果**: 每次 fetch 都會在使用者桌面開一個可見視窗；此階段需要互動式桌面（Windows session 0、裸 SSH、容器都無法承載；Linux 需 Xvfb）；persistent context 對其資料夾持**獨佔鎖**，並行需要一個目錄池。Windows 11 + Chrome 150 冷啟動實測 8.5s，20s 全域 deadline 很吃緊。

**範圍**: `src/acquire/browser.ts`
**強制**: code review；無 lint 可強制（設定物件為 runtime 值）
