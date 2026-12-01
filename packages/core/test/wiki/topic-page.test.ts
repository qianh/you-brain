import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LlmBackend, LlmCompleteRequest } from "../../src/llm/types.js";
import type { ConclusionRecord, TodoRecord, TopicRecord } from "../../src/store/types.js";
import {
  TOPIC_PAGE_BUDGET_BYTES,
  batchLines,
  buildTopicPage,
  checkTopicPage,
  collectTopicPageInput,
  numberConclusions,
  redactTopicPage,
  renderTopicPage,
  publishedTopicPage,
  readTopicPage,
  renderTopicPageRefs,
  topicPageStem,
  topicPagesSuperseded,
} from "../../src/wiki/index.js";

function topic(topicId: string, name: string, mergedInto: string | null = null): TopicRecord {
  return {
    topicId,
    name,
    aliases: mergedInto ? [] : ["合同比对"],
    status: "active",
    statusBy: "auto",
    summary: "合同比对与审批",
    nextStep: "",
    lastActive: null,
    mergedInto,
    createdTs: null,
    lastUserOpAt: null,
    lastContentAt: null,
    userLocked: false,
  };
}

function conclusion(id: string, topicId: string, ts: string, text: string): ConclusionRecord {
  return { conclusionId: id, topicId, sessionKey: `s-${id}`, ts, text };
}

function todo(id: string, topicId: string, status: TodoRecord["status"]): TodoRecord {
  return { todoId: id, topicId, sessionKey: `s-${id}`, text: `待办 ${id}`, status, statusBy: "auto", confidence: 0.9, ts: "2026-11-10T00:00:00.000Z", userLocked: false };
}

const data = {
  topics: [topic("t-legal", "法务合同系统"), topic("t-old", "合同比对旧话题", "t-legal"), topic("t-x", "无关")],
  conclusions: [
    conclusion("k3", "t-legal", "2026-11-03T00:00:00.000Z", "报告改用左右对照"),
    conclusion("k1", "t-old", "2026-10-01T00:00:00.000Z", "报告用上下对照"),
    conclusion("k2", "t-x", "2026-10-02T00:00:00.000Z", "无关结论"),
  ],
  todos: [todo("d1", "t-old", "open"), todo("d2", "t-legal", "done")],
};

describe("collectTopicPageInput", () => {
  it("从被合并的话题也能定位到最终话题，结论按时间排、只取开放待办", () => {
    const page = collectTopicPageInput({ topicId: "t-old", ...data });
    expect(page?.topic.topicId).toBe("t-legal");
    expect(page?.conclusions.map((item) => item.conclusionId)).toEqual(["k1", "k3"]);
    expect(page?.openTodos.map((item) => item.todoId)).toEqual(["d1"]);
  });

  it("话题不存在时返回 null", () => {
    expect(collectTopicPageInput({ topicId: "nope", ...data })).toBeNull();
  });
});

describe("numberConclusions / batchLines", () => {
  it("编号从最早的结论开始，并记下出处", () => {
    const page = collectTopicPageInput({ topicId: "t-legal", ...data });
    const numbered = numberConclusions(page?.conclusions ?? []);
    expect(numbered.lines).toEqual(["[c1] 2026-10-01 报告用上下对照", "[c2] 2026-11-03 报告改用左右对照"]);
    expect(numbered.refs.get("c2")).toEqual({ conclusionId: "k3", sessionKey: "s-k3", day: "2026-11-03" });
  });

  it("按字数分批，单条超长也自成一批", () => {
    expect(batchLines(["aaaa", "bbbb", "cccc"], 10)).toEqual([["aaaa", "bbbb"], ["cccc"]]);
    expect(batchLines(["x".repeat(20)], 10)).toEqual([["x".repeat(20)]]);
  });
});

describe("checkTopicPage", () => {
  const refs = new Map([["c1", { conclusionId: "k1", sessionKey: "s", day: "2026-10-01" }]]);

  it("合格的页面没有问题", () => {
    expect(checkTopicPage("## 一句话\n合同比对。\n\n## 当前口径\n- 报告用上下对照 [c1]", refs)).toEqual([]);
  });

  it("拦下不存在的编号、没标依据的要点、一级标题和超预算", () => {
    const problems = checkTopicPage(`# 标题\n## 当前口径\n- 没有依据\n- 编错了 [c9]\n${"字".repeat(TOPIC_PAGE_BUDGET_BYTES)}`, refs);
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toContain("c9");
    expect(problems.join("\n")).toContain("没有依据");
    expect(problems.join("\n")).toContain("现在各小节：「当前口径」");
  });
});

