import { describe, expect, test } from "bun:test";
import { validateUpsertShape } from "../src/core/write-gate";

describe("validateUpsertShape (Write Gate Invariants)", () => {
  test("accepts valid namespaced page with atlas belongs_to and >=2 distinct related_to", () => {
    const res = validateUpsertShape({
      slug: "wiki/concepts/test-rag",
      title: "RAG Architecture",
      type: "concept",
      content: "Details about RAG.",
      belongs_to: "atlas/ai/wiki",
      related_to: ["wiki/projects/synthetic-panel", "wiki/projects/lb-nexus"],
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  test("rejects root-level slug without prefix", () => {
    const res = validateUpsertShape({
      slug: "orphan-page",
      title: "Orphan",
      type: "concept",
      content: "Body",
      belongs_to: "atlas/ai/wiki",
      related_to: ["a/b", "c/d"],
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("門牌前綴"))).toBe(true);
  });

  test("rejects missing atlas/ belongs_to and fewer than 2 distinct related_to", () => {
    const res = validateUpsertShape({
      slug: "wiki/concepts/x",
      title: "X",
      type: "concept",
      content: "Body",
      belongs_to: "notes/not-an-atlas",
      related_to: ["wiki/concepts/x", "wiki/concepts/a", "wiki/concepts/a"],
    });
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(2);
  });
});
