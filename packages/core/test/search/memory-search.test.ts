import { describe, expect, it } from "bun:test";

import {
  MEMORY_INDEX_TTL_MS,
  MemoryIndex,
  buildMemoryDocs,
  createMemorySearch,
  memoryTokens,
} from "../../src/search/memory-search.js";
import type { ConclusionRecord, TodoRecord, TopicRecord } from "../../src/store/types.js";

function topic(topicId: string, name: string, extra: Partial<TopicRecord> = {}): TopicRecord {
  return {
    topicId,
    name,
    aliases: [],
    status: "active",
    statusBy: "auto",
    summary: "",
    nextStep: "",
    lastActive: "2026-11-20T00:00:00.000Z",
    mergedInto: null,
    createdTs: null,
    lastUserOpAt: null,
    lastContentAt: null,
    userLocked: false,
    ...extra,
  };
}

function conclusion(conclusionId: string, topicId: string, text: string, ts = "2026-11-01T00:00:00.000Z"): ConclusionRecord {
  return { conclusionId, topicId, sessionKey: `s-${conclusionId}`, text, ts };
}

function todo(todoId: string, topicId: string, text: string): TodoRecord {
  return {
    todoId,
    topicId,
    sessionKey: `s-${todoId}`,
    text,
    status: "open",
    statusBy: "auto",
    confidence: 0.9,
    ts: "2026-11-02T00:00:00.000Z",
    userLocked: false,
  };
}

const data = {
  topics: [
    topic("t-legal", "法务合同系统", { aliases: ["合同比对"], summary: "合同比对与审批" }),
    topic("t-old", "比对报告旧话题", { mergedInto: "t-legal" }),
    topic("t-ship", "船期", { summary: "AIS 航线数据", nextStep: "接入港口拥堵" }),
  ],
  conclusions: [
    conclusion("c1", "t-old", "报告改用左右对照，差异按条款分组"),
    conclusion("c2", "t-ship", "AIS 数据按小时聚合"),
    conclusion("c3", "t-legal", "审批流沿用钉钉卡片", "2026-11-05T00:00:00.000Z"),
  ],
  todos: [todo("d1", "t-ship", "补齐港口拥堵指标")],
};

describe("memoryTokens", () => {
  it("汉字切成相邻二字，其他文字按词并转小写", () => {
    expect(memoryTokens("左右对照 AIS v2")).toEqual(["左右", "右对", "对照", "ais", "v2"]);
    expect(memoryTokens("改 x")).toEqual(["改"]);
  });
});

describe("buildMemoryDocs", () => {
  it("被合并话题的条目归到合并后的话题，合并掉的话题本身不单列", () => {
    const docs = buildMemoryDocs(data);
    expect(docs.filter((doc) => doc.kind === "topic").map((doc) => doc.id)).toEqual(["t-legal", "t-ship"]);
    expect(docs.find((doc) => doc.id === "c1")).toMatchObject({ topicId: "t-legal", topicName: "法务合同系统" });
    expect(docs.find((doc) => doc.id === "t-ship")?.text).toBe("AIS 航线数据 下一步：接入港口拥堵");
  });
});

describe("MemoryIndex", () => {
  const index = new MemoryIndex(buildMemoryDocs(data), new Map([["t-legal", ["合同比对"]]]));

  it("正文命中排在前面", () => {
    expect(index.search("左右对照", { limit: 3 })[0]).toMatchObject({ kind: "conclusion", id: "c1" });
  });

  it("话题名和别名也参与检索：只说「合同比对」也能找到该话题下的结论", () => {
    const ids = index.search("合同比对", { limit: 10 }).map((hit) => hit.id);
    expect(ids).toContain("c1");
    expect(ids).toContain("c3");
    expect(ids).not.toContain("c2");
  });

  it("可以只看某几类", () => {
    const hits = index.search("港口拥堵", { limit: 10, kinds: ["todo"] });
    expect(hits.map((hit) => hit.id)).toEqual(["d1"]);
  });

  it("没有可用的词时返回空", () => {
    expect(index.search("？！", { limit: 5 })).toEqual([]);
  });
});

describe("createMemorySearch", () => {
  it("版本不变时复用，版本变了才重读", () => {
    let reads = 0;
    let version = 1;
    const search = createMemorySearch({
      read: () => {
        reads += 1;
        return data;
      },
      version: () => version,
    });
    search("船期", { limit: 1 });
    search("合同", { limit: 1 });
    expect(reads).toBe(1);
    version = 2;
    search("合同", { limit: 1 });
    expect(reads).toBe(2);
  });

  it("没有版本时按 TTL 重读", () => {
    let reads = 0;
    let now = 0;
    const search = createMemorySearch({
      read: () => {
        reads += 1;
        return data;
      },
      nowMs: () => now,
    });
    search("船期", { limit: 1 });
    now += MEMORY_INDEX_TTL_MS;
    search("船期", { limit: 1 });
    expect(reads).toBe(1);
    now += 1;
    search("船期", { limit: 1 });
    expect(reads).toBe(2);
  });
});
