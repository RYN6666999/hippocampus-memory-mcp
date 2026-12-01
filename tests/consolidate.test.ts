import { describe, expect, test } from "bun:test";
import { filterPromotionCandidates, normalizeMergePairs } from "../src/core/consolidate";

describe("Sleep-Time Consolidation pure logic", () => {
  test("normalizeMergePairs deduplicates symmetric pairs and picks newer page by updatedAt", () => {
    const pairs = normalizeMergePairs(
      [
        {
          idA: 10,
          slugA: "notes/old-draft",
          titleA: "Old",
          updatedAtA: "2026-10-01T00:00:00Z",
          hitCountA: 1,
          idB: 25,
          slugB: "notes/new-draft",
          titleB: "New",
          updatedAtB: "2026-11-28T00:00:00Z",
          hitCountB: 4,
          similarity: 0.88,
        },
        {
          idA: 25,
          slugA: "notes/new-draft",
          titleA: "New",
          updatedAtA: "2026-11-28T00:00:00Z",
          hitCountA: 4,
          idB: 10,
          slugB: "notes/old-draft",
          titleB: "Old",
          updatedAtB: "2026-10-01T00:00:00Z",
          hitCountB: 1,
          similarity: 0.88,
        },
      ],
      0.8,
      10
    );

    expect(pairs.length).toBe(1);
    const first = pairs[0]!;
    expect(first.newerPageId).toBe(25);
    expect(first.olderPageId).toBe(10);
    expect(first.reason).toContain("cos=0.880");
  });

  test("normalizeMergePairs handles invalid timestamps safely via ID tie-break", () => {
    const pairs = normalizeMergePairs(
      [
        {
          idA: 5,
          slugA: "notes/a",
          titleA: "A",
          updatedAtA: "invalid-date",
          hitCountA: 1,
          idB: 9,
          slugB: "notes/b",
          titleB: "B",
          updatedAtB: "",
          hitCountB: 1,
          similarity: 0.85,
        },
      ],
      0.8,
      10
    );
    expect(pairs.length).toBe(1);
    expect(pairs[0]?.newerPageId).toBe(9);
  });

  test("filterPromotionCandidates excludes conflicted pages and low-hit pages", () => {
    const promos = filterPromotionCandidates(
      [
        { pageId: 1, slug: "notes/a", title: "A", hitCount: 5, domainSlug: "atlas/ai" },
        { pageId: 2, slug: "notes/b", title: "B", hitCount: 6, domainSlug: "atlas/ai" },
        { pageId: 3, slug: "notes/c", title: "C", hitCount: 2, domainSlug: "atlas/ai" },
      ],
      3,
      new Set([2]),
      10
    );

    expect(promos.map((p) => p.pageId)).toEqual([1]);
  });
});
