---
schema_version: 1
id: pit-2026-08-system-proxy-hijacks-dns
title: "系統級 clash 客戶端的 fake-ip / TUN 會挾持每個 process 的 DNS 與出口"
page_type: pitfalls
domain: proxy
tags: [fake-ip, tun, dns, clash-verge, environment, egress, 198.18]
summary: "OS 回 198.18.0.206、af 自解得 155.254.102.213；兩國節點量到同一個出口位址"
scope: proxy
scope_secondary: diagnosis
applies_to: "src/proxy/mihomo.ts"
trigger_keywords: [fake-ip, TUN, 198.18, clash verge, DNS, egress, 出口, 節點選擇無效]
created_at: "2026-08-02T00:00:00Z"
updated_at: "2026-08-02T00:00:00Z"
author: kirokb-backfill
sources:
  - type: implementation
    ref: src/proxy/mihomo.ts
  - type: commit
    ref: 8f39610 feat(proxy) clash YAML subscriptions, own DoH resolver, fail-closed redaction
  - type: commit
    ref: b5a800c docs bring the user-facing guides back in line with the code
confidence: 0.9
review_status: confirmed
reality: implemented
evidence:
  - kind: grep
    target: "dns-query"
    path: "src/proxy/mihomo.ts"
  - kind: path
    target: "src/proxy/mihomo.ts"
valid_until: null
superseded_by: null
supersedes: []
superseded_reason: null
recurrence_count: 2
last_recurred: "2026-08-02"
severity: MAJOR
reuse_count: 0
citation_count: 0
last_referenced_at: "2026-08-02T00:00:00Z"
last_validated_at: "2026-08-02T00:00:00Z"
when_to_trigger:
  events: [on_task_start, on_review_finds_issue]
  task_keywords: [proxy, node, egress, dns, resolve, 代理, 出口, 連不上]
  domain_match: proxy
  entity_match: [nameserver, proxy-server-nameserver]
---

**坑**: 機器上另有一個系統級 clash 客戶端（Clash Verge 之類）開著 fake-ip 或 TUN 時，它挾持的是**整台機器每個 process** 的 DNS 與路由——包含 af 自己的 kernel。af 的節點選擇因此可能完全不產生效果，而所有徵狀看起來都像 af 的 bug。

**症狀**（兩項皆為實測）:

1. 節點主機名經作業系統解析落在 `198.18.0.0/15`——那是 fake-ip 保留段，只有那個客戶端路由得了。同一個主機名 af 自解得到真實位址：**OS 回 `198.18.0.206`，af 的 DoH 回 `155.254.102.213`**。
2. 選了兩個**不同國家**的節點，出口位址量到是同一個。節點選擇對這台機器上的實際流量沒有影響。

**原因**: fake-ip 的用意就是攔截 DNS 讓客戶端決定路由。它沒有辦法區分「使用者的瀏覽器」和「另一個也想自己決定出口的 proxy kernel」——後者拿到的是一個只有前者能解讀的位址。

**解法**:

- af 的 kernel **自己解析節點主機名**，走 DoH 到 IP literal，不問作業系統：
  `nameserver: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query']`，`enhanced-mode: normal`，`respect-rules: false`。DoH 端點寫成 **IP 字面值**，否則解析 resolver 本身又會落回同一個陷阱。
- 這解得掉 DNS，**解不掉 TUN**。TUN 在路由層接管，af 的請求仍然會被吃走。那一步只有使用者能做：關掉或設定繞過。

**★ 界線（這裡曾經歸咎錯層）**: 本 session 一度把「某供應商的節點全部連不上」歸因於 fake-ip。實測推翻了它——**兩家供應商的節點主機名都解析成 fake IP**，其中一家的節點正常運作。fake-ip 因此不能解釋兩者的差異。已知成立的只有上面兩條量測；「節點為何不通」在這台機器上**仍未查明**。參見 [[pit-2026-08-one-impl-not-the-format]]，同一種歸咎錯層的失誤。

**預防**:

- 判定 af 的 proxy 有問題之前，先問**這台機器上還有沒有別的 proxy 客戶端在跑**。這不是罕見設定，是使用訂閱的人的常態。
- 節點可達性要以**出口位址**驗證（打一個回傳來源 IP 的端點），不要用「連線成功」代替——TUN 之下每個節點都會「連線成功」。
- 這一條寫進了 `docs/USER-GUIDE.md`：不是 af 失敗，是環境使 af 的選擇失效，而使用者需要知道怎麼分辨。
