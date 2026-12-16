import { describe, expect, it } from "bun:test";
import { PROTOCOL_VERSION, isUlid, type RefineOutput } from "@you-brain/protocol";

import { LlmRequestError } from "../../src/llm/errors.js";
import type { LlmBackend } from "../../src/llm/types.js";
import { refineSession } from "../../src/refine/run.js";
import type { RefineEventFactory, RefineIdSource, RefineSessionInput } from "../../src/refine/types.js";

const SESSION = "a".repeat(64);
const STAMP = "2026-07-19T01:00:00.000Z";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function fixedUlid(n: number): string {
  let value = n;
  const chars = Array.from({ length: 16 }, () => "0");
  for (let index = 15; index >= 0; index -= 1) {
    chars[index] = ALPHABET[value % 32] ?? "0";
    value = Math.floor(value / 32);
  }
  return `${"0".repeat(10)}${chars.join("")}`;
}

function factory(): RefineEventFactory {
  let seq = 1;
  return () => ({ ts: STAMP, device: "device-1", seq: seq++ });
}

function ids(): RefineIdSource {
  let event = 1;
  let conclusion = 1;
  let todo = 1;
  return {
    eventId: () => fixedUlid(event++),
    topicId: () => "topic-created",
    conclusionId: () => `conclusion-${conclusion++}`,
    todoId: () => `todo-new-${todo++}`,
  };
}

function backend(replies: string[]): LlmBackend & { calls: number } {
  let calls = 0;
  return {
    id: "fake",
    descriptor: {
      provider: "custom",
      kind: "openai-compatible",
      model: "fake",
      baseUrl: "http://fake",
      jsonMode: "json_object",
      requiresApiKey: false,
    },
    calls,
    async complete() {
      calls += 1;
      this.calls = calls;
      const reply = replies[calls - 1];
      if (reply === undefined) throw new Error("no more replies");
      if (reply.startsWith("THROW")) {
        throw new LlmRequestError("rate_limit", "请求被限流（HTTP 429）", { status: 429 });
      }
      return reply;
    },
    async test() {},
  };
}

function input(messages = ["先定目录名", "就叫 you-brain"]): RefineSessionInput {
  return {
    sessionKey: SESSION,
    fileId: "file-1",
    source: "codex",
    refinedUpTo: 3,
    messages: messages.map((text, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      text,
    })),
    previous: null,
    topics: [
      {
        topicId: "topic-1",
        name: "命名",
        aliases: ["naming"],
        summary: "目录怎么叫",
        zone: "active",
      },
    ],
    openTodos: [],
  };
}

const clean: RefineOutput = {
  title: "目录命名",
  summary: "决定使用 you-brain",
  topic: { action: "assign", topicId: "topic-1", name: "命名", aliases: [] },
  conclusions_added: ["目录名用 you-brain"],
  todos_added: [{ text: "补测试", confidence: 0.9 }],
  todos_completed: [],
};

