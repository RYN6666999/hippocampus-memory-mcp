# Hippocampus Memory MCP — SPEC.md

> Lightweight Spec-Driven Contract (20% OpenSpec): Interface Contracts, Invariants, and Automated Verification.

---

## 1. Interface Contracts (MCP Tools)

### `memory_recall`
- **Input**:
  - `query: string` (non-empty)
  - `limit?: number` (integer `1..20`, default `5`)
  - `full_mode?: boolean` (default `false`; when `true`, includes `excerpt` up to 320 chars)
- **Output**: `RecallResultV4` JSON
  - `pinnedContext`: standing pinned domain rules (`atlas/*` context)
  - `seeds`: top-K matched pages with explicit `confidence` (`green | yellow | red`), `score`, `hitCount`, `l0`
  - `associative`: 1-hop graph neighbors weighted by `ltp_weight * time_decay * confidence_penalty`
  - `macroHubs`: parent `atlas/<domain>/<gate>` hubs and sibling pages
  - `canaryPendingCount`: pending conflict count

### `memory_upsert`
- **Input**:
  - `slug: string` (must include prefix, cannot be root-level or `test/*`)
  - `title: string` (non-empty)
  - `type: "concept" | "person" | "project" | "media" | "spec" | "log"`
  - `content: string` (non-empty markdown body)
  - `belongs_to: string` (target `atlas/<domain>/<gate>` slug)
  - `related_to: string[]` (at least 2 distinct existing target slugs)
- **Output**:
  - `{ ok: true, slug, pageId, linksCreated: number }` on success
  - Structured error (`WRITE_GATE_REJECTED`) with exact violation reasons on failure

### `memory_canary_status`
- **Input**: none
- **Output**: `{ pendingCount: number, items: Array<{ id, newerSlug, olderSlug, reason, createdAt }> }`

### `consolidate` (Sleep-Time Consolidation CLI: `bun run consolidate`)
- **Input**:
  - `--dry-run` (default `true`; must pass `--apply` to enqueue into `gb_canary_queue`)
  - `--min-sim <float>` (default `0.80`)
  - `--min-hits <int>` (default `3`, for `yellow -> green` promotion candidates)
  - `--limit <int>` (default `25`)
- **Output**: `{ dryRun, scannedYellowCount, mergeCandidates, promotionCandidates, enqueuedCount }`

---

## 2. Invariants (Non-Negotiable Rules)

1. **Write Gate Graph Integrity (No Orphan Pages)**:
   - `memory_upsert` MUST reject any write where `belongs_to` is missing or does not exist in `pages` as an `atlas/%` hub.
   - `memory_upsert` MUST reject any write where `related_to` has fewer than 2 distinct valid slugs, or any target slug does not exist in `pages`.
   - `slug` MUST contain `/` (no root-level pages allowed).
2. **Confidence-Relevance Separation**:
   - Retrieval outputs MUST expose `confidence` (`green | yellow | red`) as a distinct field rather than collapsing it into an opaque score.
   - Deprecated (`red`) pages MUST carry `breadcrumb` when present.
3. **Read-Only Eval Determinism**:
   - When `mutateLtp: false`, `runRecallV4` MUST NOT increment `gb_page_meta.hit_count` or `gb_link_weights.weight`.
4. **Sleep-Time Consolidation Safety (Zero Silent Mutation)**:
   - Consolidation MUST default to `dryRun: true`.
   - Even with `--apply`, consolidation MUST NEVER silently delete pages, overwrite `compiled_truth`, or mark pages `red`; it may ONLY enqueue candidate pairs into `gb_canary_queue` (`ON CONFLICT DO NOTHING`) for human sign-off.
5. **Parameterized SQL Only**:
   - All Postgres queries MUST use parameterized bindings; string-interpolated `db.unsafe` SQL is forbidden.

---

## 3. Automated Verification Commands

```bash
# 1. Unit tests (Tokenizer, Write Gate, Consolidation invariants, MCP stdio smoke test)
bun test

# 2. Retrieval benchmark (Hippocampus v3 vs v4 on Golden Eval Set)
bun eval/benchmark.ts

# 3. Sleep-time consolidation dry-run
bun run consolidate --dry-run
```
