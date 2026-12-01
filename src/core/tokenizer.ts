/**
 * CJK + ASCII query tokenizer for hybrid lexical/vector memory retrieval.
 * Splits natural Chinese sentences on stop-particles and prioritizes:
 * 1) ASCII identifiers -> 2) short intact CJK phrases (<=4 chars) -> 3) n-grams from long segments.
 */

const STOP_PHRASES = [
  "請問", "告訴我", "幫我找", "幫我", "我想找", "我想問", "我想", "想知道",
  "什麼是", "是什麼", "為什麼", "怎麼樣", "怎麼", "如何", "可以", "有沒有",
  "關於", "有關", "相關", "內容", "頁面", "問題", "覺得", "如果", "沒有",
  "的", "嗎", "呢", "啊", "吧", "了", "和", "與", "跟", "在", "是", "有",
];

const STOP_SET = new Set(STOP_PHRASES);

export function tokenizeQuery(query: string, maxTerms = 12): string[] {
  const q = query.trim();
  if (!q) return [];

  const asciiTokens: string[] = [];
  const shortPhrases: string[] = [];
  const longNgrams: string[] = [];

  // 1. Extract ASCII / identifier tokens (e.g., MCP, taiwan-property-mcp, SSR)
  const asciiMatches = q.match(/[A-Za-z0-9_.-]{2,}/g) || [];
  for (const tok of asciiMatches) {
    const clean = tok.replace(/^[.-]+|[.-]+$/g, "");
    if (clean.length >= 2) asciiTokens.push(clean);
  }

  // 2. Extract CJK runs, split on common stop-particles
  const cjkRuns = q.match(/[\u4e00-\u9fff]+/g) || [];
  const stopPattern = new RegExp(
    STOP_PHRASES.slice()
      .sort((a, b) => b.length - a.length)
      .join("|"),
    "g"
  );

  for (const run of cjkRuns) {
    const segments = run
      .split(stopPattern)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);

    for (const seg of segments) {
      if (seg.length <= 4) {
        shortPhrases.push(seg);
      } else {
        // Sample 2-char non-overlapping chunks first, then overlapping bigrams
        for (let i = 0; i <= seg.length - 2; i += 2) {
          const bi = seg.slice(i, i + 2);
          if (!STOP_SET.has(bi)) longNgrams.push(bi);
        }
        for (let i = 1; i <= seg.length - 2; i += 2) {
          const bi = seg.slice(i, i + 2);
          if (!STOP_SET.has(bi)) longNgrams.push(bi);
        }
      }
    }
  }

  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const t of [...asciiTokens, ...shortPhrases, ...longNgrams]) {
    const key = t.toLowerCase();
    if (seen.has(key) || STOP_SET.has(t)) continue;
    seen.add(key);
    ordered.push(t);
    if (ordered.length >= maxTerms) break;
  }

  return ordered;
}
