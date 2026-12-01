/**
 * Sleep-Time Consolidation Engine (Zero-LLM, Zero-Silent-Mutation)
 * 1. Scans yellow pages via pgvector HNSW (chunk_index = 0) to detect high-similarity overlap pairs.
 * 2. Identifies high-hit, conflict-free yellow pages ready for promotion to green.
 * 3. Defaults to dryRun: true. With --apply, ONLY enqueues merge pairs into gb_canary_queue.
 */
import { SQL } from "bun";

export interface ConsolidateOptions {
  dryRun?: boolean;
  minSim?: number;
  minHits?: number;
  limit?: number;
}

export interface RawPairRow {
  idA: number;
  slugA: string;
  titleA: string;
  updatedAtA: string;
  hitCountA: number;
  idB: number;
  slugB: string;
  titleB: string;
  updatedAtB: string;
  hitCountB: number;
  similarity: number;
}

export interface MergeCandidate {
  newerPageId: number;
  newerSlug: string;
  olderPageId: number;
  olderSlug: string;
  similarity: number;
  reason: string;
}

export interface PromotionCandidate {
  pageId: number;
  slug: string;
  title: string;
  hitCount: number;
  domainSlug: string | null;
}

export interface ConsolidateResult {
  dryRun: boolean;
  elapsedMs: number;
  scannedYellowCount: number;
  mergeCandidates: MergeCandidate[];
  promotionCandidates: PromotionCandidate[];
  enqueuedCount: number;
}

