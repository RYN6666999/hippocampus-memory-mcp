#!/usr/bin/env bun
/**
 * Hippocampus Memory MCP Server (stdio)
 * Exposes: memory_recall, memory_upsert (with Write Gate), memory_canary_status
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SQL } from "bun";
import fs from "fs";
import os from "os";
import path from "path";
import { runRecallV4 } from "../core/recall";
import { executeGuardedUpsert } from "../core/write-gate";

let sharedDb: SQL | null = null;

function getDb(): SQL {
  if (sharedDb) return sharedDb;
  const cfgPath = process.env.GBRAIN_CONFIG_PATH || path.join(os.homedir(), ".gbrain", "config.json");
  const dbUrl =
    process.env.DATABASE_URL ||
    (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")).database_url : "");
  if (!dbUrl) {
    throw new Error("DATABASE_URL or GBRAIN_CONFIG_PATH is required to connect to Postgres.");
  }
  sharedDb = new SQL(dbUrl);
  return sharedDb;
}

const server = new McpServer({
  name: "hippocampus-memory-mcp",
  version: "0.4.0",
});

server.tool(
  "memory_recall",
  "Retrieve pinned domain rules, top-K confidence-tagged seed pages, 1-hop LTP-weighted associative neighbors, and macro hub context.",
  {
    query: z.string().min(1).describe("Search query or natural language question"),
    limit: z.number().int().min(1).max(20).optional().describe("Max seed pages (default 5)"),
    full_mode: z.boolean().optional().describe("Include 320-char excerpt on seed pages"),
  },
  async ({ query, limit, full_mode }) => {
    const db = getDb();
    const result = await runRecallV4(db, query, {
      limit: limit ?? 5,
      fullMode: full_mode ?? false,
      mutateLtp: true,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  "memory_upsert",
  "Create or update a knowledge page with strict A-MEM Write Gate invariants (requires valid atlas belongs_to + >=2 existing related_to slugs).",
  {
    slug: z.string().min(1).describe("Namespaced slug, e.g. wiki/concepts/my-note"),
    title: z.string().min(1).describe("Page title"),
    type: z.enum(["concept", "person", "project", "media", "spec", "log"]),
    content: z.string().min(1).describe("Markdown body"),
    belongs_to: z.string().min(1).describe("Target atlas/<domain>/<gate> slug"),
    related_to: z.array(z.string()).min(2).describe("At least 2 existing target slugs"),
  },
  async (args) => {
    const db = getDb();
    const res = await executeGuardedUpsert(db, args);
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  }
);

server.tool(
  "memory_canary_status",
  "Check pending Canary conflict items awaiting human review.",
  {},
  async () => {
    const db = getDb();
    const rows = await db`
      SELECT q.id, np.slug AS newer_slug, op.slug AS older_slug, q.reason, q.created_at
      FROM gb_canary_queue q
      JOIN pages np ON np.id = q.newer_page_id
      JOIN pages op ON op.id = q.older_page_id
      WHERE q.status = 'pending'
      ORDER BY q.created_at DESC
      LIMIT 20
    `;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ pendingCount: rows.length, items: rows }, null, 2),
        },
      ],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
