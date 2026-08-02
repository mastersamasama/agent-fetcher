---
schema_version: 1
id: mind-2026-08-skill-is-the-product
title: "skill 是產品，CLI 是 agent 驅動的工具"
page_type: mindsets
domain: product
tags: [product-intent, entry-point, skill, cli, onboarding, documentation]
summary: "使用者裝的是 skill 然後直接開口；CLI 是底下被驅動的東西，不是要人學的介面"
scope: product
scope_secondary: documentation
applies_to: "skill-acquire/SKILL.md"
trigger_keywords: [entry point, install, onboarding, 怎麼用, 主要用法, readme, 產品定位]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-kb-manager
sources:
  - type: implementation
    ref: skill-acquire/SKILL.md
  - type: spec
    ref: README.md
contrast_anti_pattern: "把 CLI 當成產品來寫文件：README 描述指令、skill 只在延伸閱讀表格裡出現一次、安裝方式沒有任何地方寫"
related_decisions: []
last_reviewed: "2026-08-02"
confidence: 0.9
review_status: confirmed
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_kirokb_session_start, on_phase_enter:REQUIREMENTS, on_product_intent_discovered]
  task_keywords: [readme, docs, onboarding, install, entry point, 使用方式]
  domain_match: product
  entity_match: [skill-acquire, af]
---

# skill 是產品，CLI 是 agent 驅動的工具

## The Idea

使用者安裝 `skill-acquire`，然後**用自然語言開口**。`af` 這個 CLI 是 agent 在底下驅動的
東西——完整記錄下來是給想自己驅動的人看的，不是給一般使用者學的。

一句話的判準：**多數使用者不該需要打任何指令。**

## Why

這個工具的價值在於「知道該用哪條路」，而不在於指令本身。exit code 要分支、
遇到 challenge 該不該登入、robots 擋住時該問誰——這些判斷本來就該由 agent 做。
要求使用者先學會 `af get --stage http --allow-challenge` 才能受益，等於把工具最難的
部分丟回給人。

**這件事沒有寫在任何單一檔案裡。** `skill-acquire/SKILL.md` 存在、`bin.af` 也存在，
兩端都 grep 得到；沒有被寫下來的是**它們之間的優先序**。

## Yes (example)

README 的第一段就講安裝 skill，並示範**意圖**而非指令：

```bash
git clone <repo> && cd agent-fetcher
npm install && npm run build && npm link
ln -s "$PWD/skill-acquire" ~/.claude/skills/acquire     # macOS / Linux
```

> 「這篇論文的圖表在說什麼？」
> 「幫我找實務工作者怎麼看 X，不要廠商頁面。」
> 「為什麼你讀不了那個頁面？」

「自己驅動 CLI」放在這之後，仍然完整記錄。

## No (anti-pattern)

README 開頭描述 CLI、列出五個 `af` 指令，skill 只在「延伸閱讀」表格裡出現一次，
而**安裝 skill 的方法沒有任何地方寫**——開發機上那個 junction 是手動建的，從未記錄。

實際後果：clone 下來的人會去背 `af get` / `af search` 的用法，**完全錯過重點**。
使用者本人得直接問「為什麼你沒提 skill？裝 skill 才是主要用法吧？」才被發現。

## When to Break This

- **函式庫型專案**沒有這個結構——沒有 agent、沒有入口，這一頁不適用。
- 使用者明確要**寫腳本**或**除錯 agent 選的路徑**時，CLI 文件才是他要的東西。
  這不是例外，是 CLI 文件存在的理由。

## Related

- `pit-2026-08-declared-but-unwired` — 同一個根源的另一面：文件描述的東西與實際行為脫節
