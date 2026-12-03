import { describe, expect, test } from "bun:test";

import { reminderDetail, reminderDetailResponse } from "../../src/reminders/detail.js";
import type { TopicBook } from "../../src/topics/types.js";

const book = {
  topics: [
    { topicId: "t1", name: "指挥台流式输出改造" },
    { topicId: "t2", name: "ESP32 Muse 手环固件联调与蓝牙配对问题排查" },
  ],
  sessions: [],
  conclusions: [
    // 东八区 2026-11-02 的结论(UTC 前一天 16:30 起算)
    { conclusionId: "c1", topicId: "t1", sessionKey: "s", text: "用户要求指挥台回答做到与当前对话一样逐字流出；助手决定沿用现有 SSE 通道", ts: "2026-11-02T03:00:00.000Z" },
    { conclusionId: "c2", topicId: "t2", sessionKey: "s", text: "手环配对要先清除旧绑定", ts: "2026-11-02T10:00:00.000Z" },
    // 前一天和当天的不算
    { conclusionId: "c0", topicId: "t1", sessionKey: "s", text: "更早的", ts: "2026-11-01T03:00:00.000Z" },
    { conclusionId: "c3", topicId: "t1", sessionKey: "s", text: "今天的", ts: "2026-11-03T03:00:00.000Z" },
  ],
  todos: [],
  memory: {},
} as unknown as TopicBook;

const digest = {
  reminderId: "morning:2026-11-03",
  kind: "morning_digest",
  text: "昨日结论 2 条：用户要求指挥台回答做到与当前对话一样逐字流出；助手决定…\n未完成待办 430 件。\n建议跟进：ESP32 Muse …、指挥台流式输出改造。",
};

describe("reminderDetail", () => {
  test("uses the issued digest's selection on a device without original timestamps", () => {
    const detail = reminderDetail({
      reminder: digest,
      book,
      digestSnapshot: { ids: ["c1", "missing"], total: 2 },
      timeZoneOffsetMinutes: 0,
    });
    expect(detail).toContain("昨日结论（2 条）");
    expect(detail).toContain("助手决定沿用现有 SSE 通道");
    expect(detail).toContain("部分结论尚未同步到本机");
    expect(detail).not.toContain("手环配对要先清除旧绑定");
  });

  test("keeps the completeness and local sync warnings together in the existing detail note format", () => {
    const digestSnapshot = { ids: ["c1", "missing"], total: 2, incomplete: true as const };
    const detail = reminderDetail({ reminder: digest, book, digestSnapshot, timeZoneOffsetMinutes: 0 });
    expect(detail?.split("\n").filter((line) => line.startsWith("……"))).toEqual([
      "……部分结论尚未同步到本机。数据不完整：部分会话尚未提炼或无法确认发生日期。",
    ]);
  });

  test("晨间摘要:列出昨日结论全文与话题,还原被截短的建议话题全名", () => {
    const detail = reminderDetail({ reminder: digest, book, timeZoneOffsetMinutes: 480 });
    expect(detail).toContain("昨日结论（2 条）");
    // 倒序:新的在前;带全文与话题名
    expect(detail).toContain("1. 手环配对要先清除旧绑定  —— ESP32 Muse 手环固件联调与蓝牙配对问题排查");
    expect(detail).toContain("助手决定沿用现有 SSE 通道  —— 指挥台流式输出改造");
    expect(detail).not.toContain("更早的");
    expect(detail).not.toContain("今天的");
    expect(detail).toContain("· ESP32 Muse 手环固件联调与蓝牙配对问题排查");
    expect(detail).toContain("· 指挥台流式输出改造");
  });

  test("列具体待办的早报与旧版按来源时间统计的早报取同样的结论，且不把待办行当成话题名", () => {
    const input = { book, sourceSessionUpdatedAt: { s: "2026-11-02T10:00:00.000Z" }, timeZoneOffsetMinutes: 480 };
    const head = "昨日结论 2 条：用户要求指挥台回答做到与当前对话一样逐字流出；助手决定…";
    const current = reminderDetail({ ...input, reminder: { ...digest, text: `${head}\n今日接续：\n1. 给手环补配对说明` } });
    const none = reminderDetail({ ...input, reminder: { ...digest, text: `${head}\n没有需要接续的昨日待办。` } });
    const previous = reminderDetail({ ...input, reminder: { ...digest, text: `${head}\n昨日新增待办 1 件未完成。\n没有需要接续的昨日待办。` } });
    const legacy = reminderDetail({ ...input, reminder: digest });
    expect(previous).not.toBe(legacy?.split("\n\n")[0]);
    expect(current).toBe(previous);
    expect(none).toBe(previous);
    expect(current).not.toContain("今日接续");
    expect(current).not.toContain("·");
  });

  test("昨日没有结论 / 非摘要 / id 不合法", () => {
    expect(
      reminderDetail({ reminder: { ...digest, reminderId: "morning:2026-12-20" }, book, timeZoneOffsetMinutes: 480 }),
    ).toContain("昨日没有新结论。");
    expect(
      reminderDetail({ reminder: { ...digest, kind: "stale" }, book, timeZoneOffsetMinutes: 480 }),
    ).toBeNull();
    expect(
      reminderDetail({ reminder: { ...digest, reminderId: "weird" }, book, timeZoneOffsetMinutes: 480 }),
    ).toBeNull();
  });

  test("新早报的详情用来源时间，且不补入发送之后才提炼的结论", () => {
    const detail = reminderDetail({
      reminder: {
        ...digest,
        issuedAt: "2026-11-03T01:00:00.000Z",
        text: "昨日结论：同一天的进展\n昨日新增待办 1 件未完成。\n今日接续：ESP32 Muse …。",
      },
      book: {
        ...book,
        conclusions: [
          { ...book.conclusions[0]!, occurredAt: "2026-10-28T03:00:00.000Z" },
          { ...book.conclusions[1]!, sessionKey: "known" },
          { ...book.conclusions[3]!, occurredAt: "2026-11-02T12:00:00.000Z" },
        ],
      },
      sourceSessionUpdatedAt: { known: "2026-11-02T09:00:00.000Z" },
      timeZoneOffsetMinutes: 480,
    });
    expect(detail).toContain("昨日结论（1 条）");
    expect(detail).toContain("手环配对要先清除旧绑定");
    expect(detail).not.toContain("用户要求指挥台");
    expect(detail).not.toContain("今天的");
    expect(detail).toContain("今日接续\n· ESP32 Muse 手环固件联调与蓝牙配对问题排查");
  });
});

