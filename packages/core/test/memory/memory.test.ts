import { describe, expect, it } from "bun:test";
import { MEMORY_EVENTS_FEATURE, createEvent, type DeviceRecord, type Event, type EventOf, type EventType } from "@you-brain/protocol";

import { foldMemoryItems, inactiveMemoryIds, markSupersededFrom, memoryGate } from "../../src/memory/index.js";
import { MemoryIndex, buildMemoryDocs } from "../../src/search/memory-search.js";
import type { TopicRecord } from "../../src/store/types.js";
import { sessionKey } from "../topics/helpers.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const DAY = 24 * 60 * 60_000;

function device(name: string, extra: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    deviceId: crypto.randomUUID(),
    displayName: name,
    kind: "desktop",
    platform: "darwin",
    appVersion: "1.0.0",
    protocolVersion: 1,
    capabilities: ["capture"],
    lastSeenAt: new Date(NOW - DAY).toISOString(),
    lastActiveAt: new Date(NOW - DAY).toISOString(),
    ...extra,
  };
}

describe("memoryGate", () => {
  const ready = { features: [MEMORY_EVENTS_FEATURE] };

  it("所有活跃设备都声明了才打开", () => {
    expect(memoryGate([device("Mac", ready), device("VPS", { ...ready, kind: "server" })], NOW)).toEqual({
      open: true,
      waitingFor: [],
    });
  });

  it("有活跃设备没升级就关着，并说出是哪台", () => {
    expect(memoryGate([device("Mac", ready), device("omarchy")], NOW)).toEqual({ open: false, waitingFor: ["omarchy"] });
  });

  it("30 天没出现的设备和虚拟设备不等", () => {
    const old = device("旧笔记本", { lastSeenAt: new Date(NOW - 31 * DAY).toISOString() });
    const bot = device("bot", { kind: "virtual", platform: "bot" });
    expect(memoryGate([device("Mac", ready), old, bot], NOW).open).toBe(true);
  });

  it("没有任何设备记录时不打开", () => {
    expect(memoryGate([], NOW).open).toBe(false);
  });
});

let seq = 0;
function event<T extends EventType>(type: T, data: EventOf<T>["data"], ts: string): Event {
  seq += 1;
  return createEvent({ type, data, device: "dev-a", ts, seq });
}

const S1 = sessionKey(1);
const S2 = sessionKey(2);

function conclusion(id: string, text: string, ts: string): Event {
  return event("conclusion.added", { conclusionId: id, topicId: "t1", text, sessionKey: S1 }, ts);
}