function fakeLlm(replies: string[]): LlmBackend & { requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = [];
  return {
    id: "fake",
    descriptor: { provider: "claude-cli", kind: "cli", model: "fake", baseUrl: "", jsonMode: "none", requiresApiKey: false } as never,
    requests,
    async complete(request) {
      requests.push(request);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("没有预设的回复");
      return reply;
    },
    async test() {},
  };
}

describe("buildTopicPage", () => {
  const page = collectTopicPageInput({ topicId: "t-legal", ...data });
  if (!page) throw new Error("fixture");

  it("通过检查时一次成型，丢掉不存在的取代编号", async () => {
    const llm = fakeLlm([
      JSON.stringify({ page: "## 一句话\n合同比对系统。\n\n## 当前口径\n- 报告用左右对照 [c2]\n\n## 已推翻\n- 上下对照 → 左右对照 [c1][c2]", superseded: ["c1", "c99"] }),
    ]);
    const result = await buildTopicPage({ llm, page });
    expect(result.problems).toEqual([]);
    expect(result.superseded).toEqual(["c1"]);
    expect(result.calls).toBe(1);
    expect(llm.requests[0]?.user).toContain("[c1] 2026-10-01 报告用上下对照");
    expect(llm.requests[0]).toMatchObject({ stream: true, reasoningEffort: "low" });
  });

  it("没通过检查时带着问题再改一次", async () => {
    const llm = fakeLlm([
      JSON.stringify({ page: "## 当前口径\n- 没写依据", superseded: [] }),
      JSON.stringify({ page: "## 一句话\n合同比对。\n\n## 当前口径\n- 报告用左右对照 [c2]", superseded: ["c1"] }),
    ]);
    const result = await buildTopicPage({ llm, page });
    expect(result.problems).toEqual([]);
    expect(result.calls).toBe(2);
    expect(llm.requests[1]?.user).toContain("上一版没有通过检查");
    expect(llm.requests[0]?.reasoningEffort).toBe("low");
    expect(llm.requests[1]?.reasoningEffort).toBe("medium");
  });

  it("两轮修正后仍不过检查时，返回剩下的问题", async () => {
    const bad = JSON.stringify({ page: "## 当前口径\n- 没写依据", superseded: [] });
    const llm = fakeLlm([bad, bad, bad]);
    const result = await buildTopicPage({ llm, page });
    expect(result.calls).toBe(3);
    expect(result.problems.join("")).toContain("没有标依据编号");
  });

  it("从草稿继续：不重读结论，只修正；丢了的被取代编号按「已推翻」重建", async () => {
    const llm = fakeLlm([JSON.stringify({ page: "## 一句话\n合同比对。\n\n## 当前口径\n- 左右对照 [c2]\n\n## 已推翻\n- 上下 → 左右 [c1][c2]", superseded: ["c1"] })]);
    const result = await buildTopicPage({
      llm,
      page,
      resume: { body: "## 一句话\n合同比对。\n\n## 当前口径\n- 左右对照 [c2]\n\n## 已推翻\n- 上下 → 左右 [c1][c2]", superseded: null },
    });
    expect(result.calls).toBe(1);
    expect(result.superseded).toEqual(["c1"]);
    expect(llm.requests[0]?.user).not.toContain("[c1] 2026-10-01");
    expect(llm.requests[0]?.user).toContain("按页面「已推翻」一节重新给出");
    expect(llm.requests[0]?.user).toContain("这一轮没有新的结论");
  });

  it("从草稿继续：草稿已合格且编号齐全时不调模型", async () => {
    const llm = fakeLlm([]);
    const result = await buildTopicPage({ llm, page, resume: { body: "## 一句话\n合同比对。\n\n## 当前口径\n- 左右对照 [c2]", superseded: ["c1", "c9"] } });
    expect(result).toMatchObject({ calls: 0, problems: [], superseded: ["c1"] });
  });

  it("渲染：程序写标题和开放待办，出处文件记下被取代的结论 id", async () => {
    const llm = fakeLlm([JSON.stringify({ page: "## 一句话\n合同比对。\n\n## 当前口径\n- 左右对照 [c2]", superseded: ["c1"] })]);
    const result = await buildTopicPage({ llm, page });
    const markdown = renderTopicPage({ page, result, day: "2026-12-01", refsFile: "t-legal.refs.json" });
    expect(markdown.startsWith("# 法务合同系统\n\n> 话题页 · 更新 2026-12-01 · 依据 2 条结论，其中 1 条已被取代")).toBe(true);
    expect(markdown).toContain("## 开放待办\n- 待办 d1（2026-11-10）");
    const refs = JSON.parse(renderTopicPageRefs({ page, result, day: "2026-12-01" }));
    expect(refs.superseded).toEqual(["k1"]);
    expect(refs.refs.c2.sessionKey).toBe("s-k3");
  });
});