describe("refine session", () => {
  it("keeps the source update time separate from the time the refine events were emitted", async () => {
    const sourceUpdatedAt = "2026-07-18T17:30:00.000Z";
    const result = await refineSession(backend([JSON.stringify(clean)]), { ...input(), sourceUpdatedAt }, {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.events.find(({ type }) => type === "conclusion.added")).toMatchObject({
      ts: STAMP, data: { occurredAt: sourceUpdatedAt },
    });
    expect(result.events.find(({ type }) => type === "todo.added")).toMatchObject({
      ts: STAMP, data: { occurredAt: sourceUpdatedAt },
    });
  });

  it("passes the refine timeout to the model call", async () => {
    const model = backend([JSON.stringify(clean)]);
    const seen: Array<number | undefined> = [];
    const original = model.complete.bind(model);
    model.complete = async (request) => {
      seen.push(request.timeoutMs);
      return original(request);
    };
    await refineSession(model, input(), { eventFactory: factory(), ids: ids(), timeoutMs: 180_000 });
    await refineSession(backend([JSON.stringify(clean)]), input(), { eventFactory: factory(), ids: ids() });
    expect(seen).toEqual([180_000]);
  });

  it("turns a fixed model response into a fixed event sequence", async () => {
    const model = backend([JSON.stringify(clean)]);
    const result = await refineSession(model, input(), {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(model.calls).toBe(1);
    expect(result).toEqual({
      status: "refined",
      output: {
        ...clean,
        topic: { action: "assign", topicId: "topic-1", name: "命名", aliases: ["naming"] },
      },
      events: [
        {
          v: PROTOCOL_VERSION,
          id: fixedUlid(1),
          ts: STAMP,
          device: "device-1",
          seq: 1,
          type: "session.refined",
          data: {
            sessionKey: SESSION,
            fileId: "file-1",
            source: "codex",
            title: "目录命名",
            summary: "决定使用 you-brain",
            refinedUpTo: 5,
          },
        },
        {
          v: PROTOCOL_VERSION,
          id: fixedUlid(2),
          ts: STAMP,
          device: "device-1",
          seq: 2,
          type: "topic.assigned",
          data: { topicId: "topic-1", sessionKey: SESSION },
        },
        {
          v: PROTOCOL_VERSION,
          id: fixedUlid(3),
          ts: STAMP,
          device: "device-1",
          seq: 3,
          type: "conclusion.added",
          data: {
            conclusionId: "conclusion-1",
            topicId: "topic-1",
            text: "目录名用 you-brain",
            sessionKey: SESSION,
          },
        },
        {
          v: PROTOCOL_VERSION,
          id: fixedUlid(4),
          ts: STAMP,
          device: "device-1",
          seq: 4,
          type: "todo.added",
          data: {
            todoId: "todo-new-1",
            topicId: "topic-1",
            text: "补测试",
            sessionKey: SESSION,
            confidence: 0.9,
          },
        },
      ],
    });
    expect(result.status === "refined" && result.events.every((event) => isUlid(event.id))).toBe(true);
  });

  it("corrects create, confidence, duplicate conclusions, and completed ids before emitting events", async () => {
    const raw = {
      title: "继续命名",
      summary: "沿用现有话题",
      topic: { action: "create", topicId: "", name: "  命名  ", aliases: ["新"] },
      conclusions_added: ["已有结论", "已有结论", "补了别名"],
      todos_added: [
        { text: "低置信", confidence: 0.5 },
        { text: "高置信", confidence: 0.8 },
      ],
      todos_completed: ["todo-1", "ghost", "todo-1"],
    };
    const model = backend(["```json\n" + JSON.stringify(raw) + "\n```"]);
    const result = await refineSession(
      model,
      {
        ...input(["再确认一次名字"]),
        refinedUpTo: 1,
        previous: {
          title: "旧标题",
          summary: "旧概要",
          conclusions: ["已有结论"],
          todos: [{ id: "todo-1", text: "写说明" }],
        },
        openTodos: [{ todoId: "todo-1", topicId: "topic-1", text: "写说明" }],
      },
      { eventFactory: factory(), ids: ids() },
    );
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.output.topic).toEqual({
      action: "assign",
      topicId: "topic-1",
      name: "命名",
      aliases: ["naming"],
    });
    expect(result.output.conclusions_added).toEqual(["补了别名"]);
    expect(result.output.todos_added).toEqual([{ text: "高置信", confidence: 0.8 }]);
    expect(result.output.todos_completed).toEqual(["todo-1"]);
    expect(result.events.map((event) => event.type)).toEqual([
      "session.refined",
      "topic.assigned",
      "conclusion.added",
      "todo.added",
      "todo.status_changed",
    ]);
    expect(result.events[0]?.data).toMatchObject({ refinedUpTo: 2 });
    expect(result.events[4]).toMatchObject({
      type: "todo.status_changed",
      data: { todoId: "todo-1", status: "done", by: "auto" },
    });
  });

  it("creates a topic when assign points at an unknown id", async () => {
    const model = backend([
      JSON.stringify({
        title: "新事情",
        summary: "和命名无关",
        topic: { action: "assign", topicId: "missing", name: "部署", aliases: [] },
        conclusions_added: [],
        todos_added: [],
        todos_completed: [],
      }),
    ]);
    const result = await refineSession(model, input(["怎么部署"]), {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.events.map((event) => event.type)).toEqual([
      "session.refined",
      "topic.created",
      "topic.assigned",
    ]);
    expect(result.events[1]).toMatchObject({
      type: "topic.created",
      data: { topicId: "topic-created", name: "部署", aliases: [] },
    });
    expect(result.events[2]).toMatchObject({
      type: "topic.assigned",
      data: { topicId: "topic-created", sessionKey: SESSION },
    });
  });

  it("retries a schema failure once and then returns a skip", async () => {
    const recovered = backend(["not json", JSON.stringify(clean)]);
    const recoveredResult = await refineSession(recovered, input(), {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(recovered.calls).toBe(2);
    expect(recoveredResult.status).toBe("refined");

    const failed = backend(["nope", "still nope"]);
    const failedResult = await refineSession(failed, input(), {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(failed.calls).toBe(2);
    expect(failedResult).toMatchObject({
      status: "skipped",
      reason: "invalid_output",
      attempts: 2,
    });
  });

  it("does not call the model when there are no new messages, and does not swallow transport errors", async () => {
    const idle = backend([]);
    const skipped = await refineSession(idle, input([]), {
      eventFactory: factory(),
      ids: ids(),
    });
    expect(idle.calls).toBe(0);
    expect(skipped).toEqual({
      status: "skipped",
      reason: "no_new_messages",
      attempts: 0,
      detail: "没有新增消息",
    });

    const failing = backend(["THROW"]);
    await expect(
      refineSession(failing, input(), { eventFactory: factory(), ids: ids() }),
    ).rejects.toMatchObject({ kind: "rate_limit" });
    expect(failing.calls).toBe(1);
  });

  it("records a session with nothing worth keeping without giving it a topic", async () => {
    const model = backend([
      JSON.stringify({
        ...clean,
        title: "回复 ok",
        topic: { action: "none", topicId: "", name: "", aliases: [] },
      }),
    ]);
    const result = await refineSession(model, input(), { eventFactory: factory(), ids: ids() });
    if (result.status !== "refined") throw new Error("expected refined");
    expect(result.events.map((event) => event.type)).toEqual(["session.refined"]);
  });

  it("brings an archived topic back when new work lands on it", async () => {
    const base = input();
    const archived = { ...base, topics: base.topics.map((topic) => ({ ...topic, archived: true })) };
    const result = await refineSession(backend([JSON.stringify(clean)]), archived, {
      eventFactory: factory(),
      ids: ids(),
    });
    if (result.status !== "refined") throw new Error("expected refined");
    expect(result.events.find((event) => event.type === "topic.status_changed")).toMatchObject({
      data: { topicId: "topic-1", status: "active", by: "auto" },
    });
  });

  it("shows the model the old topic that matches, past the recency window", async () => {
    let user = "";
    const model = backend([JSON.stringify(clean)]);
    const complete = model.complete.bind(model);
    model.complete = async (request) => {
      user = request.user;
      return complete(request);
    };
    const base = input(["GM2港口目录还要再修一下"]);
    const history = Array.from({ length: 40 }, (_, index) => ({
      topicId: `recent-${index}`,
      name: `最近话题${index}`,
      aliases: [],
      summary: "",
      zone: "history" as const,
      recency: 1_000 + index,
    }));
    await refineSession(
      model,
      {
        ...base,
        topics: [
          ...base.topics,
          ...history,
          { topicId: "port", name: "GM2港口目录接入", aliases: [], summary: "", zone: "history", recency: 1 },
        ],
      },
      { eventFactory: factory(), ids: ids() },
    );
    expect(user).toContain("GM2港口目录接入");
  });

  it("short-circuits unattended .raw.txt batch digest sessions without calling the model", async () => {
    const model = backend([]);
    const result = await refineSession(
      model,
      input(["只根据 2026-11-10/1400.raw.txt 整理拼车群日报", "已整理完成"]),
      { eventFactory: factory(), ids: ids() },
    );
    expect(model.calls).toBe(0);
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.output.topic.action).toBe("none");
    expect(result.events.map((event) => event.type)).toEqual(["session.refined"]);
  });

  it("advances refinedUpTo only by the messages fitted in the current budget", async () => {
    const model = backend([JSON.stringify(clean)]);
    const result = await refineSession(
      model,
      {
        ...input(["甲".repeat(30), "乙".repeat(50), "丙".repeat(20)]),
        refinedUpTo: 2,
      },
      { eventFactory: factory(), ids: ids(), charBudget: 45 },
    );
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.events[0]?.data).toMatchObject({ refinedUpTo: 3 });
  });

  it("short-circuits built-in CLI slash control sessions and scheduled raw-log digests without calling the model", async () => {
    const model = backend([]);
    const slash = await refineSession(
      model,
      input(["<command-message>clear</command-message>\n<command-name>/clear</command-name>", ""]),
      { eventFactory: factory(), ids: ids() },
    );
    expect(model.calls).toBe(0);
    expect(slash.status).toBe("refined");
    if (slash.status !== "refined") return;
    expect(slash.output.topic.action).toBe("none");

    const digest = await refineSession(
      model,
      input(["只根据指定时段的 raw 文本分析，不调用 wechat-cli，不读其他聊天，只覆盖写入该时段对应的 Markdown。", "已写入"]),
      { eventFactory: factory(), ids: ids() },
    );
    expect(model.calls).toBe(0);
    expect(digest.status).toBe("refined");
    if (digest.status !== "refined") return;
    expect(digest.output.topic.action).toBe("none");
  });

  it("short-circuits the reworded chat digest prompt (「不要再调用」「不要读其他」)", async () => {
    const model = backend([]);
    const prompt = [
      "你在整理微信群「拼车群」的一个时段。只根据文件 /Users/me/wechat-digest/2026-12-16/0900.raw.txt 里的文字做分析，不要再调用 wechat-cli，不要读其他聊天，不要改这个文件以外的任何文件。",
      "把分析写成 Markdown，用 write 工具覆盖保存到 /Users/me/wechat-digest/2026-12-16/0900.md。",
      "- 写完文件后不要再输出长文。",
    ].join("\n");
    const result = await refineSession(model, input([prompt, "已写入"]), { eventFactory: factory(), ids: ids() });
    expect(model.calls).toBe(0);
    expect(result.status).toBe("refined");
    if (result.status !== "refined") return;
    expect(result.output.topic.action).toBe("none");
  });

  it("still refines a troubleshooting request that mentions a log and overwriting", async () => {
    const model = backend([JSON.stringify(clean)]);
    await refineSession(
      model,
      input(["请分析 app.log，告诉我为什么覆盖保存失败，不要读其他文件。", "原因是权限不足"]),
      { eventFactory: factory(), ids: ids() },
    );
    expect(model.calls).toBe(1);
  });
});
