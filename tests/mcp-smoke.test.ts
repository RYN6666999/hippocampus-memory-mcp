import { describe, expect, test } from "bun:test";

describe("MCP Server stdio smoke test", () => {
  test("responds to initialize and tools/list with 3 tools", async () => {
    const proc = Bun.spawn(["bun", "src/server/mcp.ts"], {
      cwd: process.cwd(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    const listReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });

    proc.stdin.write(initReq + "\n" + listReq + "\n");
    proc.stdin.flush();

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"id":2')) break;
    }

    proc.kill();
    const lines = buffer
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    const toolsResp = lines.find((m) => m.id === 2);
    expect(toolsResp).toBeDefined();
    const toolNames = toolsResp.result.tools.map((t: any) => t.name);
    expect(toolNames).toEqual(["memory_recall", "memory_upsert", "memory_canary_status"]);
  });
});
