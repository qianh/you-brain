import { describe, expect, it } from "bun:test";

import { foldEvents } from "../../src/topics/fold.js";
import {
  FOLLOW_UP_WINDOW_MS,
  STALE_MS,
  WEEKLY_FOLLOW_UPS,
  computeDueReminders,
  dueRemindersForDevice,
  regenerateMorningDigestForDevice,
  staleText,
  textLength,
  type ComputeDueInput,
  type ReminderIssuedData,
} from "../../src/reminders/index.js";
import {
  isoWeekKey,
  localDateKey,
  localParts,
  timeZoneOffsetMinutes,
  weekdayReached,
} from "../../src/reminders/time.js";
import { buildEvent, sessionKey } from "../topics/helpers.js";
import { DAY, KEY_A, KEY_B, KEY_C, at, topicEvents } from "./fixture.js";

const NOW = "2026-10-21T16:30:00.000Z";
const NOW_MS = Date.parse(NOW);

function reminderIssued(item: ReminderIssuedData | undefined, ts = NOW) {
  if (!item) throw new Error("missing reminder");
  return buildEvent({ type: "reminder.issued", data: item, device: "device-a", ts, seq: 9_999 });
}

function due(
  events: ComputeDueInput["book"] extends never ? never : Parameters<typeof foldEvents>[0],
  patch: Partial<ComputeDueInput> & { sessionUpdatedAt?: ComputeDueInput["sessionUpdatedAt"] },
) {
  const input: ComputeDueInput = {
    book: foldEvents(events),
    sessionUpdatedAt: patch.sessionUpdatedAt ?? {},
    ...(patch.sourceSessionUpdatedAt ? { sourceSessionUpdatedAt: patch.sourceSessionUpdatedAt } : {}),
    ...(patch.pendingMorningRefine ? { pendingMorningRefine: true } : {}),
    reminders: patch.reminders ?? [],
    actions: patch.actions ?? [],
    activeLimit: patch.activeLimit ?? 10,
    historyDays: patch.historyDays ?? 30,
    morningDigestTime: patch.morningDigestTime ?? "08:00",
    weeklyReviewDay: patch.weeklyReviewDay ?? 1,
    weeklyReviewTime: patch.weeklyReviewTime ?? "09:00",
    now: patch.now ?? NOW,
    timeZoneOffsetMinutes: patch.timeZoneOffsetMinutes ?? 0,
    ...(patch.mergeLines ? { mergeLines: patch.mergeLines } : {}),
  };
  return computeDueReminders(input);
}

function kinds(items: ReadonlyArray<{ kind: string }>, kind: string): number {
  return items.filter((item) => item.kind === kind).length;
}

