import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEvent, type DeviceRecord, type TopicStatus } from "@you-brain/protocol";
import { describe, expect, it } from "bun:test";

import {
  listPortraitSnapshots,
  readPortraitFile,
} from "../../src/http/portrait-files.js";
import {
  createStoreReaders,
  partitionTopicRecords,
} from "../../src/http/queries.js";
import { SqliteStore, type TopicRecord } from "../../src/store/index.js";

const NOW = "2026-07-20T12:00:00.000Z";
const KEY = "ab".repeat(32);
const KEY_2 = "cd".repeat(32);

function directory(): string {
  return mkdtempSync(join(tmpdir(), "you-brain-readers-"));
}

function topic(
  topicId: string,
  lastActive: string | null,
  status: TopicStatus = "active",
  extra: Partial<TopicRecord> = {},
): TopicRecord {
  return {
    topicId,
    name: topicId,
    aliases: [],
    status,
    statusBy: "auto",
    summary: "",
    nextStep: "",
    lastActive,
    mergedInto: null,
    createdTs: "2026-07-01T00:00:00.000Z",
    lastUserOpAt: null,
    lastContentAt: null,
    userLocked: false,
    ...extra,
  };
}

describe("topic zones", () => {
  it("keeps the newest unfinished topics active and the rest in history", () => {
    const zones = partitionTopicRecords(
      [
        topic("a", "2026-07-20T10:00:00.000Z"),
        topic("d", "2026-07-19T10:00:00.000Z"),
        topic("b", "2026-01-01T00:00:00.000Z"),
        topic("c", "2026-07-20T11:00:00.000Z", "done"),
        topic("e", "2026-07-20T11:00:00.000Z", "active", { mergedInto: "a" }),
        topic("same", "2026-07-20T10:00:00.000Z"),
      ],
      { now: NOW, activeLimit: 1, historyDays: 30 },
    );
    expect(zones.active.map((item) => item.topicId)).toEqual(["a"]);
    expect(zones.history.map((item) => item.topicId)).toEqual([
      "c",
      "same",
      "d",
      "b",
    ]);
    expect(zones.history.find((item) => item.topicId === "c")?.zone).toBe("history");
  });
});

