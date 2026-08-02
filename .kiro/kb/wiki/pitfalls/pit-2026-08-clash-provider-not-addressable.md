---
schema_version: 1
id: pit-2026-08-clash-provider-not-addressable
title: "mihomo 經 proxy-providers 載入的節點無法經 controller API 定址"
page_type: pitfalls
domain: proxy
tags: [mihomo, clash, proxy-providers, controller-api, delay, subscription]
summary: "provider 消化 56 個節點都正常，但 /proxies 只回 group，每節點 delay 全部 404"
scope: proxy
scope_secondary: null
applies_to: "src/proxy/subscription.ts"
trigger_keywords: [proxy-providers, clash api, /proxies, delay, Resource not found, 節點延遲]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/proxy/subscription.ts
  - type: implementation
    ref: src/proxy/mihomo.ts
  - type: commit
    ref: 14bbbde feat(proxy) subscriptions, per-target node testing, and af's own mihomo
confidence: 0.95
review_status: confirmed
reality: implemented
evidence:
  - kind: path
    target: "src/proxy/subscription.ts"
  - kind: grep
    target: "/proxies/"
    path: "src/proxy/mihomo.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 1
last_recurred: "2026-07-31"
severity: MAJOR
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_phase_enter:DESIGN]
  task_keywords: [mihomo, clash, subscription, provider, node, delay, 節點]
  domain_match: proxy
  entity_match: [parseClashYaml, buildConfig]
---

**坑**: 把訂閱 URL 交給 mihomo 的 `proxy-providers`，節點會被正確載入並可用於路由——但**每一個節點都無法經 controller API 定址**，於是所有以節點為單位的操作全部做不到。

**症狀**: provider 顯示消化了 56 個節點、流量也走得通，但 `GET /proxies` 只回 group 與內建項（`DIRECT`/`REJECT`），逐節點的 `GET /proxies/{name}/delay` 對**每一個**都回 `Resource not found`。

**原因**: provider 載入的節點在 controller 的命名空間裡不是頂層 proxy。它們存在於 provider 內部，只有 group 是對外可見的實體。

**解法**: af 自己解析訂閱，把節點 **inline** 寫進設定的 `proxies` 陣列。改成這樣之後 56 個全部可定址。

`buildConfig` 把 `proxies` 原樣傳給 mihomo，且**只讀 `name` 這一個欄位**——所以 af 不需要理解協定本身。實測一份 462 KB 的真實 clash 設定：141 個 `anytls` 節點，af 沒有這個協定的 parser 也不需要有。因此 `ProxyNode.type` 是**開放字串**：封閉 union 會拒絕掉那些其實已經能用的協定。

訂閱也可能整份就是 clash/mihomo YAML，而不是 base64 的 `ss://` 清單——兩種都要能吃。

**預防**:

- 選用「把清單交給依賴管理」的方案之前，先確認**你要用的那個 API 面**在那條路徑下仍然可用。這裡消化正常、路由正常，只有**可定址性**沒了，而那正是整個功能所在。
- 對第三方設定物件，只讀你真正需要的欄位、其餘原樣轉交。這讓未知協定自動可用，而不是每出一個新協定就要改 union。
- 節點重名要改名而非丟棄——真實訂閱裡有兩個都叫「Hong Kong」的節點，mihomo 對重複名稱直接拒絕啟動。

相關決策：[[dec-2026-08-own-proxy-kernel]]。
