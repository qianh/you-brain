import { describe, expect, it } from "bun:test";

import type { LlmBackend, LlmCompleteRequest } from "../../src/llm/types.js";
import {
  RECALL_CONSIDERED_CURSOR,
  RECALL_RETRY_DELAYS_MS,
  RECALL_SYSTEM_PROMPT,
  RecallService,
  recallHistoryId,
  recallReminderId,
  type RecallHistoryItem,
  type RecallLogEntry,
  type RecallPorts,
  type RecallReplyItem,
} from "../../src/recall/index.js";
import type { CandidateTopic } from "../../src/refine/types.js";
import type { ReminderRecord } from "../../src/store/types.js";
import type { TopicBook } from "../../src/topics/types.js";
import { sessionKey } from "../topics/helpers.js";
import { CURRENT, OLD, event, recallBook } from "./fixture.js";

const START = Date.parse("2026-11-16T08:00:00.000Z");
const MIN = 60_000;
const SESSION = "claude-code:new-session";
const TOPIC = "topic-a";
const TURNS = ["海运运价预测这次改成按周重训怎么样"];
const SAY_NORMAL = JSON.stringify({ say: true, grade: "normal", text: "11-13 你说等 10 月数据到了再重训，还开着。", basisId: "todo:todo-1" });
const SAY_IMPORTANT = JSON.stringify({ say: true, grade: "important", text: "11-08 你定的是按月重训，理由是周数据噪声太大。", basisId: "conclusion:con-1" });
const SILENT = JSON.stringify({ say: false });

const topics: CandidateTopic[] = [
  { topicId: TOPIC, name: "海运运价预测", aliases: ["运价"], summary: "预测海运运价", zone: "active" },
];

const HISTORY_ITEMS: RecallHistoryItem[] = [
  {
    id: recallHistoryId(OLD),
    sessionKey: OLD,
    day: "2026-11-08",
    title: "运价预测讨论",
    text: "我想预测海运运价。欧洲线的基差很大，10 月的数据还没到手，先按月聚合试试。",
  },
];

type Reply = string | Error;

