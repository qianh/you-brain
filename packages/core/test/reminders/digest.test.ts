import { describe, expect, it } from "bun:test";

import { digestHighlights } from "../../src/reminders/digest.js";
import { digestText, textLength } from "../../src/reminders/text.js";
import type { ConclusionState } from "../../src/topics/types.js";

/** 按新到旧给出，和 digestConclusions 的顺序一致。 */
function conclusions(rows: ReadonlyArray<[topicId: string, text: string]>): ConclusionState[] {
  return rows.map(([topicId, text], index) => ({
    conclusionId: `c${index}`,
    topicId,
    sessionKey: "s",
    text,
    ts: new Date(Date.UTC(2026, 11, 15, 23 - index)).toISOString(),
  }));
}

describe("digestHighlights", () => {
  it("每个话题挑一条最像拍板的结论，话题按结论数从多到少", () => {
    const picked = digestHighlights(conclusions([
      ["少", "最新的一条"],
      ["多", "12 项测试通过，已推送 origin/master"],
      ["多", "两阶段统一只取表单客户名，不再读报告"],
      ["多", "比对报告解析失败，转人工"],
      ["少", "较早的一条"],
      ["多", "两阶段统一后完整测试全部通过"],
    ]), 5);
    expect(picked).toEqual([
      { topicId: "多", conclusionId: "c2", text: "两阶段统一只取表单客户名，不再读报告" },
      { topicId: "少", conclusionId: "c0", text: "最新的一条" },
    ]);
  });

  it("结论数相同时最近活动的话题在前，并按上限截断", () => {
    const picked = digestHighlights(conclusions([["乙", "b"], ["甲", "a"], ["丙", "c"]]), 2);
    expect(picked.map(({ topicId }) => topicId)).toEqual(["乙", "甲"]);
  });
});

describe("digestText", () => {
  it("先列今日接续，再列昨天定下的", () => {
    expect(digestText({ followUps: ["重跑任务"], highlights: [{ topic: "法务：合同", text: "只取表单客户名" }] }))
      .toBe("今日接续：\n1. 重跑任务\n昨天定下的：\n· 法务 合同：只取表单客户名");
    expect(digestText({ followUps: [], highlights: [] })).toBe("没有需要接续的昨日待办。\n昨天没有新结论。");
  });

  it("三件接续加五个话题都放得下，每行不超过 60 字", () => {
    const text = digestText({
      followUps: Array.from({ length: 3 }, () => "接".repeat(100)),
      highlights: Array.from({ length: 5 }, (_, index) => ({ topic: `很长的话题名称${index}`.repeat(3), text: "结".repeat(200) })),
    });
    const lines = text.split("\n");
    expect(lines).toHaveLength(10);
    for (const line of lines) expect(textLength(line)).toBeLessThanOrEqual(60);
  });
});
