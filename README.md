# Hippocampus Memory MCP

> **Graph-Augmented Long-Term Memory & Write-Gate MCP Server for AI Agents**
> 結合「混合檢索（Lexical + HNSW pgvector）＋ 1-Hop LTP 突觸圖譜擴展 ＋ 信度分離 ＋ 寫入閘門」的標準化 MCP 記憶系統。

---

## Why This Exists (Architecture & Trade-offs)

一般企業或個人知識庫 RAG 系統常見三個失敗模式：
1. **Naive Chunking 丟失脈絡**：單純把文件切塊做向量搜尋，無法進行跨文件多跳聯想，也不知道該筆記屬於哪個領域總綱。
2. **新舊知識互相污染（Context Rot）**：過時筆記與定稿規格混在一起被召回，導致 Agent 照著舊規則執行。
3. **Agent 寫入造成孤島垃圾**：讓 Agent 自由寫入知識庫，久了會長出一堆沒有歸屬門牌、沒有關聯邊的孤兒頁。

**Hippocampus Memory MCP** 用四個工程設計解決上述問題：
- **Pinned + Point + Line + Macro Hub 四層召回**：一次取回領域置頂總綱（Pinned）、高相關種子頁（Seeds）、LTP 權重＋時間半衰期加權的 1-Hop 關聯頁（Associative），以及所屬主題門與同門兄弟頁（Macro Hubs）。
- **信度與相關性分離（Confidence-Relevance Separation）**：每筆記憶明確標記 `green`（定稿）／`yellow`（待驗）／`red`（過時），過時頁自動降權並附帶修訂麵包屑，絕不混進單一黑箱分數。
- **A-MEM Write Gate（協定層寫入守門）**：`memory_upsert` 強制檢查門牌前綴、目標 `atlas/<界>/<門>` 存在性，以及至少 2 條已存在的雙向 `related_to` 突觸，違反不變量直接回傳 `WRITE_GATE_REJECTED`。
- **可量化 Eval 與可觀測效能**：內建 Golden Set Benchmark（`Recall@5`、`MRR@5`、`P50/P95 Latency`）與唯讀評估模式（`mutateLtp: false`）。

```mermaid
flowchart LR
  Agent["AI Agent (Claude / Cursor / Hermes)"] -->|MCP stdio| Server["mcp.ts"]
  Server -->|memory_recall| Recall["Hippocampus v4 Engine"]
  Server -->|memory_upsert| Gate["A-MEM Write Gate"]
  Server -->|memory_canary_status| Canary["Canary Conflict Queue"]
  Recall -->|1. Tokenize + GIN/ILIKE| PG[(Postgres + pgvector)]
  Recall -->|2. HNSW PRF Expansion| PG
  Recall -->|3. 1-Hop LTP + Decay| PG
  Gate -->|Validate Invariants| PG
```

---

## Quick Start

```bash
bun install
bun test          # Run unit tests + MCP stdio smoke test
bun run bench     # Compare v3 vs v4 on Golden Eval Set (requires DATABASE_URL or GBRAIN_CONFIG_PATH)
bun run mcp       # Start MCP stdio server
```

### MCP Client Configuration

```json
{
  "mcpServers": {
    "hippocampus-memory": {
      "command": "bun",
      "args": ["/path/to/hippocampus-memory-mcp/src/server/mcp.ts"],
      "env": {
        "DATABASE_URL": "postgresql://..."
      }
    }
  }
}
```

---

## Offline Graph Bootstrapping (with Graphify)

在實戰環境中，既有知識庫往往已經累積大量「無連結孤兒筆記」（以作者個人腦庫為例，初期 **2,251 頁中有 96%（2,171 頁）為孤兒頁**，純關鍵字搜尋難以發揮作用）。

本系統採用 **Offline Bootstrapping + Online Governance** 的雙層解耦設計，而不將 LLM 抽圖引擎耦合進 MCP Runtime：
1. **離線冷啟動層（Graphify）**：對淨化後的核心筆記（565 頁）執行語意抽圖與社區聚類（產出 `315 nodes / 178 edges / 144 communities`），經 `get_page` 存在性驗證後反寫突觸邊與社區標籤回 PostgreSQL，打通歷史孤島。
2. **線上治理層（Hippocampus v4 MCP）**：保持 **Zero-LLM、單一 PostgreSQL + pgvector 依賴、低延遲**，透過 `A-MEM Write Gate` 從寫入源頭鎖死不變量（防止未來再長出孤兒），並以 `consolidate` 進行無 LLM 睡眠蒸餾。

---

## Benchmark Results (12 Golden Queries, Warm Connection)

| Engine | Recall@5 | MRR@5 | P50 Latency | P95 Latency | Notes |
|---|---:|---:|---:|---:|---|
| Hippocampus v3 (legacy) | 1.000 | 0.903 | 3,915 ms | 4,732 ms | Sequential `compiled_truth` `ILIKE` + N+1 hub queries |
| **Hippocampus v4 (optimized)** | **1.000** | 0.847 | **1,870 ms** | **2,917 ms** | **2.09x faster P50** via GIN `tsvector` + parallelized & batched queries; MCP persistent pool also saves ~1,180 ms cold TLS handshake |

---

## Spec & Invariants

本專案採用輕量 Spec-Driven 契約，所有介面規格、資料庫不變量與自動驗收指令皆定義於 [SPEC.md](./SPEC.md)。
