import { expect, test } from "bun:test";
import { reviewMemories, resolveReview } from "../../src/memory/review.js";
import type { MemoryView, ReviewResult } from "../../src/http/types.js";
import { startDaemonHttp } from "../../src/http/server.js";
import type { HttpDeps } from "../../src/http/deps.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function entry(memoryId: string, text: string): MemoryView {
  return { memoryId, text, kind: "lesson", scope: { type: "global" }, validFrom: "2025-01-01T00:00:00.000Z",
    pinned: false, status: "active", disputedWith: [], origin: "user", evidence: [], confidence: "high",
    supersededBy: null, edited: false, note: null };
}

test("整理建议按范围隔离，检测到期、相似和重复，跳过敏感、争议、置顶和已变化的记录", async () => {
  const items: MemoryView[] = [
    entry("a", "核对发布流程"), entry("b", "核对发布流程"), entry("c", "发布前检查版本"),
    { ...entry("expire", "昨天的安排"), validUntil: "2025-01-02T00:00:00.000Z" },
    { ...entry("pin", "核对发布流程"), pinned: true },
    { ...entry("private", "核对发布流程"), sensitivity: "sensitive" },
    { ...entry("disputed", "核对发布流程"), disputedWith: ["pin"] },
    { ...entry("project", "核对发布流程"), scope: { type: "project", id: "other" } },
  ];
  const preview = await reviewMemories(items, Date.now(), async texts => texts.map(() => [1, 2]));
  expect(preview.semantic).toBe(true);
  expect(preview.pairs?.map(p => p.reason)).toEqual(["duplicate", "expired", "similar"]);
  const original = preview.pairs![0]!;
  const cmd = { id: original.id, action: "apply", first: "a", second: "b" } as const;
  expect(resolveReview(items, cmd, Date.now())?.first.memoryId).toBe("a");
  items[1]!.text = "后来已修改";
  expect(resolveReview(items, cmd, Date.now())).toBeUndefined();
});

test("整理接口先预览，确认后写入新记忆并保留历史关联", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ub-review-"));
  const events: { type: string; data: any }[] = [];
  const items = [entry("a", "复核工作"), entry("b", "复核工作")];
  const deps = {
    now: () => new Date(), memoryItems: () => items, devices: async () => [{ displayName: "demo", lastSeenAt: new Date().toISOString(), features: ["memory-events-v1"] }],
    events: { emit: async (type: string, data: unknown) => { events.push({ type, data }); } },
    memoryModel: () => ({ complete: async () => JSON.stringify({ text: "合并后复核", reason: "重复" }) }),
  } as unknown as HttpDeps;
  const server = await startDaemonHttp({ dataDir: dir, deps });
  try {
    const request = (body: object) => fetch(server.baseUrl + "/api/memory/review", {
      method: "POST", headers: { authorization: "Bearer " + server.token, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const preview = await (await request({ action: "scan", semantic: true })).json() as ReviewResult;
    const key = { id: preview.pairs![0]!.id, first: "a", second: "b" };
    expect(await (await request({ ...key, action: "suggest" })).json()).toMatchObject({ text: "合并后复核" });
    expect(events).toEqual([]);
    expect((await request({ ...key, action: "apply", text: "用户确认稿" })).status).toBe(200);
    expect(events.map(e => e.type)).toEqual(["memory.added", "memory.superseded", "memory.superseded"]);
    expect(events[2]?.data.by).toBe(events[0]?.data.memoryId);
    items[0]!.pinned = true;
    expect((await request({ ...key, action: "apply", text: "新稿" })).status).toBe(409);
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
});
