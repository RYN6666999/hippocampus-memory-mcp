#!/usr/bin/env bun
import { SQL } from "bun";
import fs from "fs";
import os from "os";
import path from "path";
import { runSleepConsolidation } from "../core/consolidate";

const args = process.argv.slice(2);
const applyMode = args.includes("--apply");
const jsonMode = args.includes("--json");

function getNumFlag(flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) {
    const val = Number(args[idx + 1]);
    if (!Number.isNaN(val)) return val;
  }
  return fallback;
}

const minSim = getNumFlag("--min-sim", 0.80);
const minHits = getNumFlag("--min-hits", 3);
const limit = getNumFlag("--limit", 25);

const cfgPath = process.env.GBRAIN_CONFIG_PATH || path.join(os.homedir(), ".gbrain", "config.json");
const dbUrl =
  process.env.DATABASE_URL ||
  (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")).database_url : "");

if (!dbUrl) {
  console.error("Error: DATABASE_URL or GBRAIN_CONFIG_PATH is required.");
  process.exit(1);
}

const db = new SQL(dbUrl);
const res = await runSleepConsolidation(db, {
  dryRun: !applyMode,
  minSim,
  minHits,
  limit,
});
await db.close();

if (jsonMode) {
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(
    `🌙 Sleep-Time Consolidation (${res.dryRun ? "DRY-RUN" : "APPLIED"}) | 耗時 ${res.elapsedMs}ms`
  );
  console.log(`📊 目前待驗（yellow）總頁數：${res.scannedYellowCount}\n`);

  console.log(`🔀 高度重疊待合併候選（cos >= ${minSim}）：${res.mergeCandidates.length} 組`);
  for (const m of res.mergeCandidates.slice(0, 10)) {
    console.log(`  • [${m.similarity}] ${m.newerSlug}  <--疑似覆蓋--  ${m.olderSlug}`);
  }

  console.log(`\n🟢 高熱度無衝突、建議晉升定稿（hits >= ${minHits}）：${res.promotionCandidates.length} 頁`);
  for (const p of res.promotionCandidates.slice(0, 10)) {
    console.log(`  • [hits=${p.hitCount}] ${p.slug}（${p.title}）`);
  }

  if (res.dryRun) {
    console.log(`\nℹ️ Dry-run 模式未寫入任何資料。若要送入 Canary 拍板台，請加 --apply。`);
  } else {
    console.log(`\n✅ 已安全送入 gb_canary_queue 待審：${res.enqueuedCount} 筆。`);
  }
}
