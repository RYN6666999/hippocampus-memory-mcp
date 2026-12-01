/**
 * Write Gate: enforces A-MEM / GBrain graph invariants before any page upsert.
 * Pure validation logic is decoupled from DB execution for fast unit testing.
 */
import { SQL } from "bun";

export const ALLOWED_TYPES = new Set([
  "concept",
  "person",
  "project",
  "media",
  "spec",
  "log",
]);

export interface UpsertInput {
  slug: string;
  title: string;
  type: string;
  content: string;
  belongs_to: string;
  related_to: string[];
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  normalizedRelatedTo: string[];
}

export function validateUpsertShape(input: UpsertInput): ValidationResult {
  const errors: string[] = [];

  const slug = (input.slug || "").trim();
  if (!slug || !slug.includes("/")) {
    errors.push("slug 必須包含門牌前綴（例如 wiki/concepts/xxx），禁止寫入根目錄");
  }
  if (slug.startsWith("test/") || slug.startsWith("wiki/probe/")) {
    errors.push("禁止寫入 test/ 或 wiki/probe/ 測試空間");
  }
  if (!input.title?.trim()) {
    errors.push("title 不可為空");
  }
  if (!ALLOWED_TYPES.has(input.type)) {
    errors.push(`type 必須為 ${[...ALLOWED_TYPES].join(", ")} 之一`);
  }
  if (!input.content?.trim()) {
    errors.push("content 不可為空");
  }

  const belongsTo = (input.belongs_to || "").trim();
  if (!belongsTo.startsWith("atlas/")) {
    errors.push("belongs_to 必須指向 atlas/<界>/<門> 節點");
  }

  const dedupedRelated = [
    ...new Set((input.related_to || []).map((s) => s.trim()).filter((s) => s && s !== slug)),
  ];
  if (dedupedRelated.length < 2) {
    errors.push("related_to 至少需要 2 個不重複且非自身之目標 slug（A-MEM 雙向突觸鐵律）");
  }

  return {
    ok: errors.length === 0,
    errors,
    normalizedRelatedTo: dedupedRelated,
  };
}

export async function executeGuardedUpsert(db: SQL, input: UpsertInput) {
  const shape = validateUpsertShape(input);
  if (!shape.ok) {
    return { ok: false as const, code: "WRITE_GATE_REJECTED", errors: shape.errors };
  }

  const targetsToCheck = [input.belongs_to.trim(), ...shape.normalizedRelatedTo];
  const pgTargets = `{${targetsToCheck.map((s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;

  const existingRows = await db`
    SELECT id, slug FROM pages WHERE slug = ANY(${pgTargets}::text[])
  `;
  const idBySlug = new Map<string, number>();
  for (const r of existingRows) {
    idBySlug.set(r.slug, Number(r.id));
  }

  const missing = targetsToCheck.filter((s) => !idBySlug.has(s));
  if (missing.length > 0) {
    return {
      ok: false as const,
      code: "WRITE_GATE_REJECTED",
      errors: [`以下目標 slug 不存在於腦庫中：${missing.join(", ")}`],
    };
  }

  const slug = input.slug.trim();
  const title = input.title.trim();
  const body = input.content.trim();
  const type = input.type;
  const domainParts = input.belongs_to.trim().split("/");
  const domainSlug = domainParts.length >= 2 ? `${domainParts[0]}/${domainParts[1]}` : input.belongs_to.trim();
  const l0Abstract = body
    .replace(/^#+\s+.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

  // Upsert page with search_vector kept in sync for GIN idx_pages_search
  const [pageRow] = await db`
    INSERT INTO pages (slug, title, type, compiled_truth, search_vector, updated_at)
    VALUES (
      ${slug},
      ${title},
      ${type},
      ${body},
      to_tsvector('simple', ${title} || ' ' || ${body}),
      NOW()
    )
    ON CONFLICT (slug) DO UPDATE
      SET title = EXCLUDED.title,
          type = EXCLUDED.type,
          compiled_truth = EXCLUDED.compiled_truth,
          search_vector = EXCLUDED.search_vector,
          updated_at = NOW()
    RETURNING id
  `;
  const pageId = Number(pageRow.id);

  // Ensure gb_page_meta exists so hit_count, l0_abstract, and domain_slug stay in sync
  await db`
    INSERT INTO gb_page_meta (page_id, confidence, domain_slug, l0_abstract, hit_count)
    VALUES (${pageId}, 'yellow', ${domainSlug}, ${l0Abstract}, 0)
    ON CONFLICT (page_id) DO UPDATE
      SET domain_slug = EXCLUDED.domain_slug,
          l0_abstract = CASE WHEN COALESCE(gb_page_meta.l0_abstract, '') = '' THEN EXCLUDED.l0_abstract ELSE gb_page_meta.l0_abstract END
  `;

  // Ensure belongs_to + bidirectional related_to links, counting only newly inserted edges
  const hubId = idBySlug.get(input.belongs_to.trim())!;
  let linksCreated = 0;

  const belongsInserted = await db`
    INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
    VALUES (${pageId}, ${hubId}, 'belongs_to', 'mcp-write-gate')
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  linksCreated += belongsInserted.length;

  for (const relSlug of shape.normalizedRelatedTo) {
    const targetId = idBySlug.get(relSlug)!;
    const relInserted = await db`
      INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      VALUES (${pageId}, ${targetId}, 'related_to', 'mcp-write-gate'),
             (${targetId}, ${pageId}, 'related_to', 'mcp-write-gate')
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    linksCreated += relInserted.length;
  }

  return {
    ok: true as const,
    slug,
    pageId,
    linksCreated,
  };
}
