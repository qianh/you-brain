import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeckSessionNotice, ReminderView } from "@you-brain/core/http/types.js";

import { buildPopupQueue, popupSelection } from "../../src/pages/popup-queue.js";
import { PopupHeading, PopupText } from "../../src/pages/reminder-popup.js";

function reminder(id: string, issuedAt: string, overrides: Partial<ReminderView> = {}): ReminderView {
  return {
    reminderId: id,
    kind: "recall",
    status: "open",
    topicId: "t1",
    topicName: "话题",
    text: `提醒 ${id}`,
    until: null,
    issuedAt,
    sessionKey: null,
    reply: null,
    ...overrides,
  };
}

function notice(seq: number, at: string, overrides: Partial<DeckSessionNotice> = {}): DeckSessionNotice {
  return {
    seq,
    pane: 7,
    kind: "waiting",
    status: "open",
    sessionName: "you-brain",
    agent: "Claude",
    cwd: "/Users/hong/John/ai/you-brain",
    title: "you-brain 在等你回复",
    body: "确认继续吗？",
    at,
    ...overrides,
  };
}

describe("popup presentation", () => {
  function render(item: ReminderView | DeckSessionNotice) {
    const [current] = "reminderId" in item ? buildPopupQueue([item], []) : buildPopupQueue([], [item]);
    if (!current) throw new Error("expected an open item");
    return {
      heading: renderToStaticMarkup(createElement(PopupHeading, { current, language: "zh" })),
      text: renderToStaticMarkup(createElement(PopupText, { current })),
    };
  }

  test("only explicit important reminders get the badge, and highlighting preserves plain text", () => {
    const item = reminder("1", "2026-11-18T08:00:00.000Z", { text: "重要：检查 <test> 配置" });
    expect(render(item).heading).not.toContain("重要");
    const normal = render({ ...item, recall: { grade: "normal", highlight: "不在原文" } });
    expect(normal.heading).not.toContain("重要");
    expect(normal.text).toBe("重要：检查 &lt;test&gt; 配置");
    const important = render({ ...item, recall: { grade: "important", highlight: "<test>" } });
    expect(important.heading).toContain("重要");
    expect(important.text).toBe("重要：检查 <strong>&lt;test&gt;</strong> 配置");
  });

  test("自主任务失败只标记需处理，只有实际提问才显示等你回复", () => {
    const item = notice(3, "2026-11-18T08:00:00.000Z", { source: "mission",
      externalTarget: { appId: "mission", taskId: "mission:sample", agentId: "result:2" } });
    const heading = render(item).heading;
    expect(heading).toContain("自主任务");
    expect(heading).toContain("需处理");
    expect(heading).not.toContain("终端提醒");
    expect(render({ ...item, externalTarget: { ...item.externalTarget!, agentId: "question:2" } }).heading).toContain("等你回复");
  });

  test("uses terminal status and falls back to the title for empty messages", () => {
    const item = notice(1, "2026-11-18T08:00:00.000Z");
    expect(render(item).heading).toContain("等你回复");
    const done = render({ ...item, kind: "done", body: "", title: "任务结束" });
    expect(done.heading).toContain("已完成");
    expect(done.text).toBe("任务结束");
  });
});

describe("buildPopupQueue", () => {
  test("keeps the selected reply target when a newer terminal notice arrives", () => {
    const pending = reminder("1", "2026-11-18T08:00:00.000Z");
    const queue = buildPopupQueue([pending], [notice(1, "2026-11-18T08:02:00.000Z")]);
    expect(popupSelection(queue, null).current?.key).toBe("terminal:1");
    const selected = popupSelection(queue, "reminder:1");
    expect(selected.index).toBe(1);
    expect(selected.current?.key).toBe("reminder:1");
    const fallback = popupSelection(queue.slice(0, 1), "reminder:1");
    expect(fallback.index).toBe(0);
    expect(fallback.current?.key).toBe("terminal:1");
    expect(popupSelection([], "reminder:1").current).toBeNull();
    expect(popupSelection(null, null).current).toBeNull();
  });

  test("merges open recall reminders and open terminal notices in newest-first order", () => {
    const queue = buildPopupQueue(
      [
        reminder("r-old", "2026-11-18T08:00:00.000Z"),
        reminder("r-closed", "2026-11-18T08:05:00.000Z", { status: "done" }),
        reminder("r-digest", "2026-11-18T08:06:00.000Z", { kind: "morning_digest" }),
        reminder("r-new", "2026-11-18T08:04:00.000Z"),
      ],
      [
        notice(1, "2026-11-18T08:02:00.000Z"),
        notice(2, "2026-11-18T08:07:00.000Z", { status: "closed" }),
        notice(3, "2026-11-18T08:08:00.000Z", { kind: "done", title: "you-brain 已完成", body: "" }),
      ],
    );
    expect(queue.map((item) => item.key)).toEqual([
      "terminal:3",
      "reminder:r-new",
      "terminal:1",
      "reminder:r-old",
    ]);
  });

  test("silent mode only shows open terminal notices that need input", () => {
    const queue = buildPopupQueue(
      [reminder("r-new", "2026-11-18T08:10:00.000Z")],
      [
        notice(1, "2026-11-18T08:02:00.000Z"),
        notice(2, "2026-11-18T08:07:00.000Z", { status: "closed" }),
        notice(3, "2026-11-18T08:08:00.000Z", { kind: "done" }),
        notice(4, "2026-11-18T08:09:00.000Z"),
      ],
      true,
    );
    expect(queue.map((item) => item.key)).toEqual(["terminal:4", "terminal:1"]);
  });
});