describe("foldMemoryItems", () => {
  it("结论读成 decision 条目；被取代、编辑、退役按顺序生效", () => {
    const items = foldMemoryItems([
      conclusion("c1", "报告用上下对照", "2026-10-01T00:00:00.000Z"),
      conclusion("c2", "报告改用左右对照", "2026-11-01T00:00:00.000Z"),
      event("memory.superseded", { memoryId: "c1", by: "c2", reason: "改了", actor: "auto" }, "2026-11-02T00:00:00.000Z"),
      event("memory.edited", { memoryId: "c2", text: "报告用左右对照，按条款分组" }, "2026-11-03T00:00:00.000Z"),
    ]);
    expect(items.get("c1")).toMatchObject({ kind: "decision", status: "superseded", supersededBy: "c2", note: "改了" });
    expect(items.get("c2")).toMatchObject({ status: "active", text: "报告用左右对照，按条款分组", edited: true });
    expect([...inactiveMemoryIds(items)]).toEqual(["c1"]);
  });

  it("钉住的条目不会被自动取代或退役，本人操作照常生效", () => {
    const items = foldMemoryItems([
      conclusion("c1", "A", "2026-10-01T00:00:00.000Z"),
      event("memory.pinned", { memoryId: "c1", pinned: true }, "2026-10-02T00:00:00.000Z"),
      event("memory.superseded", { memoryId: "c1", by: "c2", actor: "auto" }, "2026-10-03T00:00:00.000Z"),
      event("memory.retired", { memoryId: "c1", reason: "过时", actor: "auto" }, "2026-10-04T00:00:00.000Z"),
    ]);
    expect(items.get("c1")?.status).toBe("active");
    const byUser = foldMemoryItems([
      conclusion("c1", "A", "2026-10-01T00:00:00.000Z"),
      event("memory.pinned", { memoryId: "c1", pinned: true }, "2026-10-02T00:00:00.000Z"),
      event("memory.retired", { memoryId: "c1", reason: "不要了", actor: "user" }, "2026-10-04T00:00:00.000Z"),
    ]);
    expect(byUser.get("c1")?.status).toBe("retired");
  });

  it("新写入的条目带自己的类型和出处；冲突只标还有效的条目；不认识的 id 跳过", () => {
    const items = foldMemoryItems([
      event(
        "memory.added",
        {
          memoryId: "m1",
          kind: "lesson",
          scope: { type: "system", id: "钉钉开放平台" },
          text: "共享听记要走全部可访问接口",
          evidence: [{ sessionKey: S2, quote: "单独查询共享听记会失败", ts: "2026-11-30T00:00:00.000Z" }],
          validFrom: "2026-11-30T00:00:00.000Z",
          confidence: "high",
          origin: "agent",
        },
        "2026-11-30T00:00:00.000Z",
      ),
      event("memory.disputed", { memoryId: "m1", against: ["m2"], note: "说法相反" }, "2026-12-01T00:00:00.000Z"),
      event("memory.retired", { memoryId: "nope", reason: "x", actor: "user" }, "2026-12-01T00:00:00.000Z"),
    ]);
    expect(items.get("m1")).toMatchObject({ kind: "lesson", origin: "agent", status: "disputed", disputedWith: ["m2"] });
    expect(items.has("nope")).toBe(false);
  });
});

describe("markSupersededFrom", () => {
  it("话题页判定的取代只改仍有效、没钉住的条目", () => {
    const items = foldMemoryItems([
      conclusion("c1", "A", "2026-10-01T00:00:00.000Z"),
      conclusion("c2", "B", "2026-10-02T00:00:00.000Z"),
      event("memory.pinned", { memoryId: "c2", pinned: true }, "2026-10-03T00:00:00.000Z"),
    ]);
    expect(markSupersededFrom(items, new Set(["c1", "c2", "nope"]), "话题页判定已被取代")).toBe(1);
    expect(items.get("c1")).toMatchObject({ status: "superseded", note: "话题页判定已被取代" });
    expect(items.get("c2")?.status).toBe("active");
  });
});

describe("带状态的记忆检索", () => {
  const topic: TopicRecord = {
    topicId: "t1",
    name: "法务合同系统",
    aliases: [],
    status: "active",
    statusBy: "auto",
    summary: "",
    nextStep: "",
    lastActive: null,
    mergedInto: null,
    createdTs: null,
    lastUserOpAt: null,
    lastContentAt: null,
    userLocked: false,
  };
  const events = [
    conclusion("c1", "报告用上下对照", "2026-10-01T00:00:00.000Z"),
    conclusion("c2", "报告改用左右对照", "2026-11-01T00:00:00.000Z"),
    event("memory.superseded", { memoryId: "c1", by: "c2", actor: "auto" }, "2026-11-02T00:00:00.000Z"),
  ];
  const memory = foldMemoryItems(events);
  const docs = buildMemoryDocs({
    topics: [topic],
    conclusions: [
      { conclusionId: "c1", topicId: "t1", sessionKey: S1, text: "报告用上下对照", ts: "2026-10-01T00:00:00.000Z" },
      { conclusionId: "c2", topicId: "t1", sessionKey: S1, text: "报告改用左右对照", ts: "2026-11-01T00:00:00.000Z" },
    ],
    todos: [],
    memory,
  });
  const index = new MemoryIndex(docs);

  it("默认不返回已被取代的结论", () => {
    expect(index.search("报告 对照", { limit: 5 }).map((hit) => hit.id)).toEqual(["c2"]);
  });

  it("查历史时一并返回，并标出被谁取代", () => {
    const hits = index.search("报告 对照", { limit: 5, includeHistory: true });
    expect(hits.find((hit) => hit.id === "c1")).toMatchObject({ memoryStatus: "superseded", supersededBy: "c2" });
  });
});