function setup(
  replies: Reply[],
  options: {
    muted?: boolean;
    llmMissing?: boolean;
    emitFails?: boolean;
    history?: RecallHistoryItem[] | Error;
    topicReplies?: RecallReplyItem[];
    similar?: (text: string) => Promise<readonly string[]>;
    repo?: (sessionKey: string) => Promise<readonly string[]>;
    book?: () => TopicBook;
  } = {},
) {
  let now = START;
  const requests: { at: number; request: LlmCompleteRequest }[] = [];
  const emitted: Parameters<RecallPorts["emit"]>[0][] = [];
  const resolved: { reminderId: string; topicId: string | null }[] = [];
  const logs: RecallLogEntry[] = [];
  const reminders: ReminderRecord[] = [];
  const cursor = new Map<string, string>();
  const llm: LlmBackend = {
    id: "fake",
    descriptor: { provider: "claude-cli", kind: "cli", model: "fake", baseUrl: "", jsonMode: "none", requiresApiKey: false } as never,
    async complete(request) {
      requests.push({ at: now, request });
      const reply = replies.shift();
      if (reply === undefined) throw new Error("没有预设的回复");
      if (reply instanceof Error) throw reply;
      return reply;
    },
    async test() {},
  };
  const ports: RecallPorts = {
    llm: () => (options.llmMissing ? null : llm),
    book: options.book ?? (() => recallBook()),
    candidateTopics: () => topics,
    sessionUpdatedAt: () => ({}),
    reminders: () => reminders,
    topicMuted: () => options.muted === true,
    async history() {
      if (options.history instanceof Error) throw options.history;
      return options.history ?? [];
    },
    replies: () => options.topicReplies ?? [],
    ...(options.similar ? { similarSessions: options.similar } : {}),
    ...(options.repo ? { repoSessions: options.repo } : {}),
    async emit(data) {
      if (options.emitFails) throw new Error("写事件失败");
      emitted.push(data);
      reminders.push({ ...data, sessionKey: data.sessionKey ?? null, status: "active", until: null, issuedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
    },
    async resolve(data) {
      resolved.push(data);
      const target = reminders.find((item) => item.reminderId === data.reminderId);
      if (target) target.status = "done";
    },
    cursors: { get: (key) => cursor.get(key) ?? null, set: (key, value) => void cursor.set(key, value) },
    log: (entry) => void logs.push(entry),
    nowMs: () => now,
    timeZone: () => "Asia/Shanghai",
  };
  const service = new RecallService(ports);
  return {
    service,
    requests,
    emitted,
    resolved,
    logs,
    reminders,
    cursor,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("RecallService", () => {
  it("提到旧话题时发出提醒，正文原样来自模型，记录一行 issued", async () => {
    const t = setup([SAY_NORMAL]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    expect(t.service.pending()).toBe(1);
    await t.service.tick();
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.request.system).toBe(RECALL_SYSTEM_PROMPT);
    expect(t.emitted).toEqual([
      {
        reminderId: recallReminderId(SESSION, TOPIC),
        kind: "recall",
        topicId: TOPIC,
        text: "11-13 你说等 10 月数据到了再重训，还开着。",
        recall: { grade: "normal" },
        sessionKey: OLD,
      },
    ]);
    expect(t.logs.at(-1)).toMatchObject({ outcome: "issued", grade: "normal", kind: "recall", topicId: TOPIC });
    expect(t.service.pending()).toBe(0);
  });

  it("会话变了但没有新的用户发言时不入队", async () => {
    const t = setup([SILENT]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    expect(t.service.pending()).toBe(1);
    await t.service.tick();
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    expect(t.service.pending()).toBe(0);
    expect(t.requests).toHaveLength(1);
  });

  it("模型说不说 → 记为已考虑，同一会话同一话题不再调用模型", async () => {
    const t = setup([SILENT]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.logs.at(-1)?.outcome).toBe("silent");
    expect(JSON.parse(t.cursor.get(RECALL_CONSIDERED_CURSOR) as string)).toHaveLength(1);
    t.service.consider({ sessionKey: SESSION, userTurns: [...TURNS, "海运运价预测还要加上港口拥堵"] });
    expect(t.service.pending()).toBe(0);
    expect(t.requests).toHaveLength(1);
  });

  it("模型出错 → 1、5、30 分钟各重试一次，之后放弃且未记为已考虑", async () => {
    const t = setup([new Error("超时"), new Error("超时"), new Error("超时"), new Error("超时")]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    const delays = [0, ...RECALL_RETRY_DELAYS_MS];
    for (let index = 0; index < delays.length; index += 1) {
      if (index > 0) {
        // 没到点不跑
        t.advance((delays[index] as number) - 1);
        await t.service.tick();
        expect(t.requests).toHaveLength(index);
        t.advance(1);
      }
      await t.service.tick();
      expect(t.requests).toHaveLength(index + 1);
    }
    expect(t.requests.map((item) => item.at - START)).toEqual([0, 1 * MIN, 6 * MIN, 36 * MIN]);
    expect(t.logs.map((item) => item.outcome)).toEqual(["failed", "failed", "failed", "gave-up"]);
    expect(t.service.pending()).toBe(0);
    expect(t.cursor.has(RECALL_CONSIDERED_CURSOR)).toBe(false);
  });

  it("放弃后同一会话有新发言会重新入队", async () => {
    const t = setup(Array.from({ length: 4 }, () => new Error("超时")));
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    for (const delay of [0, ...RECALL_RETRY_DELAYS_MS]) {
      t.advance(delay);
      await t.service.tick();
    }
    expect(t.service.pending()).toBe(0);
    t.service.consider({ sessionKey: SESSION, userTurns: [...TURNS, "海运运价预测再问一句"] });
    expect(t.service.pending()).toBe(1);
  });

  it("重试成功后照常发出，档位和结果按重试时的情况判定", async () => {
    const t = setup([new Error("超时"), SAY_IMPORTANT]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    t.advance(MIN);
    await t.service.tick();
    expect(t.emitted).toHaveLength(1);
    expect(t.emitted[0]?.kind).toBe("recall");
    expect(t.logs.map((item) => item.outcome)).toEqual(["failed", "issued"]);
  });

  it("提醒已存在时不再发第二次", async () => {
    const t = setup([SAY_NORMAL]);
    t.reminders.push({
      reminderId: recallReminderId(SESSION, TOPIC),
      kind: "recall",
      topicId: TOPIC,
      sessionKey: null,
      text: "已有",
      status: "active",
      until: null,
      issuedAt: new Date(START - MIN).toISOString(),
      updatedAt: new Date(START - MIN).toISOString(),
    });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.emitted).toHaveLength(0);
    expect(t.logs.at(-1)?.outcome).toBe("duplicate");
  });

  /** 前三次调用失败，第四次在 36 分钟时才有结果。 */
  async function runToFourthCall(t: ReturnType<typeof setup>, beforeLast?: () => void) {
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    for (const delay of RECALL_RETRY_DELAYS_MS.slice(0, 2)) {
      await t.service.tick();
      t.advance(delay);
    }
    await t.service.tick();
    t.advance(RECALL_RETRY_DELAYS_MS[2]);
    beforeLast?.();
    await t.service.tick();
  }

  it("一般档晚于 5 分钟且会话没有新发言 → 照常发 recall 弹通知", async () => {
    const t = setup([new Error("超时"), new Error("超时"), new Error("超时"), SAY_NORMAL]);
    await runToFourthCall(t);
    expect(t.emitted.map((item) => item.kind)).toEqual(["recall"]);
    expect(t.logs.at(-1)).toMatchObject({ outcome: "issued", kind: "recall", reason: "ok" });
  });

  it("发出新提醒时，同一话题还开着的旧提醒（早于冷却期）被自动关闭", async () => {
    const t = setup([SAY_NORMAL]);
    t.reminders.push({
      reminderId: "recall:stale",
      kind: "recall",
      topicId: TOPIC,
      sessionKey: null,
      text: "Task 5 还没提交，先别打包安装。",
      status: "open",
      until: null,
      issuedAt: new Date(START - 25 * 60 * MIN).toISOString(),
      updatedAt: new Date(START - 2 * 60 * MIN).toISOString(),
    });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.resolved).toEqual([{ reminderId: "recall:stale", topicId: TOPIC }]);
    expect(t.logs.at(-2)).toMatchObject({ outcome: "superseded" });
  });

  it("别的话题、已处理或非聊到时的提醒不被自动关闭", async () => {
    const t = setup([SAY_NORMAL]);
    for (const extra of [
      { reminderId: "recall:other-topic", kind: "recall", topicId: "t-other", status: "open" },
      { reminderId: "recall:done", kind: "recall", topicId: TOPIC, status: "done" },
      { reminderId: "daily:1", kind: "daily", topicId: TOPIC, status: "open" },
    ] as const) {
      t.reminders.push({
        reminderId: extra.reminderId,
        kind: extra.kind,
        topicId: extra.topicId,
        sessionKey: null,
        text: "x",
        status: extra.status,
        until: null,
        issuedAt: new Date(START - 2 * 60 * MIN).toISOString(),
        updatedAt: new Date(START - 2 * 60 * MIN).toISOString(),
      });
    }
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.resolved).toEqual([]);
  });

  it("重要档在同样情况下发 recall", async () => {
    const t = setup([new Error("超时"), new Error("超时"), new Error("超时"), SAY_IMPORTANT]);
    await runToFourthCall(t);
    expect(t.emitted.map((item) => item.kind)).toEqual(["recall"]);
    expect(t.logs.at(-1)).toMatchObject({ outcome: "issued", grade: "important", kind: "recall" });
  });

  it("一般档被冷却压下时不发，记 suppressed 并记为已考虑", async () => {
    const t = setup([SAY_NORMAL]);
    t.reminders.push({
      reminderId: "recall:other",
      kind: "recall",
      topicId: TOPIC,
      sessionKey: null,
      text: "早先的",
      status: "dismissed",
      until: null,
      issuedAt: new Date(START - 2 * 60 * MIN).toISOString(),
      updatedAt: new Date(START - 2 * 60 * MIN).toISOString(),
    });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.emitted).toHaveLength(0);
    expect(t.logs.at(-1)).toMatchObject({ outcome: "suppressed", reason: "topic-cooldown", grade: "normal" });
    expect(t.cursor.has(RECALL_CONSIDERED_CURSOR)).toBe(true);
  });

  it("话题被静音时不调用模型", async () => {
    const t = setup([SAY_NORMAL], { muted: true });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    expect(t.service.pending()).toBe(0);
    await t.service.tick();
    expect(t.requests).toHaveLength(0);
    expect(t.logs.at(-1)?.outcome).toBe("muted");
  });

  it("匹配不上话题时不调用模型", async () => {
    const t = setup([SAY_NORMAL]);
    t.service.consider({ sessionKey: SESSION, userTurns: ["今天中午吃什么"] });
    expect(t.service.pending()).toBe(0);
    expect(t.logs.at(-1)?.outcome).toBe("no-topic");
  });

  it("llm 不可用时按失败处理并重试", async () => {
    const t = setup([], { llmMissing: true });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.logs.at(-1)).toMatchObject({ outcome: "failed" });
    expect(t.service.pending()).toBe(1);
  });

  it("写事件失败按失败处理，不记为已考虑", async () => {
    const t = setup([SAY_NORMAL], { emitFails: true });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.logs.at(-1)?.outcome).toBe("failed");
    expect(t.service.pending()).toBe(1);
    expect(t.cursor.has(RECALL_CONSIDERED_CURSOR)).toBe(false);
  });

  it("模型输出不合规（超长正文）按失败重试，不截断硬发", async () => {
    const long = JSON.stringify({ say: true, grade: "normal", text: "字".repeat(61), basisId: "todo:todo-1" });
    const t = setup([long, SAY_NORMAL]);
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.emitted).toHaveLength(0);
    t.advance(MIN);
    await t.service.tick();
    expect(t.emitted).toHaveLength(1);
  });

  it("consider 与 tick 在端口抛错时不向外抛", async () => {
    const ports: RecallPorts = {
      llm: () => { throw new Error("x"); },
      book: () => { throw new Error("x"); },
      candidateTopics: () => { throw new Error("x"); },
      sessionUpdatedAt: () => { throw new Error("x"); },
      reminders: () => { throw new Error("x"); },
      topicMuted: () => { throw new Error("x"); },
      history: async () => { throw new Error("x"); },
      replies: () => { throw new Error("x"); },
      emit: async () => { throw new Error("x"); },
      resolve: async () => { throw new Error("x"); },
      cursors: { get: () => { throw new Error("x"); }, set: () => { throw new Error("x"); } },
      log: () => { throw new Error("x"); },
      nowMs: () => START,
      timeZone: () => "Asia/Shanghai",
    };
    const service = new RecallService(ports);
    expect(() => service.consider({ sessionKey: SESSION, userTurns: TURNS })).not.toThrow();
    await expect(service.tick()).resolves.toBeUndefined();
  });

  it("历史会话片段进入提示词，模型引用片段 id 时提醒记下那段会话", async () => {
    const say = JSON.stringify({
      say: true,
      grade: "normal",
      text: "11-08 那次你说欧洲线基差大，先按月聚合，现在改周要慎重。",
      basisId: HISTORY_ITEMS[0]?.id,
    });
    const t = setup([say], { history: HISTORY_ITEMS });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    const user = t.requests[0]?.request.user ?? "";
    expect(user).toContain("## 历史会话片段");
    expect(user).toContain(`[${HISTORY_ITEMS[0]?.id}]`);
    expect(user).toContain("我想预测海运运价");
    expect(t.emitted).toEqual([
      {
        reminderId: recallReminderId(SESSION, TOPIC),
        kind: "recall",
        topicId: TOPIC,
        text: expect.any(String),
        recall: { grade: "normal" },
        sessionKey: OLD,
      },
    ]);
  });

  it("历史端口失败不阻塞提醒，提示词里历史为空", async () => {
    const t = setup([SAY_NORMAL], { history: new Error("读不了") });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    expect(t.emitted).toHaveLength(1);
    expect(t.requests[0]?.request.user).not.toContain("## 历史会话片段\n\n[");
    expect(t.requests[0]?.request.user).toContain("## 历史会话片段");
  });

  it("本话题的回复作为上下文进入提示词", async () => {
    const t = setup([SILENT], {
      topicReplies: [{ day: "2026-11-14", text: "重训的事这个月底再说" }],
    });
    t.service.consider({ sessionKey: SESSION, userTurns: TURNS });
    await t.service.tick();
    const user = t.requests[0]?.request.user ?? "";
    expect(user).toContain("他回复过：重训的事这个月底再说");
    expect(user).toContain("2026-11-14");
    expect(t.logs.at(-1)?.outcome).toBe("silent");
  });

  describe("会话还没有话题", () => {
    const OTHER = sessionKey(2);
    const UNRELATED = "今天先看一下这个报错";
    /** OLD 与 OTHER 都在话题 A；可选地把当前会话也归进某个话题。 */
    function bookWith(current?: string) {
      return recallBook([
        event("session.refined", { sessionKey: OTHER, fileId: "f2", source: "codex", title: "运价回测", summary: "", refinedUpTo: 2 }, "2026-11-09T05:00:00.000Z"),
        event("topic.assigned", { topicId: "topic-a", sessionKey: OTHER }, "2026-11-09T05:00:01.000Z"),
        ...(current
          ? [
              event("session.refined", { sessionKey: CURRENT, fileId: "f9", source: "claude-code", title: "新会话", summary: "", refinedUpTo: 1 }, "2026-11-16T08:05:00.000Z"),
              event("topic.assigned", { topicId: current, sessionKey: CURRENT }, "2026-11-16T08:05:01.000Z"),
            ]
          : []),
      ]);
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("文本匹配不上时，用相似会话所在的话题", async () => {
      const queries: string[] = [];
      const t = setup([SAY_NORMAL], {
        book: () => bookWith(),
        similar: async (text) => {
          queries.push(text);
          return [CURRENT, OLD, OTHER];
        },
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      expect(queries).toEqual([UNRELATED]);
      expect(t.service.pending()).toBe(1);
      await t.service.tick();
      expect(t.emitted).toHaveLength(1);
      expect(t.emitted[0]?.topicId).toBe(TOPIC);
    });

    it("同一会话猜到话题后，后续发言不再重复检索", async () => {
      let searches = 0;
      const t = setup([SILENT], {
        book: () => bookWith(),
        similar: async () => {
          searches += 1;
          return [OLD, OTHER];
        },
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED, "再看一下"] });
      await settle();
      expect(searches).toBe(1);
      expect(t.service.pending()).toBe(1);
    });

    it("相似会话投票不够时记 no-topic，之后提炼给出话题再判断一次", async () => {
      let placed = false;
      const t = setup([SAY_NORMAL], {
        book: () => bookWith(placed ? "topic-a" : undefined),
        similar: async () => [OLD],
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      expect(t.service.pending()).toBe(0);
      expect(t.logs.at(-1)).toMatchObject({ outcome: "no-topic" });
      await t.service.tick();
      expect(t.requests).toHaveLength(0);
      placed = true;
      t.advance(6 * MIN);
      await t.service.tick();
      expect(t.requests).toHaveLength(1);
      expect(t.emitted[0]?.topicId).toBe(TOPIC);
    });

    /** OLD、OTHER 和另外三个会话都在话题 A，同一个工作目录。 */
    const SAME_DIR = [OLD, OTHER, sessionKey(10), sessionKey(11), sessionKey(12)];
    function bookWithDir() {
      return recallBook([
        ...SAME_DIR.slice(1).flatMap((key, index) => [
          event("session.refined", { sessionKey: key, fileId: `d${index}`, source: "codex", title: "运价", summary: "", refinedUpTo: 2 }, "2026-11-09T05:00:00.000Z"),
          event("topic.assigned", { topicId: "topic-a", sessionKey: key }, "2026-11-09T05:00:01.000Z"),
        ]),
      ]);
    }

    it("相似会话也认不出时，按同一工作目录里多数会话的话题，并记下是怎么认出的", async () => {
      const asked: string[] = [];
      const t = setup([SAY_NORMAL], {
        book: bookWithDir,
        similar: async () => [],
        repo: async (key) => {
          asked.push(key);
          return [CURRENT, ...SAME_DIR];
        },
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      expect(asked).toEqual([CURRENT]);
      await t.service.tick();
      expect(t.emitted[0]?.topicId).toBe(TOPIC);
      expect(t.logs.at(-1)).toMatchObject({ outcome: "issued", via: "repo" });
    });

    it("相似会话认出了就不看工作目录", async () => {
      let asked = 0;
      const t = setup([SILENT], {
        book: bookWithDir,
        similar: async () => [OLD, OTHER],
        repo: async () => {
          asked += 1;
          return SAME_DIR;
        },
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      await t.service.tick();
      expect(asked).toBe(0);
      expect(t.logs.at(-1)).toMatchObject({ outcome: "silent", via: "similar" });
    });

    it("提炼给出的话题与猜的不同时，按提炼的话题再判断一次", async () => {
      let placed = false;
      const t = setup([SILENT, SILENT], {
        book: () => bookWith(placed ? "topic-c" : undefined),
        similar: async () => [OLD, OTHER],
      });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      await settle();
      await t.service.tick();
      expect(t.logs.at(-1)).toMatchObject({ outcome: "silent", topicId: TOPIC });
      placed = true;
      await t.service.tick();
      expect(t.logs.at(-1)).toMatchObject({ outcome: "no-memory", topicId: "topic-c" });
    });

    it("超过 30 分钟还没被提炼就不再等", async () => {
      let placed = false;
      const t = setup([SAY_NORMAL], { book: () => bookWith(placed ? "topic-a" : undefined) });
      t.service.consider({ sessionKey: CURRENT, userTurns: [UNRELATED] });
      expect(t.logs.at(-1)).toMatchObject({ outcome: "no-topic" });
      t.advance(31 * MIN);
      placed = true;
      await t.service.tick();
      expect(t.requests).toHaveLength(0);
      expect(t.service.pending()).toBe(0);
    });
  });
});
