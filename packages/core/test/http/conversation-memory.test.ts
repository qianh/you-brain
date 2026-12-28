import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import type { HttpDeps } from "../../src/http/deps.js";
import type { MemoryList, MemoryView } from "../../src/http/types.js";
import { startDaemonHttp } from "../../src/http/server.js";

it("旧终端接口已关闭，记忆按状态、内容和时间分页，保留设备兼容性检查", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ub-conversation-"));
  const items = Array.from({ length: 54 }, (_, i): MemoryView => ({
    memoryId: String(i), text: "测试 " + i, scope: { type: "global" },
    topic: "Project", origin: "user", kind: "lesson", evidence: [], confidence: "high",
    validFrom: new Date(1700000000000 + i * 1000).toISOString(),
    status: i === 0 ? "retired" : i === 1 ? "disputed" : "active",
    edited: false, pinned: i === 3, note: null, disputedWith: [], supersededBy: null,
  }));
  const deps = {
    now: () => new Date("2026-01-01T00:00:00Z"),
    devices: async () => [{ displayName: "old", lastSeenAt: "2025-12-31T00:00:00Z" }],
    memoryItems: () => items,
  } as unknown as HttpDeps;
  const server = await startDaemonHttp({ dataDir: dir, deps });
  try {
    const request = (path: string, body?: unknown) => fetch(server.baseUrl + path, {
      headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    for (const route of ["sessions", "screen", "terminal", "conversation", "viewing", "start", "delete", "rename", "send", "paste-image"]) {
      const path = "/api/deck/tty7/" + route + "?deviceId=remote";
      expect((await request(path)).status).toBe(404);
      expect((await request(path, { pane: 2 })).status).toBe(404);
    }
    const memory = async (query: string) => await (await request("/api/memory/items?" + query)).json() as MemoryList;
    const all = await memory("q=project");
    expect(all.items).toHaveLength(50);
    expect(all.items[0]?.memoryId).toBe("53");
    expect(all.total).toBe(52);
    expect(all.gate.open).toBe(false);
    expect((await memory("offset=50")).items).toHaveLength(2);
    expect((await memory("filter=history")).items).toEqual([items[0]!]);
    expect((await memory("filter=disputed")).items).toEqual([items[1]!]);
    expect((await memory("filter=pinned")).items).toEqual([items[3]!]);
    items[4]!.sensitivity = "sensitive";
    items[5]!.kind = "preference";
    expect((await memory("filter=lessons")).total).toBe(50);
    expect((await memory("q=missing")).items).toHaveLength(0);
    expect((await request("/api/memory", { text: "新经验", kind: "lesson" })).status).toBe(409);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
