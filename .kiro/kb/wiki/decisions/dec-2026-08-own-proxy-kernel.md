---
schema_version: 1
id: dec-2026-08-own-proxy-kernel
title: "af 跑自己的 mihomo 實例，永遠不寫共用的 proxy controller"
page_type: decisions
domain: proxy
tags: [proxy, mihomo, clash, controller, port, isolation, daemon]
summary: "節點切換必須只影響 af；共用 controller 上切換會改動使用者整台機器的流量"
scope: proxy
scope_secondary: architecture
applies_to: "src/proxy/mihomo.ts"
trigger_keywords: [mihomo, clash, controller, 7890, 7897, proxy port, 代理核心]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/proxy/mihomo.ts
  - type: commit
    ref: 14bbbde feat(proxy) subscriptions, per-target node testing, and af's own mihomo
confidence: 0.95
review_status: confirmed
status: accepted
reality: implemented
evidence:
  - kind: path
    target: "src/proxy/mihomo.ts"
  - kind: grep
    target: "AF_MIXED_PORT|AF_CONTROLLER_PORT"
    path: "src/proxy/mihomo.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_phase_enter:DESIGN]
  task_keywords: [proxy, mihomo, clash, node, exit, controller, 代理]
  domain_match: proxy
  entity_match: [AF_MIXED_PORT, AF_CONTROLLER_PORT, startKernel]
decision: "af 啟動並管理自己的 mihomo 實例（mixed 7897 / controller 9097），以 detached 方式常駐；不對任何既有的共用 controller 發出寫入。"
alternatives_rejected:
  - "接管使用者已在跑的 clash/mihomo controller — 切換節點會改動整台機器的流量"
  - "綁定慣用的 7890 — 這台機器上已被 Clash Verge 佔用，實測會撞埠"
  - "把訂閱 URL 交給 mihomo 的 proxy-providers — 那樣進來的節點無法經 controller API 定址"
consequences:
  - "多一個常駐 process 與一份生成設定（內含每節點憑證，須隨 cache set-path --move 一起搬）"
  - "af proxy stop 必須以 PORT 比對而非 image 名，否則會殺掉使用者自己的客戶端"
revisit_when: "mihomo 提供每-client 隔離的 selection API，或 af 不再需要每節點延遲量測"
related_pages: [pit-2026-08-clash-provider-not-addressable]
---

**決策**: af 啟動並管理**自己的** mihomo 實例（mixed `7897` / controller `9097`），detached 常駐；對任何既有的共用 controller **只讀不寫**。

**適用**: WHEN af 需要選擇出口節點、量測每節點對特定目標的可達性，或路由自己的請求。

**否決方案**:

- **接管使用者已在跑的 controller** — 「af 不得寫入共用 proxy controller」這條既有規則是對的，而它正是**需要獨立實例的理由**：在那上面切換節點會改動整台機器的流量，不只是 af 的。
- **綁 7890** — 實測這台機器上已經有一個 Clash Verge 在跑，會直接撞埠。
- **把訂閱 URL 丟給 mihomo 的 `proxy-providers`** — provider 消化得很好（56 個節點），但那樣進來的節點**無法經 controller API 定址**：`/proxies` 只回 group 與內建項，每節點的 delay endpoint 對它們全部回 `Resource not found`。而那個 endpoint 就是整個功能本身。改成 af 自己 inline 解析後，56 個全部可定址。詳見 [[pit-2026-08-clash-provider-not-addressable]]。

**後果**:

- 多一個常駐 process。**必須 detached**：`detached:false` 時 controller 只在 `af` 存活期間回應，`af` 一退出就死——`af proxy use` 回報成功，下一條指令在 mixed port 上找不到任何東西。一個只在單次 CLI 呼叫期間存在的 proxy 沒有用。
- 一份生成的設定檔，內含**每個節點的憑證**。所以 `af cache set-path --move` 必須連 `mihomo/` 一起搬，否則使用者以為騰空的路徑上還留著它。
- `af proxy stop` 以 **PORT** 比對而非 image 名，才不會殺掉使用者自己的客戶端。
- 節點重名要**改名而非丟棄**：真實訂閱裡有兩個都叫「Hong Kong」的節點，而 mihomo 對重複名稱的設定直接拒絕啟動。

**重審條件**: IF mihomo 提供 per-client 隔離的 selection API（切換只影響呼叫者），或 af 不再需要每節點延遲量測 — 那時共用 controller 的唯讀使用就足夠了。