describe("要点长度", () => {
  const refs = new Map([["c1", { conclusionId: "k1", sessionKey: "s", day: "2026-10-01" }]]);

  it("超过 120 字的要点算问题，编号不计字数", () => {
    expect(checkTopicPage(`## 当前口径\n- ${"字".repeat(120)} [c1]`, refs)).toEqual([]);
    const problems = checkTopicPage(`## 当前口径\n- ${"长".repeat(121)} [c1]`, refs);
    expect(problems.join("")).toContain("1 条要点超过 120 字");
    expect(problems.join("")).toContain("121 字");
  });
});

describe("publishedTopicPage", () => {
  it("取出模型写的部分（保留编号），把被取代的结论 id 换回编号", () => {
    const markdown = "# 法务合同系统\n\n> 话题页 · 更新\n\n## 一句话\n合同比对。\n\n## 已推翻\n- 上下 → 左右 [c1][c2]\n\n## 开放待办\n- 补测试\n";
    const refs = JSON.stringify({ refs: { c1: { conclusionId: "k1" }, c2: { conclusionId: "k3" } }, superseded: ["k1", "gone"] });
    expect(publishedTopicPage(markdown, refs)).toEqual({ body: "## 一句话\n合同比对。\n\n## 已推翻\n- 上下 → 左右 [c1][c2]", superseded: ["c1"] });
    expect(publishedTopicPage("# 只有标题\n", refs)).toBeNull();
  });
});

describe("敏感信息", () => {
  const refs = new Map([["c1", { conclusionId: "k1", sessionKey: "s", day: "2026-10-01" }]]);

  it("IP 和本机路径直接遮盖", () => {
    expect(redactTopicPage("中转在 203.0.113.7，代码在 /Users/alice/code/x")).toBe("中转在 <IP>，代码在 ~/code/x");
  });

  it("邮箱、手机号、密钥算问题，要模型删掉", () => {
    const problems = checkTopicPage("## 当前口径\n- 联系 a@b.com，电话 13812345678 [c1]", refs);
    expect(problems.join("")).toContain("邮箱");
    expect(problems.join("")).toContain("手机号");
  });
});

describe("topicPageStem", () => {
  it("只保留安全字符", () => {
    expect(topicPageStem("topic:a/b 中")).toBe("topic_a_b__");
  });
});

describe("读取话题页", () => {
  it("按话题 id 找页面和被取代的结论；所有页面的被取代结论合在一起", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-"));
    writeFileSync(join(dir, "t-legal.md"), "# 法务合同系统\n");
    writeFileSync(join(dir, "t-legal.refs.json"), JSON.stringify({ day: "2026-12-01", refs: {}, superseded: ["k1"] }));
    writeFileSync(join(dir, "t-x.refs.json"), JSON.stringify({ superseded: ["k9"] }));
    writeFileSync(join(dir, "broken.refs.json"), "{");
    expect(readTopicPage(dir, "t-legal")).toEqual({ markdown: "# 法务合同系统\n", day: "2026-12-01", superseded: ["k1"] });
    expect(readTopicPage(dir, "nope")).toBeNull();
    expect([...topicPagesSuperseded(dir)].sort()).toEqual(["k1", "k9"]);
    expect(topicPagesSuperseded(join(dir, "missing")).size).toBe(0);
  });
});