describe("sqlite readers", () => {
  it("reads today, topics, topic detail and devices from the store", async () => {
    const dataDir = directory();
    const store = new SqliteStore(join(dataDir, "state.sqlite"));
    try {
      const updatedAt = "2026-07-20T08:00:00.000Z";
      store.upsertSession({
        sessionKey: KEY,
        source: "codex",
        device: "laptop",
        startedAt: updatedAt,
        updatedAt,
        title: "标题",
        summary: "概要",
        fileId: "file-1",
        msgCount: 4,
        topicId: "a",
      });
      store.upsertSession({
        sessionKey: KEY_2,
        source: "cursor",
        device: "laptop",
        startedAt: updatedAt,
        updatedAt,
        title: "另一段",
        summary: "",
        topicId: "a",
      });
      const device: DeviceRecord = {
        deviceId: "11111111-1111-4111-8111-111111111111",
        displayName: "Mac",
        kind: "desktop",
        platform: "darwin",
        appVersion: "0.1.0",
        protocolVersion: 1,
        capabilities: ["capture"],
        lastSeenAt: NOW,
        lastActiveAt: NOW,
      };
      store.upsertDevice(device);
      store.replaceDerived({
        topics: [
          topic("a", "2026-07-20T10:00:00.000Z", "active", {
            name: "设计",
            aliases: ["design"],
            summary: "在做同步",
          }),
          topic("old", "2026-01-01T00:00:00.000Z", "parked"),
        ],
        sessions: [
          {
            sessionKey: KEY,
            source: "codex",
            fileId: "file-1",
            title: "标题",
            summary: "概要",
            refinedUpTo: 3,
            topicId: "a",
          },
          {
            sessionKey: KEY_2,
            source: "cursor",
            fileId: null,
            title: "另一段",
            summary: "",
            refinedUpTo: 0,
            topicId: "a",
          },
        ],
        conclusions: [
          {
            conclusionId: "c1",
            topicId: "a",
            sessionKey: KEY,
            text: "先写本地 API",
            ts: NOW,
          },
        ],
        todos: [
          {
            todoId: "td1",
            topicId: "a",
            sessionKey: KEY,
            text: "补测试",
            status: "open",
            statusBy: "auto",
            confidence: 0.9,
            ts: NOW,
            userLocked: false,
          },
        ],
        events: [
          createEvent({
            type: "topic.assigned",
            data: { topicId: "a", sessionKey: KEY_2 },
            device: "laptop",
            ts: NOW,
            seq: 1,
          }),
        ],
      });
      const readers = createStoreReaders(store, {
        timeZone: "UTC",
        activeLimit: 10,
        historyDays: 30,
        now: () => new Date(NOW),
      });
      const today = await readers.today();
      expect(today.date).toBe("2026-07-20");
      expect(today.sessions.map((session) => session.sessionKey)).toEqual([KEY, KEY_2]);
      const main = today.sessions.find((session) => session.sessionKey === KEY);
      expect(main).toMatchObject({
        topicId: "a",
        topicName: "设计",
        title: "标题",
        fileId: "file-1",
      });
      expect(main?.conclusions.map((item) => item.text)).toEqual(["先写本地 API"]);
      expect(main?.todos.map((item) => item.todoId)).toEqual(["td1"]);

      const active = await readers.topics({ zone: "active" });
      expect(active.topics.map((item) => item.topicId)).toEqual(["a"]);
      expect(active.topics[0]?.openTodoCount).toBe(1);
      const history = await readers.topics({ zone: "history", status: "parked" });
      expect(history.topics.map((item) => item.topicId)).toEqual(["old"]);
      const doneInActive = await readers.topics({ zone: "active", status: "done" });
      expect(doneInActive.topics).toEqual([]);

      const detail = await readers.topic("a");
      expect(detail?.name).toBe("设计");
      expect(detail?.zone).toBe("active");
      expect(detail?.sessions.map((session) => session.sessionKey).sort()).toEqual([
        KEY,
        KEY_2,
      ]);
      expect(detail?.conclusions).toHaveLength(1);
      expect(detail?.todos[0]?.text).toBe("补测试");
      expect(await readers.topic("missing")).toBeNull();
      expect((await readers.todo("td1"))?.status).toBe("open");
      expect(await readers.todo("missing")).toBeNull();
      expect(await readers.devices()).toEqual([device]);
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("portrait files", () => {
  it("reads a variant and lists snapshot files", async () => {
    const portraitDir = directory();
    try {
      mkdirSync(portraitDir, { recursive: true });
      writeFileSync(join(portraitDir, "full.md"), "# full\n", { mode: 0o600 });
      writeFileSync(join(portraitDir, "twin-v3-2026.md"), "# snap\n", { mode: 0o600 });
      writeFileSync(join(portraitDir, "notes.txt"), "nope", { mode: 0o600 });
      const full = await readPortraitFile(portraitDir, "full");
      expect(full?.content).toBe("# full\n");
      expect(full?.updatedAt).toEqual(expect.any(String));
      expect(await readPortraitFile(portraitDir, "missing")).toBeNull();
      await expect(readPortraitFile(portraitDir, "../full")).rejects.toThrow(
        /无效的数字分身变体/,
      );
      const snapshots = await listPortraitSnapshots(
        portraitDir,
        "digital-twin/JOHN-DIGITAL-TWIN-v*-*.md",
      );
      expect(snapshots.map((item) => item.name)).toEqual([]);
      const local = await listPortraitSnapshots(portraitDir, "*v*-*.md");
      expect(local.map((item) => item.name)).toEqual(["twin-v3-2026.md"]);
    } finally {
      rmSync(portraitDir, { recursive: true, force: true });
    }
  });

  it("handles GET/POST /api/portrait/proposals and ?project= filter on GET /api/portrait", async () => {
    const { handleApi } = await import("../../src/http/handlers.js");
    const { ChangeHub } = await import("../../src/http/hub.js");
    const hub = new ChangeHub();
    let pending = [
      {
        id: "cp01",
        day: "2026-11-18",
        section: "## 验证与交付",
        action: "add" as const,
        proposedLine: "- **变更验证**：跑完测试再交付。",
        reason: "测试门禁",
      },
    ];
    let pendingProbes = [
      { id: "p08", layer: "coding" as const, situation: "用户只问原因", expect: "只分析不改代码", day: "2026-11-18" },
    ];
    const ctx = {
      hub,
      createId: () => "id-1",
      deps: {
        portrait: async (variant: string) =>
          variant === "projects"
            ? {
                variant: "projects",
                content:
                  "# 数字分身 · 项目决定\n版本 v4.5.0 · 2026-11-18 · 变更见 changelog\n\n## 法务审批\n> repos: legal-ai\n法务审批口径。\n\n## 运价通\n运价口径。\n",
                path: "/tmp/projects.md",
                updatedAt: null,
              }
            : null,
        portraitProposals: async () => pending,
        reviewPortraitProposal: async (body: { id: string; action: "approve" | "reject" }) => {
          pending = pending.filter((p) => p.id !== body.id);
          return { ok: true as const, proposals: pending, version: body.action === "approve" ? "4.6.0" : null };
        },
        portraitProbes: async () => pendingProbes,
        reviewPortraitProbe: async (body: { id: string; action: "keep" | "drop" }) => {
          pendingProbes = pendingProbes.filter((p) => p.id !== body.id);
          return { ok: true as const, probes: pendingProbes, scoredTotal: body.action === "keep" ? 8 : 7 };
        },
      } as never,
    };

    const filteredRes = await handleApi(
      new Request("http://127.0.0.1/api/portrait?variant=projects&project=legal-ai"),
      new URL("http://127.0.0.1/api/portrait?variant=projects&project=legal-ai"),
      ctx,
    );
    const filteredBody = (await filteredRes.json()) as { content: string };
    expect(filteredBody.content).toContain("法务审批口径。");
    expect(filteredBody.content).not.toContain("运价口径。");

    const listRes = await handleApi(
      new Request("http://127.0.0.1/api/portrait/proposals"),
      new URL("http://127.0.0.1/api/portrait/proposals"),
      ctx,
    );
    expect(await listRes.json()).toEqual({ proposals: pending });

    const approveRes = await handleApi(
      new Request("http://127.0.0.1/api/portrait/proposals", {
        method: "POST",
        body: JSON.stringify({ id: "cp01", action: "approve" }),
      }),
      new URL("http://127.0.0.1/api/portrait/proposals"),
      ctx,
    );
    expect(await approveRes.json()).toEqual({ ok: true, proposals: [], version: "4.6.0" });

    const probesListRes = await handleApi(
      new Request("http://127.0.0.1/api/portrait/probes"),
      new URL("http://127.0.0.1/api/portrait/probes"),
      ctx,
    );
    expect(await probesListRes.json()).toEqual({ probes: pendingProbes });

    const probeKeepRes = await handleApi(
      new Request("http://127.0.0.1/api/portrait/probes", {
        method: "POST",
        body: JSON.stringify({ id: "p08", action: "keep" }),
      }),
      new URL("http://127.0.0.1/api/portrait/probes"),
      ctx,
    );
    expect(await probeKeepRes.json()).toEqual({ ok: true, probes: [], scoredTotal: 8 });
  });

  it("saves an edited portrait layer through PUT /api/portrait", async () => {
    const { handleApi, errorResponse } = await import("../../src/http/handlers.js");
    const { ChangeHub } = await import("../../src/http/hub.js");
    const seen: unknown[] = [];
    const saved = { variant: "full", content: "# 新\n", path: "/tmp/full.md", updatedAt: null };
    const put = (deps: object, body: unknown) =>
      handleApi(
        new Request("http://127.0.0.1/api/portrait", { method: "PUT", body: JSON.stringify(body) }),
        new URL("http://127.0.0.1/api/portrait"),
        { hub: new ChangeHub(), createId: () => "id-1", deps: deps as never },
      ).catch(errorResponse);
    const deps = {
      savePortrait: async (body: unknown) => {
        seen.push(body);
        return { ok: true as const, version: "2.0.1", portrait: saved };
      },
    };

    const ok = await put(deps, { variant: "full", content: "# 新\n", base: "# 旧\n" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, version: "2.0.1", portrait: saved });
    expect(seen).toEqual([{ variant: "full", content: "# 新\n", base: "# 旧\n" }]);

    expect((await put(deps, { variant: "full", content: "x" })).status).toBe(400);
    expect((await put({}, { variant: "full", content: "x", base: "y" })).status).toBe(503);
  });

  it("adopts a persona eval fix as a portrait correction and drops scored probes through /api/portrait/eval", async () => {
    const { handleApi, errorResponse } = await import("../../src/http/handlers.js");
    const { ChangeHub } = await import("../../src/http/hub.js");
    const emitted: Array<{ type: string; data: unknown }> = [];
    const marked: unknown[] = [];
    const dropped: string[] = [];
    const probe = (id: string, layer: "persona" | "coding", extra: object) => ({
      id,
      layer,
      situation: `情境 ${id}`,
      expect: `反应 ${id}`,
      twin: false,
      blank: false,
      generic: false,
      ...extra,
    });
    const report = {
      day: "2026-12-23",
      current: { total: 2, twin: 0, blank: 0, generic: 0 },
      heldOut: null,
      probes: [
        probe("p08", "persona", {
          canAdopt: true,
          fix: { day: "2026-12-23", verdict: "rule", reason: "缺这条", section: "## 4. 行为签名", action: "replace", targetLine: "旧句。", text: "新句。" },
        }),
        probe("p15", "coding", { canAdopt: false, fix: { day: "2026-12-23", verdict: "rule", reason: "r", proposalId: "cp03", text: "- **x**：y" } }),
      ],
    };
    const ctx = {
      hub: new ChangeHub(),
      createId: () => "corr-1",
      deps: {
        events: { emit: async (type: string, data: unknown) => void emitted.push({ type, data }) },
        portraitCorrections: async () =>
          emitted.map((event) => ({ ...(event.data as object), createdAt: "2026-12-23T00:00:00Z", status: "pending" })),
        portraitEval: async () => report,
        markPortraitEvalAdopted: async (id: string, correctionId: string) => {
          marked.push({ id, correctionId });
          return report;
        },
        dropPortraitEvalProbe: async (id: string) => {
          dropped.push(id);
          return report;
        },
      } as never,
    };
    const call = (method: string, body?: unknown) =>
      handleApi(
        new Request("http://127.0.0.1/api/portrait/eval", {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        new URL("http://127.0.0.1/api/portrait/eval"),
        ctx,
      ).catch(errorResponse);

    expect(await (await call("GET")).json()).toEqual({ report });

    const adopt = await call("POST", { id: "p08", action: "adopt" });
    expect(adopt.status).toBe(200);
    expect(emitted).toEqual([
      {
        type: "portrait.correction",
        data: { correctionId: "corr-1", variant: "full", section: "4. 行为签名", text: "把「旧句。」改写为：新句。" },
      },
    ]);
    expect(marked).toEqual([{ id: "p08", correctionId: "corr-1" }]);

    // 上次修正已经记下、明细却没标上时再点采纳：沿用那条修正，不记第二条。
    expect((await call("POST", { id: "p08", action: "adopt" })).status).toBe(200);
    expect(emitted).toHaveLength(1);
    expect(marked).toEqual([
      { id: "p08", correctionId: "corr-1" },
      { id: "p08", correctionId: "corr-1" },
    ]);

    expect((await call("POST", { id: "p15", action: "adopt" })).status).toBe(409);
    expect((await call("POST", { id: "p99", action: "adopt" })).status).toBe(404);
    expect(emitted).toHaveLength(1);

    expect((await call("POST", { id: "p15", action: "drop" })).status).toBe(200);
    expect(dropped).toEqual(["p15"]);
    expect((await call("POST", { id: "p15", action: "keep" })).status).toBe(400);
  });

  it("drops several pending probes in one POST /api/portrait/probes and rejects id with ids", async () => {
    const { handleApi, errorResponse } = await import("../../src/http/handlers.js");
    const { ChangeHub } = await import("../../src/http/hub.js");
    const seen: unknown[] = [];
    const ctx = {
      hub: new ChangeHub(),
      createId: () => "id-1",
      deps: {
        reviewPortraitProbe: async (body: unknown) => {
          seen.push(body);
          return { ok: true as const, probes: [], scoredTotal: 3 };
        },
      } as never,
    };
    const post = (body: unknown) =>
      handleApi(
        new Request("http://127.0.0.1/api/portrait/probes", { method: "POST", body: JSON.stringify(body) }),
        new URL("http://127.0.0.1/api/portrait/probes"),
        ctx,
      ).catch(errorResponse);

    const bulk = await post({ ids: ["p01", "p02"], action: "drop" });
    expect(bulk.status).toBe(200);
    expect(seen).toEqual([{ ids: ["p01", "p02"], action: "drop" }]);

    const both = await post({ id: "p01", ids: ["p02"], action: "drop" });
    expect(both.status).toBe(400);
    const neither = await post({ action: "drop" });
    expect(neither.status).toBe(400);
    expect(seen).toHaveLength(1);
  });
});
