---
schema_version: 1
id: pit-2026-07-turnstile-ip-reputation
title: "Turnstile 通過率主要由出口 IP 信譽決定，不是瀏覽器指紋"
page_type: pitfalls
domain: browser
tags: [turnstile, camoufox, cloudflare, exit-ip, captcha]
summary: "Turnstile 通過率取決於出口 IP 信譽而非指紋；spike 須跨 ≥2 ASN 比較"
scope: browser-automation
scope_secondary: null
applies_to: null
trigger_keywords: [Turnstile, Cloudflare challenge, camoufox, ASN reputation]
created_at: "2026-07-30T00:00:00Z"
updated_at: "2026-07-30T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: spec
    ref: docs/DESIGN.md
    line_range: null
confidence: 0.78
review_status: pending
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
  task_keywords: [turnstile, cloudflare, captcha, camoufox, exit ip, asn]
  domain_match: browser
  entity_match: [Turnstile, camoufox, challenges.cloudflare.com]
unverifiable: true
severity: HIGH
symptom: "Camoufox 無 Turnstile solver（daijro/camoufox#584 closed not-planned；#150 記錄無法點擊互動式 widget）。widget 位於 challenges.cloudflare.com 的跨源 iframe，巢在 CLOSED shadow root，Playwright/Patchright 不停用跨源隔離就穿不透。"
contributing_factors:
  - "非互動變體僅在出口 IP/ASN 風險分低時自動通過"
  - "managed/interactive 變體需要真的點 widget，工具無法穿透 closed shadow root"
  - "機房或高度共用住宅出口的信譽分低，指紋再完美也會失敗"
timeline:
  - { ts: "2026-07-30", event: "記錄 daijro/camoufox#584（solver 請求被關為 not-planned）與 #150（無法點擊互動式 widget）" }
blast_radius:
  affected_users: "任何需通過 Turnstile 的抓取任務／通過率實驗"
  duration: "n/a（方法論層級的持續限制）"
  severity_to_user: "若只用單一出口 IP 量測，會把 IP 信譽誤判為瀏覽器能力，導致『換 sidecar』之類的修法無效"
detection_signal: "同一套瀏覽器指紋在不同出口 IP 下通過率差異巨大"
what_went_well:
  - "在 spike 設計階段即識別出單一出口實驗的方法論缺陷，未先花成本量測後才發現無效"
mitigation:
  - "任何 Turnstile 實驗改為雙因子設計：≥2 個不同 ASN × N 次試驗，讀跨 ASN 差值為主訊號"
prevention:
  lint_rule: null
  test_pattern: null
action_items:
  - { action: "設計新 spike 前先確認至少 2 個不同 ASN 的出口可用", owner: null, status: open, opened_at: "2026-07-30", closed_at: null }
recurrence_count: 1
last_recurred: "2026-07-30"
related_pages: [conv-2026-07-patchright-real-chrome]
---

**坑**: Turnstile 通過率主要由出口 IP 信譽決定，不是瀏覽器指紋。
**症狀**: Camoufox 沒有 Turnstile solver（daijro/camoufox#584 被關為 not-planned；#150 記錄無法點擊互動式 widget）。只有非互動變體會自動通過，且僅在 IP/ASN 風險分低時；managed / interactive 變體需要真的點 widget，而該 widget 位於 `challenges.cloudflare.com` 的跨源 iframe，巢在 CLOSED shadow root 內，Playwright/Patchright 不停用跨源隔離就穿不透。機房或高度共用的住宅出口，指紋再完美也會失敗。
**原因**: 把「swap 到 Python sidecar」當解法，量到的其實只是那顆 IP 的信譽，不是瀏覽器能力，分子換了也救不了。
**解法**: 任何 Turnstile 實驗必須雙因子設計：≥2 個不同 ASN × N 次試驗，把「跨 ASN 差值」當主訊號，不要只看單一出口的通過率。
**預防**: 對照 `docs/DESIGN.md` §4.4 與附錄 D.4；新 spike 若只用一個出口跑，直接視為無效實驗。
