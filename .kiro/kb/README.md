# agent-fetcher 知識庫

`<project>/.kiro/kb/` — kirokb 專案層知識庫。**所有寫入透過 `kirokb-kb-manager` agent**；直接編輯 `wiki/` 或任何 `derived/` 索引檔屬違規操作。

## 專案背景

**agent-fetcher**（bin `af`）— AI-first data acquisition orchestrator。TypeScript / Node 20+。

- 傳輸與抽取：包裝 `@teng-lin/agent-fetch`
- 圖片感知抽取路徑：`@mozilla/readability` + `turndown`
- 瀏覽器階段：`patchright` + 真實 Chrome
- 搜尋：自架 SearXNG

設計文件：`docs/DESIGN.md`（已標記 **not-implementable**；經兩輪 challenge-loop 仍分歧——見該文件了解哪些方向被否決及為什麼）。

已實作能力：image-aware extraction、asset staking/download、robots (RFC 9309)、cross-process rate limiter、session-scoped cache、response classification、adaptors + search + deterministic merge、browser stage、DPAPI session vault。

## 目錄結構

```
.kiro/kb/
├── README.md, config.yaml, INDEX.md, index.json, changelog.jsonl
├── wiki/                  # manager 唯一寫入；entities/decisions/patterns/conventions/pitfalls/mindsets/findings/questions/synthesis
├── raw/                   # IMMUTABLE 原始來源，append-only
├── drafts/<REQUEST_ID>/   # 原子 staging，成功後清空
├── derived/                # 全域聚合索引，由 kb_reindex.py 唯一重建
└── archive/                # 主動清理移走的內容（保留 supersede chain）
```

## 種子策略

`seed_strategy: empty` — 本專案沒有 `.kiro/steering/`、沒有 `.kiro/specs/`；設計文件 `docs/DESIGN.md` 本身已標記為不可實作。首批知識改為在實作階段由 spike 驗證腳本與原始碼直接產出的 8 則候選（third-party 函式庫怪癖、平台限制、外部服務行為），每則皆先過 Gate 0 code-derivability 三問後才寫入。

## 如何使用

- 讀取一律走 `derived/scripts/kb_search.py`（或由 manager `op=search` / `op=jit-inject` 代為執行）
- 寫入一律 `Agent(kirokb-kb-manager, op=..., payload={...})`
- `op=lint` 檢查格式與一致性；`op=kb-status` 看健康度儀表板