describe("morning digest todo details", () => {
  const todo: TopicBook["todos"][number] = {
    todoId: "yesterday-todo",
    topicId: "t2",
    sessionKey: "handheld",
    text: "验证蓝牙配对",
    status: "open",
    statusBy: "auto",
    confidence: 0.9,
    ts: "2026-11-02T09:00:00.000Z",
    occurredAt: "2026-11-02T08:00:00.000Z",
    userLocked: false,
  };
  const oldTodo = { ...todo, todoId: "old", occurredAt: "2026-11-01T08:00:00.000Z" };
  const atIssue = { ...book, todos: [todo, oldTodo] };
  const input = {
    reminder: {
      ...digest,
      issuedAt: "2026-11-03T01:00:00.000Z",
      text: "昨日没有新结论。\n昨日新增待办 1 件未完成。\n今日接续：ESP32 Muse …。",
    },
    book: { ...book, todos: [{ ...todo, status: "done" as const }, oldTodo] },
    timeZoneOffsetMinutes: 480,
  };
  const expected = [{ todoId: "yesterday-todo", topicId: "t2", sessionKey: "handheld", text: "验证蓝牙配对" }];

  test("reads the frozen selection even after a todo is completed, keeping text detail for older clients", () => {
    const result = reminderDetailResponse({
      ...input,
      digestSnapshot: { ids: [], total: 0, followUps: { todoIds: [todo.todoId], topicIds: [todo.topicId] } },
    });
    expect(result.todos).toEqual(expected);
    expect(result.detail).toContain("昨日没有新结论。");
  });

  test("reconstructs pre-snapshot reports at issue time only if the count agrees", () => {
    expect(reminderDetailResponse(input, () => atIssue).todos).toEqual(expected);
    expect(reminderDetailResponse(input, () => input.book).todos).toBeUndefined();
  });
});
