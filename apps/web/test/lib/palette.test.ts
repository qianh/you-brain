import { describe, expect, test } from "bun:test";

import { matchTopics, oneLine } from "../../src/lib/palette.js";

const topic = (name: string, summary: string, lastActive: string | null, aliases: string[] = []) => ({ name, summary, lastActive, aliases });

describe("Command palette topics", () => {
  const topics = [
    topic("旧合同系统", "", "2026-01-01"),
    topic("网关", "顺带做过合同比对", "2026-12-09"),
    topic("法务", "", "2026-12-01", ["合同审批"]),
    topic("无关", "别的事", "2026-12-08"),
  ];

  test("puts name and alias matches before summary mentions, newest first", () => {
    expect(matchTopics(topics, " 合同 ").map((item) => item.name)).toEqual(["法务", "旧合同系统", "网关"]);
  });

  test("keeps at most the limit and lists nothing for an empty query", () => {
    expect(matchTopics(topics, "合同", 1).map((item) => item.name)).toEqual(["法务"]);
    expect(matchTopics(topics, "  ")).toEqual([]);
    expect(matchTopics(topics, "找不到")).toEqual([]);
  });

  test("ignores case", () => {
    expect(matchTopics([topic("TTY7 Gateway", "", null)], "tty7")).toHaveLength(1);
  });

  test("flattens excerpts to one line", () => {
    expect(oneLine("  a \n\n b\t c ")).toBe("a b c");
  });
});
