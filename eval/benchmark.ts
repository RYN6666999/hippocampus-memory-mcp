/**
 * Benchmark harness: evaluates Hippocampus v4 (runRecallV4) and optionally compares
 * against legacy Hippocampus v3 when LEGACY_RECALL_PATH exists.
 */
import { SQL } from "bun";
import fs from "fs";
import os from "os";
import path from "path";
import { runRecallV4 } from "../src/core/recall";

interface EvalCase {
  id: string;
  category: string;
  query: string;
  expectedSlugs: string[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function evaluateHits(returnedSlugs: string[], expectedSlugs: string[]) {
  const expected = new Set(expectedSlugs);
  const hit = returnedSlugs.some((s) => expected.has(s)) ? 1 : 0;
  let rr = 0;
  for (let i = 0; i < returnedSlugs.length; i++) {
    const slug = returnedSlugs[i];
    if (slug && expected.has(slug)) {
      rr = 1 / (i + 1);
      break;
    }
  }
  return { hit, rr };
}

async function loadLegacyV3(): Promise<((db: SQL, q: string, limit: number, full: boolean) => Promise<any>) | null> {
  const legacyPath = process.env.LEGACY_RECALL_PATH;
  if (!legacyPath || !fs.existsSync(legacyPath)) return null;
  try {
    const mod = await import(legacyPath);
    return typeof mod.runRecall === "function" ? mod.runRecall : null;
  } catch {
    return null;
  }
}

async function main() {
  const cfgPath = process.env.GBRAIN_CONFIG_PATH || path.join(os.homedir(), ".gbrain", "config.json");
  const dbUrl = process.env.DATABASE_URL || JSON.parse(fs.readFileSync(cfgPath, "utf8")).database_url;
  const db = new SQL(dbUrl);

  await db`SELECT 1`;

  const privateGolden = path.join(import.meta.dir, "golden-set.json");
  const exampleGolden = path.join(import.meta.dir, "golden-set.example.json");
  const goldenPath = fs.existsSync(privateGolden) ? privateGolden : exampleGolden;
  const cases: EvalCase[] = JSON.parse(fs.readFileSync(goldenPath, "utf8"));
  const runRecallV3 = await loadLegacyV3();

  const v3Stats = { hits: 0, mrrSum: 0, latencies: [] as number[] };
  const v4Stats = { hits: 0, mrrSum: 0, latencies: [] as number[] };

  console.log(`Running Eval on ${cases.length} golden queries (warm connection)...\n`);

  for (const c of cases) {
    let v3Text = "";
    if (runRecallV3) {
      const r3 = await runRecallV3(db, c.query, 5, false);
      const slugs3: string[] = r3.seeds.map((s: any) => String(s.slug));
      const e3 = evaluateHits(slugs3, c.expectedSlugs);
      v3Stats.hits += e3.hit;
      v3Stats.mrrSum += e3.rr;
      v3Stats.latencies.push(Number(r3.elapsedMs));
      v3Text = `v3:${e3.hit ? "✅" : "❌"} ${r3.elapsedMs}ms (RR=${e3.rr.toFixed(2)}) | `;
    }

    const r4 = await runRecallV4(db, c.query, { limit: 5, fullMode: false, mutateLtp: false });
    const slugs4 = r4.seeds.map((s) => s.slug);
    const e4 = evaluateHits(slugs4, c.expectedSlugs);
    v4Stats.hits += e4.hit;
    v4Stats.mrrSum += e4.rr;
    v4Stats.latencies.push(r4.elapsedMs);

    console.log(
      `[${c.id}] (${c.category}) ${v3Text}v4:${e4.hit ? "✅" : "❌"} ${r4.elapsedMs}ms (RR=${e4.rr.toFixed(2)})`
    );
  }

  await db.close();

  const n = cases.length;
  const rows: Array<Record<string, string | number>> = [];

  if (runRecallV3) {
    const v3Sorted = [...v3Stats.latencies].sort((a, b) => a - b);
    rows.push({
      Engine: "Hippocampus v3 (legacy)",
      recallAt5: Number((v3Stats.hits / n).toFixed(3)),
      mrrAt5: Number((v3Stats.mrrSum / n).toFixed(3)),
      p50Ms: percentile(v3Sorted, 50),
      p95Ms: percentile(v3Sorted, 95),
    });
  }

  const v4Sorted = [...v4Stats.latencies].sort((a, b) => a - b);
  rows.push({
    Engine: "Hippocampus v4 (optimized)",
    recallAt5: Number((v4Stats.hits / n).toFixed(3)),
    mrrAt5: Number((v4Stats.mrrSum / n).toFixed(3)),
    p50Ms: percentile(v4Sorted, 50),
    p95Ms: percentile(v4Sorted, 95),
  });

  console.log("\n=== Benchmark Summary ===");
  console.table(rows);
}

main();
