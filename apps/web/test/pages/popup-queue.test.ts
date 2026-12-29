import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeckSessionNotice, ReminderView } from "@you-brain/core/http/types.js";
import type { MailNotice } from "@you-brain/core/mail/types.js";

import { buildPopupQueue, mailNoticeToTaskInput, popupSelection } from "../../src/pages/popup-queue.js";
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
    kind: "waiting",
    status: "open",
    sessionName: "you-brain",
    agent: "grok-bot",
    source: "grok-bot",
    externalTarget: { appId: "grok-bot", agentId: "agent", taskId: "task-" + seq },
    title: "you-brain 在等你回复",
    body: "确认继续吗？",
    at,
    ...overrides,
  };
}

function mailNotice(seq: number, at: string, overrides: Partial<MailNotice> = {}): MailNotice {
  return {
    seq,
    kind: "mail",
    accountId: "a1",
    accountLabel: "工作邮箱",
    status: "open",
    mailId: 100 + seq,
    sender: "张三",
    subject: "报价确认",
    category: "work",
    summary: "张三请你周五前确认报价单",
    title: "📧 张三",
    body: "张三请你周五前确认报价单\n工作邮箱 · 报价确认",
    at,
    ...overrides,
  };
}

describe("popup presentation", () => {
  function render(item: ReminderView | DeckSessionNotice | MailNotice) {
    const [current] =
      "reminderId" in item
        ? buildPopupQueue([item], [])
        : item.kind === "mail"
          ? buildPopupQueue([], [], false, [item])
          : buildPopupQueue([], [item]);
    if (!current) throw new Error("expected an open item");
    return {
      heading: renderToStaticMarkup(createElement(PopupHeading, { current, language: "zh" })),
      text: renderToStaticMarkup(createElement(PopupText, { current, language: "zh" })),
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

  test("uses task status and falls back to the title for empty messages", () => {
    const item = notice(1, "2026-11-18T08:00:00.000Z");
    expect(render(item).heading).toContain("等你回复");
    const done = render({ ...item, kind: "done", body: "", title: "任务结束" });
    expect(done.heading).toContain("已完成");
    expect(done.text).toBe("任务结束");
  });

  test("Herdr uses its own label, keeps waiting alerts in silent mode and hides completions", () => {
    const item = notice(1, "2026-11-18T08:00:00.000Z", {
      source: "herdr", externalTarget: { appId: "herdr", agentId: "event", taskId: "herdr:session" },
      canReply: false,
    });
    expect(render(item).heading).toContain("Herdr 任务");
    expect(render(item).heading).toContain("需要处理");
    expect(buildPopupQueue([], [item, { ...item, seq: 2, kind: "done" }], true).map((i) => i.key)).toEqual(["task:1"]);
    expect(buildPopupQueue([], [{ ...item, source: "grok-bot" }])).toHaveLength(0);
  });

  test("renders triaged mail heading, security badge, summary with subject, and unjudged fallback", () => {
    const work = render(mailNotice(1, "2026-11-18T08:00:00.000Z"));
    expect(work.heading).toContain("重要邮件");
    expect(work.heading).not.toContain("安全提醒");
    expect(work.text).toContain("张三请你周五前确认报价单");
    expect(work.text).toContain("报价确认");

    const security = render(mailNotice(2, "2026-11-18T08:01:00.000Z", { category: "security", summary: "账号异地登录" }));
    expect(security.heading).toContain("安全提醒");

    const unjudged = render(
      mailNotice(3, "2026-11-18T08:02:00.000Z", { category: "unjudged", summary: "", unjudged: true, subject: "合同签章" }),
    );
    expect(unjudged.heading).toContain("原样提醒");
    expect(unjudged.text).toContain("合同签章");
    expect(unjudged.text).toContain("模型暂时判断不了");
  });
});

describe("buildPopupQueue", () => {
  test("keeps the selected reply target when a newer task notice arrives", () => {
    const pending = reminder("1", "2026-11-18T08:00:00.000Z");
    const queue = buildPopupQueue([pending], [notice(1, "2026-11-18T08:02:00.000Z")]);
    expect(popupSelection(queue, null).current?.key).toBe("task:1");
    const selected = popupSelection(queue, "reminder:1");
    expect(selected.index).toBe(1);
    expect(selected.current?.key).toBe("reminder:1");
    const fallback = popupSelection(queue.slice(0, 1), "reminder:1");
    expect(fallback.index).toBe(0);
    expect(fallback.current?.key).toBe("task:1");
    expect(popupSelection([], "reminder:1").current).toBeNull();
    expect(popupSelection(null, null).current).toBeNull();
  });

  test("merges open recall reminders and open task notices in newest-first order", () => {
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
      "task:3",
      "reminder:r-new",
      "task:1",
      "reminder:r-old",
    ]);
  });

  test("silent mode only shows open task notices that need input", () => {
    const queue = buildPopupQueue(
      [reminder("r-new", "2026-11-18T08:10:00.000Z")],
      [
        notice(1, "2026-11-18T08:02:00.000Z"),
        notice(2, "2026-11-18T08:07:00.000Z", { status: "closed" }),
        notice(3, "2026-11-18T08:08:00.000Z", { kind: "done" }),
        notice(4, "2026-11-18T08:09:00.000Z"),
      ],
      true,
      [mailNotice(1, "2026-11-18T08:11:00.000Z")],
    );
    expect(queue.map((item) => item.key)).toEqual(["task:4", "task:1"]);
  });

  test("includes only open triaged mail notices with mailId and converts to TODO cleanly", () => {
    const plainSystemMail: MailNotice = {
      seq: 2,
      kind: "mail",
      accountId: "a1",
      status: "open",
      title: "邮件已发出，但没能存进「已发送」",
      body: "超时",
      at: "2026-11-18T08:09:00.000Z",
    };
    const queue = buildPopupQueue(
      [reminder("r1", "2026-11-18T08:01:00.000Z")],
      [notice(1, "2026-11-18T08:03:00.000Z")],
      false,
      [
        mailNotice(1, "2026-11-18T08:05:00.000Z"),
        plainSystemMail,
        mailNotice(3, "2026-11-18T08:06:00.000Z", { status: "closed" }),
      ],
    );
    expect(queue.map((item) => item.key)).toEqual(["mail:1", "task:1", "reminder:r1"]);

    const task = mailNoticeToTaskInput(mailNotice(1, "2026-11-18T08:05:00.000Z", { category: "security" }));
    expect(task.title).toContain("张三");
    expect(task.priority).toBe(1);
    expect(task.description).toContain("工作邮箱");
  });
});