/** Pure deduplication and chronological ordering for merge candidate pairs. */
export function normalizeMergePairs(rows: RawPairRow[], minSim: number, limit: number): MergeCandidate[] {
  const seen = new Set<string>();
  const out: MergeCandidate[] = [];

  for (const r of rows) {
    if (r.idA === r.idB || r.similarity < minSim) continue;
    const minId = Math.min(r.idA, r.idB);
    const maxId = Math.max(r.idA, r.idB);
    const key = `${minId}:${maxId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rawTA = new Date(r.updatedAtA).getTime();
    const rawTB = new Date(r.updatedAtB).getTime();
    const tA = Number.isFinite(rawTA) ? rawTA : 0;
    const tB = Number.isFinite(rawTB) ? rawTB : 0;
    const aIsNewer = tA > tB || (tA === tB && r.idA > r.idB);

    const newerPageId = aIsNewer ? r.idA : r.idB;
    const newerSlug = aIsNewer ? r.slugA : r.slugB;
    const olderPageId = aIsNewer ? r.idB : r.idA;
    const olderSlug = aIsNewer ? r.slugB : r.slugA;

    out.push({
      newerPageId,
      newerSlug,
      olderPageId,
      olderSlug,
      similarity: Number(r.similarity.toFixed(4)),
      reason: `[sleep-consolidate] cos=${r.similarity.toFixed(3)} | hits=${r.hitCountA}/${r.hitCountB}`,
    });

    if (out.length >= limit) break;
  }

  return out;
}

/** Pure filter for conflict-free yellow -> green promotion candidates. */
export function filterPromotionCandidates(
  rows: PromotionCandidate[],
  minHits: number,
  conflictedPageIds: Set<number>,
  limit: number
): PromotionCandidate[] {
  return rows
    .filter((r) => r.hitCount >= minHits && !conflictedPageIds.has(r.pageId))
    .slice(0, limit);
}

export async function runSleepConsolidation(
  db: SQL,
  options: ConsolidateOptions = {}
): Promise<ConsolidateResult> {
  const t0 = Date.now();
  const dryRun = options.dryRun ?? true;
  const minSim = Math.min(0.99, Math.max(0.5, options.minSim ?? 0.80));
  const minHits = Math.max(1, Math.trunc(options.minHits ?? 3));
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 25)));

  const maxDist = 1 - minSim;

  // Run count, HNSW candidate scan (sampling top recent/active yellow anchors), and high-hit yellow scan in parallel
  const [countRows, pairRows, promoRows] = await Promise.all([
    db`
      SELECT COUNT(*)::int AS cnt
      FROM pages p
      LEFT JOIN gb_page_meta m ON m.page_id = p.id
      WHERE p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
        AND COALESCE(m.confidence, 'yellow') = 'yellow'
    `,
    db`
      WITH yellow_anchors AS (
        SELECT p.id, p.slug, p.title, p.updated_at, COALESCE(m.hit_count, 0) AS hit_count, cc.embedding
        FROM pages p
        LEFT JOIN gb_page_meta m ON m.page_id = p.id
        JOIN content_chunks cc ON cc.page_id = p.id AND cc.chunk_index = 0
        WHERE p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
          AND COALESCE(m.confidence, 'yellow') = 'yellow'
          AND cc.embedding IS NOT NULL
        ORDER BY COALESCE(m.hit_count, 0) DESC, p.updated_at DESC
        LIMIT 80
      )
      SELECT
        a.id AS id_a, a.slug AS slug_a, a.title AS title_a, a.updated_at AS updated_a, a.hit_count AS hit_a,
        b.id AS id_b, b.slug AS slug_b, b.title AS title_b, b.updated_at AS updated_b, COALESCE(mb.hit_count, 0) AS hit_b,
        (1 - (a.embedding <=> ccb.embedding))::float8 AS sim
      FROM yellow_anchors a
      JOIN LATERAL (
        SELECT cc2.page_id, cc2.embedding
        FROM content_chunks cc2
        WHERE cc2.chunk_index = 0 AND cc2.embedding IS NOT NULL
          AND cc2.page_id <> a.id
          AND (a.embedding <=> cc2.embedding) <= ${maxDist}
        ORDER BY a.embedding <=> cc2.embedding
        LIMIT 3
      ) ccb ON TRUE
      JOIN pages b ON b.id = ccb.page_id
      LEFT JOIN gb_page_meta mb ON mb.page_id = b.id
      WHERE b.slug NOT LIKE 'atlas/%' AND b.slug NOT LIKE 'gbrain/%'
        AND COALESCE(mb.confidence, 'yellow') <> 'red'
        AND NOT EXISTS (
          SELECT 1 FROM gb_canary_queue q
          WHERE (q.newer_page_id = a.id AND q.older_page_id = b.id)
             OR (q.newer_page_id = b.id AND q.older_page_id = a.id)
        )
      ORDER BY sim DESC
      LIMIT ${limit * 3}
    `,
    db`
      SELECT p.id AS page_id, p.slug, p.title, COALESCE(m.hit_count, 0)::int AS hit_count, m.domain_slug
      FROM pages p
      JOIN gb_page_meta m ON m.page_id = p.id
      WHERE p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
        AND m.confidence = 'yellow'
        AND m.hit_count >= ${minHits}
        AND NOT EXISTS (
          SELECT 1 FROM gb_canary_queue q
          WHERE q.status = 'pending' AND (q.newer_page_id = p.id OR q.older_page_id = p.id)
        )
      ORDER BY m.hit_count DESC, p.updated_at DESC
      LIMIT ${limit * 2}
    `,
  ]);

  const scannedYellowCount = Number(countRows[0]?.cnt ?? 0);

  const mappedPairs: RawPairRow[] = pairRows.map((r: any) => ({
    idA: Number(r.id_a),
    slugA: r.slug_a,
    titleA: r.title_a || r.slug_a,
    updatedAtA: String(r.updated_a),
    hitCountA: Number(r.hit_a || 0),
    idB: Number(r.id_b),
    slugB: r.slug_b,
    titleB: r.title_b || r.slug_b,
    updatedAtB: String(r.updated_b),
    hitCountB: Number(r.hit_b || 0),
    similarity: Number(r.sim),
  }));

  const mergeCandidates = normalizeMergePairs(mappedPairs, minSim, limit);

  const conflictedIds = new Set<number>();
  for (const m of mergeCandidates) {
    conflictedIds.add(m.newerPageId);
    conflictedIds.add(m.olderPageId);
  }

  const promotionCandidates = filterPromotionCandidates(
    promoRows.map((r: any) => ({
      pageId: Number(r.page_id),
      slug: r.slug,
      title: r.title || r.slug,
      hitCount: Number(r.hit_count || 0),
      domainSlug: r.domain_slug || null,
    })),
    minHits,
    conflictedIds,
    limit
  );

  let enqueuedCount = 0;
  if (!dryRun && mergeCandidates.length > 0) {
    for (const c of mergeCandidates) {
      const inserted = await db`
        INSERT INTO gb_canary_queue (newer_page_id, older_page_id, similarity, reason, status)
        VALUES (${c.newerPageId}, ${c.olderPageId}, ${c.similarity}, ${c.reason}, 'pending')
        ON CONFLICT (newer_page_id, older_page_id) DO NOTHING
        RETURNING id
      `;
      if (inserted.length > 0) enqueuedCount += 1;
    }
  }

  return {
    dryRun,
    elapsedMs: Date.now() - t0,
    scannedYellowCount,
    mergeCandidates,
    promotionCandidates,
    enqueuedCount,
  };
}
