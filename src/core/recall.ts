/**
 * Hippocampus v4 Recall Engine
 * - Parameterized SQL (no string-interpolated db.unsafe)
 * - Fast indexed seed discovery (title/slug/aliases/l0 + tsvector GIN, fallback to compiled_truth only if needed)
 * - Batched macroHubs & parallelized queries (eliminates N+1 roundtrips)
 * - Optional read-only mode (mutateLtp: false) for deterministic evals
 */
import { SQL } from "bun";
import { tokenizeQuery } from "./tokenizer";

export interface RecallOptions {
  limit?: number;
  fullMode?: boolean;
  mutateLtp?: boolean;
}

export interface RecallResultV4 {
  query: string;
  elapsedMs: number;
  canaryPendingCount: number;
  termsUsed: string[];
  pinnedContext: Array<{
    id: number;
    slug: string;
    title: string;
    domainSlug: string | null;
    l0: string;
  }>;
  seeds: Array<{
    id: number;
    slug: string;
    title: string;
    type: string;
    confidence: "green" | "yellow" | "red";
    score: number;
    hitCount: number;
    hubSlug: string | null;
    l0: string;
    excerpt?: string;
    breadcrumb?: string;
  }>;
  associative: Array<{
    id: number;
    slug: string;
    title: string;
    type: string;
    confidence: "green" | "yellow" | "red";
    resonance: number;
    via: string[];
    l0: string;
    breadcrumb?: string;
  }>;
  macroHubs: Array<{
    hubSlug: string;
    hubTitle: string;
    domainSlug: string | null;
    hitCount: number;
    siblings: Array<{ slug: string; title: string }>;
  }>;
}

