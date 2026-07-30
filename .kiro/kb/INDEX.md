# agent-fetcher 知識庫（頂層導航）

## 總覽
- 總 pages: 8（active）+ 0（archive）
- 最後更新: 2026-07-30
- 種子策略: empty（無 steering/specs；docs/DESIGN.md 標記 not-implementable）

## 各類別
- entities (0) — 概念/服務/外部依賴 → wiki/entities/INDEX.md
- decisions (0) — MADR 決策記錄 → wiki/decisions/INDEX.md
- patterns (0) — 可重用模式 → wiki/patterns/INDEX.md
- conventions (2) — 團隊規則 → wiki/conventions/_index.json
- pitfalls (6) — 觀察到的歷史問題 → wiki/pitfalls/_index.json
- mindsets (0) — 專案哲學 → wiki/mindsets/INDEX.md
- findings (0) — 研究結果 → wiki/findings/INDEX.md
- questions (0) — 待解問題 → wiki/questions/INDEX.md
- synthesis (0) — 預編譯彙總 → wiki/synthesis/INDEX.md

## 近期變更（last 7d）
- (init) 2026-07-30 — KB 骨架建立，seed_strategy=empty
- (add) 2026-07-30 — REQ-add-agent-fetcher-2026-07-30：8 則實作期發現的 pitfalls/conventions 一次性寫入（全部通過 Gate 0 code-derivability；5 頁含 reality:implemented + grep 驗證證據）

## 熱門 domain
- browser (3) — Chrome/CDP/cookie、Patchright 反偵測、Turnstile
- extraction (3) — 多策略抽取器圖片流失、agent-fetch 匯出/targetSelector 怪癖
- robots (1) — RFC 9309 不可達判定
- search (1) — SearXNG 雙重 403

詳見 `wiki/INDEX.md`（scope 視圖，由 kb_reindex.py 自動生成）。
