import { describe, expect, test } from "bun:test";

import {
  digestDecidedLinks,
  digestTopicLinks,
  isDigestReminder,
  isRecallReminder,
  parseDigest,
  parseDigestDetail,
  reminderFailureMessage,
  reminderFirstLine,
  reminderToTaskInput,
  snoozeUntil,
} from "../../src/pages/reminders/model.js";
// 契约:卡片按 core 拼出的早报句式解析,core 改了文案这里会先红。
import { digestText } from "../../../../packages/core/src/reminders/text.js";

describe("snoozeUntil", () => {
  test("uses 09:00 on the local calendar day", () => {
    const evening = new Date("2026-10-23T15:30:00.000Z");
    expect(snoozeUntil(evening, "Asia/Shanghai", 1)).toBe("2026-10-24T01:00:00.000Z");
    expect(snoozeUntil(evening, "Asia/Shanghai", 3)).toBe("2026-10-26T01:00:00.000Z");
    expect(snoozeUntil(evening, "Asia/Shanghai", 7)).toBe("2026-10-30T01:00:00.000Z");
    expect(snoozeUntil(evening, "UTC", 1)).toBe("2026-10-24T09:00:00.000Z");
  });

  test("steps from the local date when UTC is already the next day", () => {
    const afterMidnight = new Date("2026-10-23T16:30:00.000Z");
    expect(snoozeUntil(afterMidnight, "Asia/Shanghai", 1)).toBe("2026-10-25T01:00:00.000Z");
  });

  test("recomputes the offset across a daylight-saving change", () => {
    const beforeSpring = new Date("2026-03-08T02:30:00.000Z");
    expect(snoozeUntil(beforeSpring, "America/New_York", 1)).toBe("2026-03-08T13:00:00.000Z");
  });
});

describe("reminder text", () => {
  test("keeps the first line and notices a continuation", () => {
    expect(reminderFirstLine("早报\n昨天有 4 段会话。")).toEqual({
      line: "早报",
      more: true,
    });
    expect(reminderFirstLine("单行提醒")).toEqual({ line: "单行提醒", more: false });
  });

  test("treats a digest or a reminder without a topic as read-only", () => {
    expect(isDigestReminder({ kind: "morning_digest", topicId: null })).toBe(true);
    expect(isDigestReminder({ kind: "weekly_review", topicId: "topic-1" })).toBe(true);
    expect(isDigestReminder({ kind: "stale", topicId: null })).toBe(true);
    expect(isDigestReminder({ kind: "stale", topicId: "topic-1" })).toBe(false);
    expect(isDigestReminder({ kind: "history", topicId: "topic-1" })).toBe(false);
  });

  test("uses the error message when an action fails", () => {
    expect(reminderFailureMessage(new Error("这条提醒只能关闭"), "操作没有完成")).toBe("这条提醒只能关闭");
    expect(reminderFailureMessage(new Error("  "), "操作没有完成")).toBe("操作没有完成");
    expect(reminderFailureMessage("nope", "操作没有完成")).toBe("操作没有完成");
  });
});

describe("recall reminders", () => {
  test("both the loud and the quiet kind count as recall", () => {
    expect(isRecallReminder({ kind: "recall" })).toBe(true);
    expect(isRecallReminder({ kind: "recall_quiet" })).toBe(true);
    expect(isRecallReminder({ kind: "stale" })).toBe(false);
    expect(isRecallReminder({ kind: "morning_digest" })).toBe(false);
  });

  test("a recall reminder carries a topic, so it keeps the topic actions", () => {
    expect(isDigestReminder({ kind: "recall", topicId: "topic-1" })).toBe(false);
    expect(isDigestReminder({ kind: "recall_quiet", topicId: "topic-1" })).toBe(false);
  });
});