describe("computeDueReminders", () => {
  it("counts weekly conclusions by occurrence, not by the date of a backfill", () => {
    const events = topicEvents({ topicId: "weekly", name: "本周", key: KEY_A, at: NOW });
    events.push(...[
      { conclusionId: "from-last-week", occurredAt: at(NOW_MS - 8 * DAY) },
      { conclusionId: "from-this-week", occurredAt: at(NOW_MS - DAY) },
    ].map(({ conclusionId, occurredAt }, index) => buildEvent({
      device: "main", ts: NOW, seq: 500 + index, type: "conclusion.added",
      data: { conclusionId, occurredAt, sessionKey: KEY_A, topicId: "weekly", text: conclusionId },
    })));
    const weekly = due(events, { sourceSessionUpdatedAt: {} }).find((item) => item.kind === "weekly_review");
    expect(weekly?.text).toContain("新增结论 1 条。");
  });

  it("triggers stale at 7 days and not at 6 days 23 hours", () => {
    const exactAt = at(NOW_MS - STALE_MS);
    const almostAt = at(NOW_MS - (STALE_MS - 60 * 60 * 1000));
    const earlyAt = at(NOW_MS - STALE_MS + 1);
    const exact = due(
      topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: exactAt }),
      { sessionUpdatedAt: { [KEY_A]: exactAt } },
    );
    const almost = due(
      topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: almostAt }),
      { sessionUpdatedAt: { [KEY_A]: almostAt } },
    );
    const early = due(
      topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: earlyAt }),
      { sessionUpdatedAt: { [KEY_A]: earlyAt } },
    );
    expect(exact.map((item) => item.reminderId)).toContain(`stale:topic:${localDateKey(localParts(Date.parse(exactAt), 0))}`);
    expect(almost.some((item) => item.kind === "stale")).toBe(false);
    expect(early.some((item) => item.kind === "stale")).toBe(false);
    expect(exact.find((item) => item.kind === "stale")?.text).toBe(
      "「方案」已 7 天没有新进展，还有 1 件待办未完成。",
    );
  });

  it("does not remind a topic without an open todo", () => {
    const last = at(NOW_MS - STALE_MS);
    const items = due(topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: last, todos: 0 }), {
      sessionUpdatedAt: { [KEY_A]: last },
    });
    expect(items.some((item) => item.kind === "stale")).toBe(false);
  });

  it("does not issue the same reminder id twice", () => {
    const last = at(NOW_MS - STALE_MS);
    const events = topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: last });
    const first = due(events, { sessionUpdatedAt: { [KEY_A]: last } });
    const stale = first.find((item) => item.kind === "stale");
    expect(stale).toBeDefined();
    const again = due(events, {
      sessionUpdatedAt: { [KEY_A]: last },
      reminders: [
        {
          reminderId: stale?.reminderId ?? "",
          kind: "stale",
          topicId: "topic",
          sessionKey: null,
          text: stale?.text ?? "",
          status: "dismissed",
          until: null,
          issuedAt: NOW,
          updatedAt: NOW,
        },
      ],
    });
    expect(again.some((item) => item.reminderId === stale?.reminderId)).toBe(false);
  });

  it("names a few follow-ups in the weekly review instead of a reminder per topic", () => {
    // Archived (older than historyDays=30) but still inside the 90-day follow-up window.
    const old = at(NOW_MS - 40 * DAY);
    const events = [
      ...topicEvents({ topicId: "old-a", name: "甲", key: KEY_A, at: old, todos: 2 }),
      ...topicEvents({ topicId: "old-b", name: "乙", key: KEY_B, at: old }),
      ...topicEvents({ topicId: "old-c", name: "丙", key: KEY_C, at: old, todos: 0 }),
    ];
    const sessionUpdatedAt = { [KEY_A]: old, [KEY_B]: old, [KEY_C]: old };
    const items = due(events, { sessionUpdatedAt });
    // Nothing per topic any more: the old behaviour produced one reminder per archived
    // topic and filled the page with topics nobody meant to follow up.
    expect(items.filter((item) => item.kind === "history")).toEqual([]);
    const weekly = items.find((item) => item.kind === "weekly_review");
    expect(weekly?.text).toContain("可以回头看一下");
    expect(weekly?.text).toContain("甲（2 项待办）");
    expect(weekly?.text).toContain("乙（1 项待办）");
    expect(weekly?.text).not.toContain("丙");
  });

  it("counts topics older than the follow-up window without naming them", () => {
    const old = at(NOW_MS - (FOLLOW_UP_WINDOW_MS / DAY + 10) * DAY);
    const events = topicEvents({ topicId: "ancient", name: "很久以前", key: KEY_A, at: old, todos: 2 });
    const weekly = due(events, { sessionUpdatedAt: { [KEY_A]: old } }).find(
      (item) => item.kind === "weekly_review",
    );
    expect(weekly?.text).toContain("没有需要回头跟进的话题");
    expect(weekly?.text).toContain("另有 1 个较早话题还有未完成待办");
    expect(weekly?.text).not.toContain("很久以前");
  });

  it("caps the follow-ups the review names", () => {
    const old = at(NOW_MS - 40 * DAY);
    const ids = Array.from({ length: WEEKLY_FOLLOW_UPS + 3 }, (_, index) => `many-${index}`);
    const events = ids.flatMap((topicId, index) =>
      topicEvents({ topicId, name: `话题${index}`, key: sessionKey(70 + index), at: old, todos: index + 1 }),
    );
    const sessionUpdatedAt = Object.fromEntries(ids.map((_, index) => [sessionKey(70 + index), old]));
    const weekly = due(events, { sessionUpdatedAt }).find((item) => item.kind === "weekly_review");
    const named = (weekly?.text.match(/项待办）/gu) ?? []).length;
    expect(named).toBe(WEEKLY_FOLLOW_UPS);
    expect(weekly?.text).toContain(`另有 ${ids.length - WEEKLY_FOLLOW_UPS} 个较早话题`);
  });

  it("issues the morning digest once, and only after the local time", () => {
    const early = due([], { now: "2026-10-21T07:59:00.000Z", morningDigestTime: "08:00" });
    expect(kinds(early, "morning_digest")).toBe(0);
    const onTime = due([], { now: "2026-10-21T08:00:00.000Z", morningDigestTime: "08:00" });
    expect(onTime.map((item) => item.reminderId)).toContain("morning:2026-10-21");
    const kept = onTime
      .filter((item) => item.kind === "morning_digest")
      .map((item) => ({
        reminderId: item.reminderId,
        kind: item.kind,
        topicId: item.topicId,
        sessionKey: null,
        text: item.text,
        status: "open",
        until: null,
        issuedAt: "2026-10-21T08:00:00.000Z",
        updatedAt: "2026-10-21T08:00:00.000Z",
      }));
    const again = due([], {
      now: "2026-10-21T18:00:00.000Z",
      morningDigestTime: "08:00",
      reminders: kept,
    });
    expect(again.some((item) => item.reminderId === "morning:2026-10-21")).toBe(false);
  });

  it("waits for the weekly review weekday and time", () => {
    const parts = localParts(NOW_MS, 0);
    const old = at(NOW_MS - 40 * DAY);
    const events = topicEvents({ topicId: "old", name: "旧题", key: KEY_A, at: old });
    const before = due(events, {
      sessionUpdatedAt: { [KEY_A]: old },
      weeklyReviewDay: parts.isoWeekday,
      weeklyReviewTime: "18:00",
    });
    expect(before.some((item) => item.kind === "weekly_review")).toBe(false);
    const after = due(events, {
      sessionUpdatedAt: { [KEY_A]: old },
      weeklyReviewDay: parts.isoWeekday,
      weeklyReviewTime: "16:30",
    });
    expect(after.some((item) => item.kind === "weekly_review")).toBe(true);
    const weekly = after.find((item) => item.kind === "weekly_review");
    expect(weekly?.reminderId).toBe(`weekly:${isoWeekKey(parts)}`);
    expect(weekly?.text).not.toContain("相似话题");
    expect(weekly?.text).toContain("本周活跃话题");
  });

  it("lists up to three merge suggestions and keeps the weekly id", () => {
    const parts = localParts(NOW_MS, 0);
    const events = topicEvents({ topicId: "old", name: "旧题", key: KEY_A, at: at(NOW_MS - 40 * DAY) });
    const lines = [
      { fromName: "甲", intoName: "乙", reason: "重复" },
      { fromName: "丙", intoName: "丁", reason: "同一件" },
      { fromName: "戊", intoName: "己", reason: "重叠" },
      { fromName: "庚", intoName: "辛", reason: "多余" },
    ];
    const after = due(events, {
      sessionUpdatedAt: { [KEY_A]: at(NOW_MS - 40 * DAY) },
      weeklyReviewDay: parts.isoWeekday,
      weeklyReviewTime: "16:30",
      mergeLines: lines,
    });
    const weekly = after.find((item) => item.kind === "weekly_review");
    expect(weekly?.reminderId).toBe(`weekly:${isoWeekKey(parts)}`);
    expect(weekly?.text).toContain("甲 与 乙 看起来是同一件事（重复）。");
    expect(weekly?.text).toContain("戊 与 己 看起来是同一件事（重叠）。");
    expect(weekly?.text).not.toContain("庚");
  });

  it("changes the digest date and yesterday across offsets", () => {
    const events = topicEvents({
      topicId: "topic",
      name: "方案",
      key: KEY_A,
      at: "2026-10-20T10:00:00.000Z",
      conclusions: [{ id: "c1", text: "跨日结论", ts: "2026-10-20T10:00:00.000Z" }],
    });
    const sessionUpdatedAt = { [KEY_A]: "2026-10-20T10:00:00.000Z" };
    const utc = due(events, {
      sessionUpdatedAt,
      morningDigestTime: "00:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:00",
    });
    const shanghai = due(events, {
      sessionUpdatedAt,
      timeZoneOffsetMinutes: 480,
      morningDigestTime: "00:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:00",
    });
    expect(utc.map((item) => item.reminderId)).toContain("morning:2026-10-21");
    expect(shanghai.map((item) => item.reminderId)).toContain("morning:2026-10-22");
    expect(utc.find((item) => item.kind === "morning_digest")?.text).toContain("跨日结论");
    expect(shanghai.find((item) => item.kind === "morning_digest")?.text).not.toContain("跨日结论");

    const partsUtc = localParts(NOW_MS, 0);
    const partsEast = localParts(NOW_MS, 480);
    expect(partsUtc.isoWeekday).not.toBe(partsEast.isoWeekday);
    expect(weekdayReached(partsUtc, partsUtc.isoWeekday, "18:00")).toBe(false);
    expect(weekdayReached(partsEast, partsUtc.isoWeekday, "18:00")).toBe(true);
    const weeklyUtc = due([], {
      morningDigestTime: "23:59",
      weeklyReviewDay: partsUtc.isoWeekday,
      weeklyReviewTime: "18:00",
    });
    const weeklyEast = due([], {
      timeZoneOffsetMinutes: 480,
      morningDigestTime: "23:59",
      weeklyReviewDay: partsUtc.isoWeekday,
      weeklyReviewTime: "18:00",
    });
    expect(kinds(weeklyUtc, "weekly_review")).toBe(0);
    expect(kinds(weeklyEast, "weekly_review")).toBe(1);
    const earlyEast = due([], {
      timeZoneOffsetMinutes: 480,
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
    });
    expect(kinds(earlyEast, "morning_digest")).toBe(0);
    expect(timeZoneOffsetMinutes("Asia/Shanghai", new Date(NOW))).toBe(480);
    expect(timeZoneOffsetMinutes("UTC", new Date(NOW))).toBe(0);
    expect(isoWeekKey(localParts(Date.parse("2021-01-01T00:00:00.000Z"), 0))).toBe("2020-W53");
    expect(isoWeekKey(localParts(Date.parse("2026-01-08T00:00:00.000Z"), 0))).toBe("2026-W02");
  });

  it("lists at most three concrete todos from yesterday, one per topic first, newest first", () => {
    const names = ["一", "二", "三", "四", "五", "六"];
    const keys = names.map((_, index) => sessionKey(60 + index));
    const atHour = (index: number) => at(NOW_MS - DAY - index * 3_600_000);
    const events = names.flatMap((name, index) =>
      topicEvents({ topicId: `t${index}`, name, key: keys[index] ?? "", at: atHour(index) }),
    );
    const items = due(events, {
      sessionUpdatedAt: Object.fromEntries(keys.map((key, index) => [key, atHour(index)])),
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
    });
    const digest = items.find((item) => item.kind === "morning_digest");
    expect(digest?.text).toBe("今日接续：\n1. 待办1\n2. 待办1\n3. 待办1\n昨天没有新结论。");
    expect(digest?.digestConclusions?.followUps).toEqual({
      todoIds: ["t0-todo-0", "t1-todo-0", "t2-todo-0"],
      topicIds: ["t0", "t1", "t2"],
    });
  });

  it("keeps the picked decision in the 60-id detail snapshot and records each decided row's topic", () => {
    const yesterday = at(NOW_MS - DAY);
    const conclusions = Array.from({ length: 61 }, (_, index) => ({
      id: `c${String(index).padStart(2, "0")}`,
      // 最早的一条是唯一像拍板的，其余都是过程汇报。
      text: index === 0 ? "统一只取表单客户名，不再读报告" : `第 ${index} 轮测试通过`,
      ts: at(NOW_MS - DAY - (61 - index) * 60_000),
    }));
    const items = due([
      ...topicEvents({ topicId: "legal", name: "法务合同系统", key: KEY_A, at: yesterday, todos: 0, conclusions }),
      ...topicEvents({ topicId: "ub", name: "U-Brain", key: KEY_B, at: yesterday, todos: 0, conclusions: [{ id: "u1", text: "远端优先", ts: yesterday }] }),
    ], { sessionUpdatedAt: { [KEY_A]: yesterday, [KEY_B]: yesterday }, weeklyReviewDay: 7, weeklyReviewTime: "23:59" });
    const digest = items.find((item) => item.kind === "morning_digest");
    expect(digest?.text).toBe("没有需要接续的昨日待办。\n昨天定下的：\n· 法务合同系统：统一只取表单客户名，不再读报告\n· U-Brain：远端优先");
    expect(digest?.digestConclusions?.decided).toEqual({ topicIds: ["legal", "ub"] });
    expect(digest?.digestConclusions?.total).toBe(62);
    expect(digest?.digestConclusions?.ids).toHaveLength(60);
    expect(digest?.digestConclusions?.ids.slice(0, 2)).toEqual(["c00", "u1"]);
  });

  it("fills the three follow-ups from the same topic when yesterday touched only one", () => {
    const yesterday = at(NOW_MS - DAY);
    const items = due(topicEvents({ topicId: "solo", name: "独", key: KEY_A, at: yesterday, todos: 4 }), {
      sessionUpdatedAt: { [KEY_A]: yesterday },
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
    });
    const digest = items.find((item) => item.kind === "morning_digest");
    expect(digest?.digestConclusions?.followUps?.todoIds).toHaveLength(3);
    expect(digest?.digestConclusions?.followUps?.topicIds).toEqual(["solo", "solo", "solo"]);
    expect(digest?.text).not.toContain("4.");
  });

  it("uses yesterday's actual progress and leaves old or completed todos out of the digest", () => {
    const resumedToday = sessionKey(99);
    const events = [
      ...topicEvents({
        topicId: "follow",
        name: "跟进",
        key: KEY_A,
        at: at(NOW_MS - DAY),
        status: "follow_up",
      }),
      ...topicEvents({
        topicId: "backfilled",
        name: "旧话题补提炼",
        key: KEY_B,
        at: at(NOW_MS - DAY),
        status: "follow_up",
        conclusions: [{ id: "c-old", text: "旧会话的结论", ts: at(NOW_MS - DAY) }],
      }),
      ...topicEvents({
        topicId: "resumed",
        name: "恢复推进的老项目",
        key: KEY_C,
        at: at(NOW_MS - 10 * DAY),
        conclusions: [{ id: "c-y", text: "记下了", ts: at(NOW_MS - DAY) }],
      }),
      ...topicEvents({
        topicId: "resumed-today",
        name: "今天才续聊的项目",
        key: resumedToday,
        at: at(NOW_MS - DAY),
        conclusions: [{ id: "c-resumed", text: "旧结论补录", ts: at(NOW_MS - DAY) }],
      }),
      buildEvent({
        type: "todo.status_changed",
        data: { todoId: "follow-todo-0", by: "user", status: "done" },
        device: "dev-user",
        ts: NOW,
        seq: 1,
      }),
      buildEvent({
        type: "todo.added",
        data: { todoId: "new", topicId: "resumed", text: "接着做", sessionKey: KEY_C, confidence: 0.9 },
        device: "dev-user",
        ts: at(NOW_MS - DAY),
        seq: 2,
      }),
    ];
    const items = due(events, {
      sessionUpdatedAt: {
        [KEY_A]: at(NOW_MS - DAY),
        [KEY_B]: at(NOW_MS - 10 * DAY),
        [KEY_C]: at(NOW_MS - DAY),
        [resumedToday]: NOW,
      },
      activeLimit: 0,
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
    });
    const digest = items.find((item) => item.kind === "morning_digest");
    expect(digest?.topicId).toBeNull();
    expect(digest?.text).toContain("昨天定下的：\n· ");
    expect(digest?.text).toContain("：记下了");
    expect(digest?.text).toContain("今日接续：\n1. 接着做");
    expect(digest?.text).not.toContain("件未完成");
    expect(digest?.digestConclusions?.followUps).toEqual({ todoIds: ["new"], topicIds: ["resumed"] });
    expect(digest?.text).not.toContain("旧话题补提炼");
    for (const line of digest?.text.split("\n") ?? []) {
      expect(textLength(line)).toBeLessThanOrEqual(80);
    }
    expect(textLength(digest?.text ?? "")).toBeLessThanOrEqual(200);
  });

  it("keeps reminder text inside the length limits", () => {
    const longName = "名".repeat(80);
    const last = at(NOW_MS - STALE_MS);
    const items = due(
      topicEvents({
        topicId: "topic",
        name: longName,
        key: KEY_A,
        at: last,
        conclusions: [{ id: "long", text: "结".repeat(100), ts: "2026-10-20T01:00:00.000Z" }],
      }),
      { sessionUpdatedAt: { [KEY_A]: last }, weeklyReviewDay: 7, weeklyReviewTime: "23:59" },
    );
    for (const item of items) {
      expect(textLength(item.text)).toBeLessThanOrEqual(200);
      for (const line of item.text.split("\n")) expect(textLength(line)).toBeLessThanOrEqual(80);
    }
    expect(staleText("   ", 1)).toContain("未命名话题");
  });

  it("uses synced source dates even without local session metadata, and ignores refine-only dates", () => {
    const yesterday = at(NOW_MS - DAY);
    const archived = at(NOW_MS - 10 * DAY);
    const events = [
      ...topicEvents({ topicId: "recent", name: "昨日项目", key: KEY_A, at: NOW, todos: 0 }),
      ...topicEvents({ topicId: "old", name: "旧项目", key: KEY_B, at: yesterday, todos: 0 }),
      ...topicEvents({ topicId: "unknown", name: "时间未知", key: KEY_C, at: yesterday }),
      ...[
        { topicId: "recent", key: KEY_A, occurredAt: yesterday, ts: NOW, seq: 90 },
        { topicId: "old", key: KEY_B, occurredAt: archived, ts: yesterday, seq: 92 },
      ].flatMap(({ topicId, key, occurredAt, ts, seq }) => [
        buildEvent({
          type: "conclusion.added",
          data: { conclusionId: topicId, topicId, sessionKey: key, text: topicId, occurredAt },
          device: "other-device",
          ts,
          seq,
        }),
        buildEvent({
          type: "todo.added",
          data: { todoId: topicId, topicId, sessionKey: key, text: topicId, confidence: 0.9, occurredAt },
          device: "other-device",
          ts,
          seq: seq + 1,
        }),
      ]),
    ];
    const items = due(events, {
      sessionUpdatedAt: { [KEY_B]: yesterday, [KEY_C]: yesterday },
      sourceSessionUpdatedAt: {},
    });
    expect(items.find((item) => item.kind === "morning_digest")).toMatchObject({
      text: "今日接续：\n1. recent\n昨天定下的：\n· 昨日项目：recent",
      digestConclusions: { ids: ["recent"], total: 1, incomplete: true },
    });
  });

  it("replaces a four-line digest and clears its detail warning without changing the three-line body", () => {
    const yesterday = at(NOW_MS - DAY);
    const base = {
      deviceId: "device-a",
      mainDevice: "device-a",
      notifications: false,
      events: topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: yesterday }),
      sessionUpdatedAt: { [KEY_A]: yesterday },
      activeLimit: 10,
      historyDays: 30,
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
      now: NOW,
      timeZoneOffsetMinutes: 0,
    };
    const morning = (input: Parameters<typeof dueRemindersForDevice>[0]) =>
      dueRemindersForDevice(input).find((item) => item.kind === "morning_digest");
    const text = "今日接续：\n1. 待办1\n昨天没有新结论。";
    const legacy = reminderIssued({
      reminderId: "morning:2026-10-21",
      kind: "morning_digest",
      topicId: null,
      text: "昨日没有新结论。\n昨日新增待办 1 件未完成。\n今日接续：方案。\n数据不完整：部分会话尚未提炼或无法确认发生日期。",
      digestConclusions: { ids: [], total: 0 },
    }, at(NOW_MS - 1_000));
    const repaired = morning({ ...base, events: [...base.events, legacy], pendingMorningRefine: true });
    expect(repaired).toMatchObject({ reminderId: legacy.data.reminderId, text, digestConclusions: { incomplete: true } });

    const repairedEvent = reminderIssued(repaired);
    const afterRepair = { ...base, events: [...base.events, repairedEvent, legacy] };
    expect(morning({ ...afterRepair, pendingMorningRefine: true })).toBeUndefined();
    const complete = morning(afterRepair);
    expect(complete).toMatchObject({ reminderId: legacy.data.reminderId, text });
    expect(complete?.digestConclusions).toMatchObject({ ids: [], total: 0 });
    expect(complete?.digestConclusions?.incomplete).toBeUndefined();
    expect(morning({ ...afterRepair, events: [...afterRepair.events, reminderIssued(complete, at(NOW_MS + 1_000))] })).toBeUndefined();
  });

  it("regenerates today's digest with the same id even after it was issued", () => {
    const last = at(NOW_MS - DAY);
    const events = topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: last });
    const base = {
      deviceId: "device-a",
      mainDevice: "device-a" as string | null,
      notifications: false,
      events,
      sessionUpdatedAt: { [KEY_A]: last },
      activeLimit: 10,
      historyDays: 30,
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
      now: NOW,
      timeZoneOffsetMinutes: 0,
    };
    const first = dueRemindersForDevice(base).find((item) => item.kind === "morning_digest");
    expect(first?.reminderId).toBe("morning:2026-10-21");
    const issued = [
      ...events,
      ...topicEvents({ topicId: "other", name: "其他", key: KEY_B, at: last }),
    ];
    const withDigest = {
      ...base,
      events: [...issued, reminderIssued(first)],
      sessionUpdatedAt: { ...base.sessionUpdatedAt, [KEY_B]: last },
    };
    expect(dueRemindersForDevice(withDigest).some((item) => item.kind === "morning_digest")).toBe(false);
    const again = regenerateMorningDigestForDevice(withDigest);
    expect(again?.reminderId).toBe("morning:2026-10-21");
    expect(again?.digestConclusions?.followUps?.topicIds).toEqual(expect.arrayContaining(["topic", "other"]));
    expect(again?.text).not.toBe(first?.text);
    expect(regenerateMorningDigestForDevice({ ...withDigest, mainDevice: "device-b" })).toBeNull();
    expect(regenerateMorningDigestForDevice({ ...withDigest, morningDigestTime: "23:59" })).toBeNull();
  });

  it("lets only the main device generate, and ignores the notification flag", () => {
    const last = at(NOW_MS - STALE_MS);
    const events = topicEvents({ topicId: "topic", name: "方案", key: KEY_A, at: last });
    const base = {
      deviceId: "device-a",
      mainDevice: "device-a" as string | null,
      notifications: false,
      events,
      sessionUpdatedAt: { [KEY_A]: last },
      activeLimit: 10,
      historyDays: 30,
      morningDigestTime: "08:00",
      weeklyReviewDay: 7,
      weeklyReviewTime: "23:59",
      now: NOW,
      timeZoneOffsetMinutes: 0,
    };
    const issued = dueRemindersForDevice(base);
    expect(issued.some((item) => item.kind === "stale")).toBe(true);
    expect(dueRemindersForDevice({ ...base, notifications: true })).toEqual(issued);
    expect(dueRemindersForDevice({ ...base, mainDevice: "device-b" })).toEqual([]);
    expect(dueRemindersForDevice({ ...base, mainDevice: null })).toEqual([]);
  });
});
