import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmBackend } from "../../src/llm/types.js";
import { createDingTalkChat, dwsTime, parseDingTalkChatPage } from "../../src/tasks/dingtalk-chat.js";
import { TaskService } from "../../src/tasks/service.js";
import type { TaskAutomationPort } from "../../src/tasks/types.js";

const unexpected = async (): Promise<never> => { throw new Error("unexpected side effect"); };
const message = (id: string, sender: string, text: string, createTime: string, sendType = "user") => ({
  messageId: id, openMessageId: id, sender, sendType, text, content: text, createTime, conversationId: "x", singleChat: false,
});

test("chat pages drop robot and empty messages and keep paging", () => {
  const page = parseDingTalkChatPage({ result: {
    conversationMessagesList: [
      { openConversationId: "g1", title: "项目群", singleChat: false, messages: [
        message("a", "张三", "明天前把报价发我", "2026-12-10 09:00:00"),
        message("b", "小黄鸭", "构建失败", "2026-12-10 09:01:00", "robot"),
        message("c", "李四", "  ", "2026-12-10 09:02:00"),
      ] },
      { openConversationId: "g2", title: "通知群", singleChat: false, messages: [message("d", "机器人", "日报", "2026-12-10 09:03:00", "robot")] },
    ],
    hasMore: true, nextCursor: "next",
  }, success: true });
  expect(page.nextCursor).toBe("next");
  expect(page.conversations).toHaveLength(1);
  expect(page.conversations[0]!.messages.map((row) => row.id)).toEqual(["a"]);
  expect(page.conversations[0]!.messages[0]!.at).toBe(Date.parse("2026-12-10T09:00:00"));
  expect(() => parseDingTalkChatPage({ result: { conversationMessagesList: [], hasMore: true, nextCursor: "same" } }, "same")).toThrow();
  expect(dwsTime(Date.parse("2026-12-10T09:05:07"))).toBe("2026-12-10 09:05:07");
});

test("chat todos are found only after opt-in, stay deduplicated, and queue as plan-first tasks", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "yb-dingtalk-chat-"));
  const calls: string[][] = [];
  const replies: string[] = [];
  const prompts: string[] = [];
  let now = Date.parse("2026-12-10T10:00:00.000Z");
  let messages: unknown[] = [message("m-1", "张三", "@钱宏 周五前把应付审批的方案发我", "2026-12-10 09:00:00"), message("m-2", "钱宏", "好的，我周四给你", "2026-12-10 09:05:00")];
  const chat = createDingTalkChat({ async run(args) {
    calls.push(args);
    if (args[0] === "auth") return { authenticated: true, user_name: "钱宏" };
    return { result: { conversationMessagesList: messages.length ? [{ openConversationId: "g1", title: "应付项目群", singleChat: false, messages }] : [], hasMore: false } };
  } });
  const llm: LlmBackend = {
    id: "fixture",
    descriptor: { kind: "openai-compatible", provider: "ollama", model: "fixture", baseUrl: "http://localhost:11434/v1", requiresApiKey: false, jsonMode: "json_schema" },
    async complete(request) {
      prompts.push(request.user);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("unexpected model call");
      return reply;
    },
    test: unexpected,
  };
  let model: LlmBackend = llm;
  const launches: Array<Parameters<TaskAutomationPort["start"]>[0]> = [];
  const service = new TaskService({
    dataDir, dingtalkChat: chat, meetingModel: () => model, now: () => new Date(now),
    automation: {
      async projects() { return []; }, createProject: unexpected,
      async start(input) { launches.push(input); return { threadId: "t", threadUrl: "http://localhost/t" }; },
      async inspect() { return { state: "planning", summary: "" }; }, followup: unexpected,
    },
    git: { prepare: unexpected, isMerged: unexpected, review: unexpected, merge: unexpected, syncDevelop: unexpected, publish: unexpected, cleanup: unexpected },
  });
  try {
    // 没开启：不读消息、不调模型。
    await service.syncDingTalkChat();
    expect(calls).toEqual([]);
    let view = (await service.board()).dingtalkChat!;
    expect(view).toMatchObject({ enabled: false, paused: false, conversations: [] });
    const consentKey = view.model!.consentKey!;
    await expect(service.action({ action: "chat-enable", consentKey: "0".repeat(64) })).rejects.toThrow("模型已变化");

    replies.push(JSON.stringify({ items: [
      { conversation: "c1", message: "m1", kind: "ask", title: "周五前发应付审批方案给张三", description: "张三在群里要方案。" },
      { conversation: "c1", message: "m2", kind: "promise", title: "周四给张三应付审批方案", description: "" },
      { conversation: "c1", message: "m9", kind: "ask", title: "编出来的", description: "" },
    ] }));
    await service.action({ action: "chat-enable", consentKey });
    await service.syncDingTalkChat();
    expect(calls.find((args) => args[0] === "chat")).toContain("--no-reactions");
    expect(prompts[0]).toContain("周五前把应付审批的方案发我");
    expect(prompts[0]).toContain("\"from\":\"我\"");
    view = (await service.board()).dingtalkChat!;
    expect(view.enabled).toBe(true);
    expect(view.error).toBeNull();
    expect(view.lastSyncedAt).toBe(new Date(now).toISOString());
    expect(view.conversations).toHaveLength(1);
    const [group] = view.conversations;
    expect(group!.source).toEqual({ conversationId: "g1", title: "应付项目群", single: false });
    expect(group!.items.map((item) => [item.kind, item.mine])).toEqual([["promise", true], ["ask", false]]);

    // 没有新消息：不调模型。
    now += 30 * 60_000;
    messages = [];
    await service.syncDingTalkChat();
    expect(prompts).toHaveLength(1);

    const ask = group!.items.find((item) => item.kind === "ask")!;
    const promise = group!.items.find((item) => item.kind === "promise")!;
    let board = await service.action({ action: "chat-confirm", conversationId: "g1", ids: [ask.id] });
    const task = board.tasks.at(-1)!;
    expect(task).toMatchObject({ title: ask.title, chat: { conversationId: "g1", title: "应付项目群" }, projectId: null, status: "queued" });
    expect(task.description).toContain("来源：钉钉群「应付项目群」 · 张三");
    expect(task.description).toContain("原话：@钱宏 周五前把应付审批的方案发我");
    await expect(service.action({ action: "chat-confirm", conversationId: "g1", ids: [ask.id] })).rejects.toThrow("已变化");
    board = await service.action({ action: "chat-ignore", conversationId: "g1", ids: [promise.id] });
    expect(board.dingtalkChat!.conversations).toEqual([]);

    // 同一条消息再被识别出同一件事：已处理过，不再出现。
    now += 30 * 60_000;
    messages = [message("m-1", "张三", "@钱宏 周五前把应付审批的方案发我", "2026-12-10 09:00:00")];
    replies.push(JSON.stringify({ items: [{ conversation: "c1", message: "m1", kind: "ask", title: "周五前发应付审批方案给张三", description: "" }] }));
    await service.syncDingTalkChat();
    expect((await service.board()).dingtalkChat!.conversations).toEqual([]);

    // 换了模型：暂停，不再读消息。
    model = { ...llm, descriptor: { ...llm.descriptor, model: "other" } };
    const before = calls.length;
    now += 30 * 60_000;
    await service.syncDingTalkChat();
    expect(calls).toHaveLength(before);
    expect((await service.board()).dingtalkChat).toMatchObject({ enabled: true, paused: true });

    await service.action({ action: "chat-disable" });
    expect((await service.board()).dingtalkChat!.enabled).toBe(false);
    expect(launches).toEqual([]);
  } finally {
    await service.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