function cleanExcerpt(body: string, maxLen = 240): string {
  return (body || "")
    .replace(/^#+\s+.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Escape LIKE/ILIKE wildcard characters (%, _, \) so user input matches literally. */
export function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/** Format a JS string[] into a valid Postgres text[] literal safely. */
function pgTextArray(arr: string[]): string {
  const escaped = arr.map((s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  return `{${escaped.join(",")}}`;
}

/** Format a JS number[] into a valid Postgres int[] literal safely. */
function pgIntArray(arr: number[]): string {
  return `{${arr.map((n) => Math.trunc(n)).join(",")}}`;
}

export async function runRecallV4(
  db: SQL,
  query: string,
  options: RecallOptions = {}
): Promise<RecallResultV4> {
  const t0 = Date.now();
  const q = query.trim();
  const limit = options.limit ?? 5;
  const fullMode = options.fullMode ?? false;
  const mutateLtp = options.mutateLtp ?? true;

  if (!q) {
    return {
      query: q,
      elapsedMs: 0,
      canaryPendingCount: 0,
      termsUsed: [],
      pinnedContext: [],
      seeds: [],
      associative: [],
      macroHubs: [],
    };
  }

  const terms = tokenizeQuery(q, 12);
  const likePatterns = terms.map((t) => `%${escapeLike(t)}%`);
  const likePatternsPg = pgTextArray(likePatterns);
  // Build OR-ed tsquery from sanitized alphanumeric/CJK tokens to hit GIN index idx_pages_search
  const tsOrQuery = terms
    .map((t) => t.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, ""))
    .filter((t) => t.length >= 2)
    .join(" | ");
  const seedScoreMap = new Map<string, number>();

  // Parallel: fast metadata/title/tsvector seed query + canary count
  const [lexRows, canaryRows] = await Promise.all([
    terms.length > 0
      ? db`
          WITH matched AS (
            SELECT
              p.id,
              p.slug,
              p.updated_at,
              COALESCE(m.confidence, 'yellow') AS conf,
              COALESCE(m.hit_count, 0) AS hit_count,
              (
                SELECT COALESCE(SUM(
                  CASE
                    WHEN p.title ILIKE pat THEN 1.25
                    WHEN COALESCE(m.aliases, '') ILIKE pat THEN 0.95
                    WHEN p.slug ILIKE pat THEN 0.90
                    WHEN COALESCE(m.l0_abstract, '') ILIKE pat THEN 0.65
                    ELSE 0
                  END
                ), 0)
                FROM unnest(${likePatternsPg}::text[]) AS pat
              )
              + (CASE WHEN ${tsOrQuery} <> '' AND p.search_vector @@ to_tsquery('simple', ${tsOrQuery})
                  THEN 0.55 + LEAST(2.5, ts_rank_cd(p.search_vector, to_tsquery('simple', ${tsOrQuery})) * 4.0)
                  ELSE 0 END) AS raw_score
            FROM pages p
            LEFT JOIN gb_page_meta m ON m.page_id = p.id
            WHERE p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
              AND (
                p.title ILIKE ANY(${likePatternsPg}::text[])
                OR COALESCE(m.aliases, '') ILIKE ANY(${likePatternsPg}::text[])
                OR p.slug ILIKE ANY(${likePatternsPg}::text[])
                OR COALESCE(m.l0_abstract, '') ILIKE ANY(${likePatternsPg}::text[])
                OR (${tsOrQuery} <> '' AND p.search_vector @@ to_tsquery('simple', ${tsOrQuery}))
              )
          )
          SELECT
            id, slug, conf,
            (
              raw_score
              * (CASE WHEN conf = 'red' THEN 0.35 ELSE 1.0 END)
              + LEAST(0.35, LN(1 + hit_count) * 0.12)
              + (CASE WHEN updated_at >= NOW() - INTERVAL '180 days' THEN 0.12 ELSE 0.0 END)
            ) AS lscore
          FROM matched
          WHERE raw_score > 0
          ORDER BY lscore DESC, updated_at DESC
          LIMIT 8
        `
      : Promise.resolve([] as any[]),
    db`SELECT COUNT(*)::int AS cnt FROM gb_canary_queue WHERE status = 'pending'`,
  ]);

  const canaryPendingCount = Number(canaryRows[0]?.cnt ?? 0);

  let effectiveLexRows = lexRows;

  // Fallback to compiled_truth scan ONLY if fast index path returned < 2 hits
  if (effectiveLexRows.length < 2 && likePatterns.length > 0) {
    const bodyPatternsPg = pgTextArray(likePatterns.slice(0, 6));
    const bodyRows = await db`
      SELECT
        p.id,
        p.slug,
        COALESCE(m.confidence, 'yellow') AS conf,
        (
          (
            SELECT COALESCE(SUM(CASE WHEN p.compiled_truth ILIKE pat THEN 0.35 ELSE 0 END), 0)
            FROM unnest(${bodyPatternsPg}::text[]) AS pat
          )
          * (CASE WHEN COALESCE(m.confidence, 'yellow') = 'red' THEN 0.35 ELSE 1.0 END)
          + LEAST(0.35, LN(1 + COALESCE(m.hit_count, 0)) * 0.12)
        ) AS lscore
      FROM pages p
      LEFT JOIN gb_page_meta m ON m.page_id = p.id
      WHERE p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
        AND p.compiled_truth ILIKE ANY(${bodyPatternsPg}::text[])
      ORDER BY lscore DESC, p.updated_at DESC
      LIMIT 6
    `;
    effectiveLexRows = [...effectiveLexRows, ...bodyRows];
  }

  for (const r of effectiveLexRows) {
    const prev = seedScoreMap.get(r.slug) || 0;
    seedScoreMap.set(r.slug, Math.max(prev, Number(r.lscore)));
  }

  // Vector PRF expansion from top non-red anchor (using HNSW index)
  const topNonRed = effectiveLexRows.find((r: any) => r.conf !== "red") || effectiveLexRows[0];
  if (topNonRed) {
    const anchorId = Number(topNonRed.id);
    const vecExpanded = await db`
      WITH anchor AS (
        SELECT embedding FROM content_chunks
        WHERE page_id = ${anchorId} AND chunk_index = 0 AND embedding IS NOT NULL
        LIMIT 1
      )
      SELECT p.slug, COALESCE(m.confidence, 'yellow') AS conf,
             ROUND((1 - (cc.embedding <=> anchor.embedding))::numeric, 4) AS sim
      FROM anchor, content_chunks cc
      JOIN pages p ON p.id = cc.page_id
      LEFT JOIN gb_page_meta m ON m.page_id = p.id
      WHERE cc.chunk_index = 0 AND cc.embedding IS NOT NULL
        AND p.id <> ${anchorId}
        AND p.slug NOT LIKE 'atlas/%' AND p.slug NOT LIKE 'gbrain/%'
      ORDER BY cc.embedding <=> anchor.embedding
      LIMIT 6
    `;
    for (const v of vecExpanded) {
      const mult = v.conf === "red" ? 0.4 : 1.8;
      const boost = Number(v.sim) * mult;
      seedScoreMap.set(v.slug, Math.max(seedScoreMap.get(v.slug) || 0, boost));
    }
  }

  const topSlugs = [...seedScoreMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([slug]) => slug);

  if (topSlugs.length === 0) {
    return {
      query: q,
      elapsedMs: Date.now() - t0,
      canaryPendingCount,
      termsUsed: terms,
      pinnedContext: [],
      seeds: [],
      associative: [],
      macroHubs: [],
    };
  }

  // Fetch seed details
  const topSlugsPg = pgTextArray(topSlugs);
  const seedRows = await db`
    SELECT p.id, p.slug, p.title, p.type, COALESCE(p.compiled_truth, '') AS body,
           COALESCE(m.confidence, 'yellow') AS confidence,
           COALESCE(m.l0_abstract, '') AS l0,
           COALESCE(m.hit_count, 0)::int AS hit_count,
           COALESCE(m.domain_slug, '') AS domain_slug,
           COALESCE(m.breadcrumb, '') AS breadcrumb,
           hub.slug AS hub_slug
    FROM pages p
    LEFT JOIN gb_page_meta m ON m.page_id = p.id
    LEFT JOIN links bl ON bl.from_page_id = p.id AND bl.link_type = 'belongs_to'
    LEFT JOIN pages hub ON hub.id = bl.to_page_id AND hub.slug LIKE 'atlas/%'
    WHERE p.slug = ANY(${topSlugsPg}::text[])
  `;

  const seedBySlug = new Map<string, any>();
  for (const r of seedRows) {
    if (!seedBySlug.has(r.slug)) seedBySlug.set(r.slug, r);
  }

  const activeDomains = new Set<string>();
  const seeds = topSlugs
    .map((slug) => seedBySlug.get(slug))
    .filter(Boolean)
    .map((r) => {
      if (r.domain_slug) activeDomains.add(r.domain_slug);
      return {
        id: Number(r.id),
        slug: r.slug,
        title: r.title || r.slug,
        type: r.type,
        confidence: (r.confidence || "yellow") as "green" | "yellow" | "red",
        score: Number((seedScoreMap.get(r.slug) || 0).toFixed(3)),
        hitCount: Number(r.hit_count || 0) + (mutateLtp ? 1 : 0),
        hubSlug: r.hub_slug || null,
        l0: r.l0 || cleanExcerpt(r.body, 80),
        excerpt: fullMode ? cleanExcerpt(r.body, 320) : undefined,
        breadcrumb: r.breadcrumb || undefined,
      };
    });

  const seedIds = seeds.map((s) => s.id);
  const seedIdSet = new Set<number>(seedIds);

  const hubHitCount = new Map<string, number>();
  for (const s of seeds) {
    if (s.hubSlug) hubHitCount.set(s.hubSlug, (hubHitCount.get(s.hubSlug) || 0) + 1);
  }
  const topHubSlugs = [...hubHitCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h]) => h);

  // Parallel: Pinned context + 1-hop associative expansion + Batched Macro Hubs (no N+1!)
  const domainList = [...activeDomains];
  const domainListPg = pgTextArray(domainList);
  const seedIdsPg = pgIntArray(seedIds);
  const topHubSlugsPg = pgTextArray(topHubSlugs);
  const [pinRows, hopRows, hubInfoRows] = await Promise.all([
    domainList.length > 0
      ? db`
          SELECT p.id, p.slug, p.title, m.domain_slug, m.l0_abstract
          FROM gb_page_meta m
          JOIN pages p ON p.id = m.page_id
          WHERE m.is_pinned = TRUE AND m.domain_slug = ANY(${domainListPg}::text[])
          ORDER BY p.id ASC
          LIMIT 4
        `
      : Promise.resolve([] as any[]),
    db`
      SELECT
        l.id AS link_id,
        CASE WHEN l.from_page_id = ANY(${seedIdsPg}::int[]) THEN l.from_page_id ELSE l.to_page_id END AS seed_id,
        CASE WHEN l.from_page_id = ANY(${seedIdsPg}::int[]) THEN l.to_page_id ELSE l.from_page_id END AS nb_id,
        l.link_type,
        l.context,
        COALESCE(lw.weight, 1.0) AS ltp_weight,
        EXTRACT(EPOCH FROM (NOW() - COALESCE(lw.last_activated_at, NOW()))) / 86400.0 AS days_idle,
        nb.slug, nb.title, nb.type, COALESCE(nb.compiled_truth, '') AS body,
        COALESCE(m.confidence, 'yellow') AS confidence,
        COALESCE(m.l0_abstract, '') AS l0,
        COALESCE(m.breadcrumb, '') AS breadcrumb
      FROM links l
      LEFT JOIN gb_link_weights lw ON lw.link_id = l.id
      JOIN pages nb ON nb.id = (CASE WHEN l.from_page_id = ANY(${seedIdsPg}::int[]) THEN l.to_page_id ELSE l.from_page_id END)
      LEFT JOIN gb_page_meta m ON m.page_id = nb.id
      WHERE (l.from_page_id = ANY(${seedIdsPg}::int[]) OR l.to_page_id = ANY(${seedIdsPg}::int[]))
        AND nb.slug NOT LIKE 'atlas/%'
    `,
    topHubSlugs.length > 0
      ? db`
          SELECT h.id, h.slug, h.title, parent.slug AS domain_slug
          FROM pages h
          LEFT JOIN links pl ON pl.from_page_id = h.id AND pl.link_type = 'belongs_to'
          LEFT JOIN pages parent ON parent.id = pl.to_page_id
          WHERE h.slug = ANY(${topHubSlugsPg}::text[])
        `
      : Promise.resolve([] as any[]),
  ]);

  const pinnedContext = pinRows.map((r: any) => ({
    id: Number(r.id),
    slug: r.slug,
    title: r.title || r.slug,
    domainSlug: r.domain_slug,
    l0: r.l0_abstract || "",
  }));

  const seedSlugById = new Map<number, string>(seeds.map((s) => [s.id, s.slug]));
  const assocMap = new Map<
    number,
    {
      id: number;
      slug: string;
      title: string;
      type: string;
      confidence: "green" | "yellow" | "red";
      resonance: number;
      viaSet: Set<string>;
      l0: string;
      breadcrumb: string;
      linkIds: number[];
    }
  >();

  for (const r of hopRows) {
    const nbId = Number(r.nb_id);
    if (seedIdSet.has(nbId)) continue;
    const cosMatch = String(r.context || "").match(/cos=([0-9.]+)/);
    const baseSim = cosMatch ? Number(cosMatch[1]) : 0.85;
    const decayFactor = Math.max(0.65, Math.pow(0.5, Number(r.days_idle || 0) / 180));
    const confPenalty = r.confidence === "red" ? 0.3 : 1.0;
    const edgeScore = baseSim * Number(r.ltp_weight || 1.0) * decayFactor * confPenalty;
    const viaLabel = `${seedSlugById.get(Number(r.seed_id))} --[${r.link_type || "link"}]-->`;

    if (!assocMap.has(nbId)) {
      assocMap.set(nbId, {
        id: nbId,
        slug: r.slug,
        title: r.title || r.slug,
        type: r.type,
        confidence: (r.confidence || "yellow") as "green" | "yellow" | "red",
        resonance: edgeScore,
        viaSet: new Set([viaLabel]),
        l0: r.l0 || cleanExcerpt(r.body, 80),
        breadcrumb: r.breadcrumb || "",
        linkIds: [Number(r.link_id)],
      });
    } else {
      const cur = assocMap.get(nbId)!;
      cur.resonance += edgeScore * 1.25;
      cur.viaSet.add(viaLabel);
      cur.linkIds.push(Number(r.link_id));
    }
  }

  const topAssocRaw = [...assocMap.values()].sort((a, b) => b.resonance - a.resonance).slice(0, 8);
  const associative = topAssocRaw.map((a) => ({
    id: a.id,
    slug: a.slug,
    title: a.title,
    type: a.type,
    confidence: a.confidence,
    resonance: Number(a.resonance.toFixed(3)),
    via: [...a.viaSet],
    l0: a.l0,
    breadcrumb: a.breadcrumb || undefined,
  }));

  // Batched sibling fetch for all top hubs in 1 query + optional LTP update in parallel
  const hubIds = hubInfoRows.map((h: any) => Number(h.id));
  const hubIdsPg = pgIntArray(hubIds);
  const activatedLinkIds = [...new Set(topAssocRaw.flatMap((a) => a.linkIds))];
  const activatedLinkIdsPg = pgIntArray(activatedLinkIds);

  const [sibRows] = await Promise.all([
    hubIds.length > 0
      ? db`
          SELECT hub_id, slug, title FROM (
            SELECT l.to_page_id AS hub_id, p.slug, p.title,
                   ROW_NUMBER() OVER (PARTITION BY l.to_page_id ORDER BY p.updated_at DESC) AS rn
            FROM links l
            JOIN pages p ON p.id = l.from_page_id
            WHERE l.to_page_id = ANY(${hubIdsPg}::int[])
              AND l.link_type = 'belongs_to'
              AND NOT (p.id = ANY(${seedIdsPg}::int[]))
              AND p.slug NOT LIKE 'atlas/%'
          ) sub
          WHERE rn <= 5
        `
      : Promise.resolve([] as any[]),
    mutateLtp && seedIds.length > 0
      ? db`
          UPDATE gb_page_meta
          SET hit_count = hit_count + 1, last_hit_at = NOW()
          WHERE page_id = ANY(${seedIdsPg}::int[])
        `
      : Promise.resolve(),
    mutateLtp && activatedLinkIds.length > 0
      ? db`
          UPDATE gb_link_weights
          SET weight = LEAST(3.0, weight + 0.08),
              hit_count = hit_count + 1,
              last_activated_at = NOW()
          WHERE link_id = ANY(${activatedLinkIdsPg}::int[])
        `
      : Promise.resolve(),
  ]);

  const sibsByHub = new Map<number, Array<{ slug: string; title: string }>>();
  for (const s of sibRows) {
    const hid = Number(s.hub_id);
    if (!sibsByHub.has(hid)) sibsByHub.set(hid, []);
    sibsByHub.get(hid)!.push({ slug: s.slug, title: s.title || s.slug });
  }

  const macroHubs: RecallResultV4["macroHubs"] = hubInfoRows.map((h: any) => ({
    hubSlug: h.slug,
    hubTitle: h.title || h.slug,
    domainSlug: h.domain_slug || null,
    hitCount: hubHitCount.get(h.slug) || 1,
    siblings: sibsByHub.get(Number(h.id)) || [],
  }));

  return {
    query: q,
    elapsedMs: Date.now() - t0,
    canaryPendingCount,
    termsUsed: terms,
    pinnedContext,
    seeds,
    associative,
    macroHubs,
  };
}
