import { describe, expect, test } from "bun:test";
import { tokenizeQuery } from "../src/core/tokenizer";
import { escapeLike } from "../src/core/recall";

describe("tokenizeQuery", () => {
  test("preserves tail keywords in long Chinese sentences by splitting on stop-particles", () => {
    const terms = tokenizeQuery("我想找台灣房產行情投報率MCP的實作紀錄");
    expect(terms).toContain("MCP");
    expect(terms.some((t) => t.includes("實作"))).toBe(true);
    expect(terms.some((t) => t.includes("房產"))).toBe(true);
  });

  test("filters stop-words and deduplicates case-insensitively", () => {
    const terms = tokenizeQuery("請問 mcp MCP 如何 怎麼");
    expect(terms).toEqual(["mcp"]);
  });

  test("returns empty array for empty or whitespace queries", () => {
    expect(tokenizeQuery("   ")).toEqual([]);
  });

  test("escapeLike escapes %, _, and backslash literals", () => {
    expect(escapeLike("100% _test_ \\path")).toBe("100\\% \\_test\\_ \\\\path");
  });
});