describe("parseDigest / parseDigestDetail", () => {
  test("reads the concrete follow-up todos and each topic's decision from the text core writes", () => {
    const text = digestText({
      highlights: [
        { topic: "法务合同系统", text: "两阶段只取钉钉表单客户名查续签台账，不再读比对报告" },
        { topic: "U-Brain", text: "远程窗口内复制后优先粘贴远端内容" },
      ],
      followUps: ["给海运运价预测补一周回测数据", "确认 ChatGPT 订阅是否按年续费"],
    });
    expect(text).not.toContain("待办");
    expect(parseDigest(text)).toEqual({
      conclusions: 2,
      decided: [
        { topic: "法务合同系统", text: "两阶段只取钉钉表单客户名查续签台账，不再读比对报告" },
        { topic: "U-Brain", text: "远程窗口内复制后优先粘贴远端内容" },
      ],
      suggestions: ["给海运运价预测补一周回测数据", "确认 ChatGPT 订阅是否按年续费"],
      items: true,
      recent: true,
    });
    expect(parseDigest(digestText({ highlights: [{ topic: "甲", text: "一条" }], followUps: [] }))).toEqual({
      conclusions: 1,
      decided: [{ topic: "甲", text: "一条" }],
      suggestions: [],
      recent: true,
    });
    expect(parseDigest(digestText({ highlights: [], followUps: ["一件事"] }))).toMatchObject({ conclusions: 0, decided: [] });
  });

  test("still reads the digest that led with 「昨日结论 N 条」", () => {
    expect(parseDigest("昨日结论 97 条：方案确认\n今日接续：\n1. 补回测")).toEqual({
      conclusions: 97,
      suggestions: ["补回测"],
      items: true,
      recent: true,
    });
    expect(parseDigest("昨日没有新结论。\n没有需要接续的昨日待办。")).toEqual({ conclusions: 0, suggestions: [], recent: true });
  });

  test("rejects a decided section without a follow-up section, with an empty list, or with a malformed row", () => {
    expect(parseDigest("昨天定下的：\n· 甲：一条")).toBeNull();
    expect(parseDigest("今日接续：\n1. 事\n昨天定下的：\n没有冒号的一行")).toBeNull();
    expect(parseDigest("今日接续：\n昨天定下的：\n· 甲：一条"), "接续段是空的").toBeNull();
    expect(parseDigest("今日接续：\n1. 事\n昨天定下的："), "结论段是空的").toBeNull();
    expect(parseDigest("今日接续：\n1. 事\n没有需要接续的昨日待办。\n昨天没有新结论。"), "前后矛盾").toBeNull();
  });

  test("links each decided row to its topic by stored id, falling back to the name", () => {
    const topics = [{ topicId: "t-legal", name: "法务：合同" }, { topicId: "t-ub", name: "U-Brain" }];
    const decided = [{ topic: "法务 合同", text: "甲" }, { topic: "U-Brain", text: "乙" }];
    expect(digestDecidedLinks(decided, ["t-legal", "t-gone"], topics).map(({ topicId }) => topicId)).toEqual(["t-legal", null]);
    expect(digestDecidedLinks(decided, undefined, topics).map(({ topicId }) => topicId)).toEqual(["t-legal", "t-ub"]);
  });

  test("still reads digests issued in the old formats with a todo count and topic names", () => {
    expect(parseDigest("昨日结论 2 条：等待8分钟阻塞监测数据的后台命令…\n昨日新增待办 727 件未完成。\n今日接续：ChatGPT订阅计费、货代产品能力。")).toEqual({
      conclusions: 2,
      todos: 727,
      suggestions: ["ChatGPT订阅计费", "货代产品能力"],
      recent: true,
    });
    expect(parseDigest("昨日结论：一条\n昨日新增待办 0 件未完成。\n没有需要接续的昨日待办。")).toEqual({
      conclusions: 1,
      todos: 0,
      suggestions: [],
      recent: true,
    });
    expect(parseDigest("昨日没有新结论。\n未完成待办 3 件。\n建议跟进：甲、乙。")).toEqual({
      conclusions: 0,
      todos: 3,
      suggestions: ["甲", "乙"],
    });
  });

  test("returns null for text it does not recognise, so the card falls back to the raw text", () => {
    expect(parseDigest("早报\n昨天有 4 段会话。")).toBeNull();
  });

  test("splits the detail into conclusions with their topics and full follow-up names", () => {
    const detail = [
      "昨日结论（61 条）",
      "1. 后台命令已完成，退出码为 0  —— 阻塞监测",
      "2. 没有话题的结论",
      "……还有 1 条较早的结论,在话题册里查看。",
      "",
      "今日接续",
      "· 货代产品能力评估",
    ].join("\n");
    expect(parseDigestDetail(detail)).toEqual({
      conclusions: [
        { text: "后台命令已完成，退出码为 0", topic: "阻塞监测" },
        { text: "没有话题的结论", topic: null },
      ],
      note: "还有 1 条较早的结论,在话题册里查看。",
      suggestions: ["货代产品能力评估"],
    });
    expect(parseDigestDetail("别的格式")).toBeNull();
  });
});

describe("digestTopicLinks", () => {
  const topics = [
    { topicId: "first", name: "平台集成方案一" },
    { topicId: "second", name: "平台集成方案二" },
    { topicId: "legacy", name: "早报格式回归验证" },
  ] as const;

  test("follows the report's topic ID even when the old name is ambiguous", () => {
    expect(digestTopicLinks(["平台集成…"], ["second"], topics)).toEqual([topics[1]]);
    expect(digestTopicLinks(["平台集成方案二"], ["not-synced"], topics)).toEqual([
      { name: "平台集成方案二", topicId: null },
    ]);
  });

  test("keeps each follow-up todo's text and pairs it with the topic at the same position", () => {
    expect(digestTopicLinks(["补回测数据", "确认续费", "看日志"], ["first", "first", "gone"], topics, true)).toEqual([
      { name: "补回测数据", topicId: "first" },
      { name: "确认续费", topicId: "first" },
      { name: "看日志", topicId: null },
    ]);
    expect(digestTopicLinks(["补回测数据"], undefined, topics, true)).toEqual([{ name: "补回测数据", topicId: null }]);
  });

  test("only links a legacy name if its full name or prefix resolves uniquely", () => {
    expect(digestTopicLinks(["平台集成…", "早报格式…", "平台集成方案一"], undefined, topics)).toEqual([
      { name: "平台集成…", topicId: null },
      topics[2],
      topics[0],
    ]);
  });
});

describe("reminderToTaskInput", () => {
  test("builds a follow-up TODO with topic prefix, optional user note, and unassigned projectId", () => {
    const task = reminderToTaskInput(
      { text: "11月16日定过先发布a15ea16，确认API更新后再预检。", topicName: "法务合同系统" },
      "等下午发版窗口一起做",
    );
    expect(task).toEqual({
      title: "[法务合同系统] 11月16日定过先发布a15ea16，确认API更新后再预检。",
      description: "备注：等下午发版窗口一起做\n\n来源：记忆提醒 · 话题「法务合同系统」",
      projectId: null,
      priority: 2,
    });
  });

  test("avoids duplicating topicName when already in text and truncates oversized titles safely", () => {
    const long = "法务合同系统：" + "需要核对".repeat(60);
    const task = reminderToTaskInput({ text: long, topicName: "法务合同系统" });
    expect(task.title.startsWith("法务合同系统：")).toBe(true);
    expect(task.title.length).toBeLessThanOrEqual(180);
    expect(task.description).toContain(long);
  });
});
