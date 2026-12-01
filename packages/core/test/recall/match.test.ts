import { describe, expect, it } from "bun:test";

import { matchRecallTopic, voteRecallTopic, voteRepoTopic } from "../../src/recall/index.js";
import type { CandidateTopic } from "../../src/refine/types.js";
import { sessionKey } from "../topics/helpers.js";
import { OLD, event, recallBook } from "./fixture.js";

const topics: CandidateTopic[] = [
  { topicId: "topic-a", name: "海运运价预测", aliases: ["运价"], summary: "预测海运运价", zone: "active" },
  { topicId: "topic-c", name: "Agent Reach", aliases: [], summary: "接入外部信息源", zone: "active" },
];

describe("matchRecallTopic", () => {
  const book = recallBook();

  it("会话已有话题时直接用，并跟随合并", () => {
    expect(matchRecallTopic({ assignedTopicId: "topic-b", userText: "无关", topics, book })).toBe("topic-a");
    expect(matchRecallTopic({ assignedTopicId: "topic-c", userText: "无关", topics, book })).toBe("topic-c");
  });

  it("没有话题时按文本匹配", () => {
    expect(
      matchRecallTopic({ assignedTopicId: null, userText: "海运运价预测这次改成按周重训", topics, book }),
    ).toBe("topic-a");
  });

  it("分数不够或完全无关时返回 null", () => {
    expect(matchRecallTopic({ assignedTopicId: null, userText: "今天中午吃什么", topics, book })).toBeNull();
    expect(matchRecallTopic({ assignedTopicId: null, userText: "", topics, book })).toBeNull();
  });

  it("只有零星重合（分数低于阈值）也不算匹配", () => {
    // 与「Agent Reach」的概要只共享「接入」，实测分数约 0.2。
    expect(matchRecallTopic({ assignedTopicId: null, userText: "帮我看看这个接口怎么接入", topics, book })).toBeNull();
  });
});

describe("voteRecallTopic", () => {
  const SELF = sessionKey(9);
  const A2 = sessionKey(2);
  const C1 = sessionKey(3);
  const NONE = sessionKey(4);
  const book = recallBook([
    event("topic.assigned", { topicId: "topic-b", sessionKey: A2 }, "2026-11-09T05:00:00.000Z"),
    event("topic.assigned", { topicId: "topic-c", sessionKey: C1 }, "2026-11-09T06:00:00.000Z"),
  ]);

  it("两个以上相似会话指向同一话题且占多数时选它，并跟随合并", () => {
    // A2 归在已并入 A 的 B 下。
    expect(voteRecallTopic({ sessionKey: SELF, hits: [OLD, A2, C1], book })).toBe("topic-a");
  });

  it("跳过会话自己", () => {
    expect(voteRecallTopic({ sessionKey: OLD, hits: [OLD, A2, C1], book })).toBeNull();
  });

  it("只有一个会话指向该话题时不选", () => {
    expect(voteRecallTopic({ sessionKey: SELF, hits: [OLD, C1], book })).toBeNull();
  });

  it("没有话题的相似会话也计入总权重，占比不够时不选", () => {
    expect(voteRecallTopic({ sessionKey: SELF, hits: [NONE, C1, OLD, A2], book })).toBeNull();
  });

  it("没有命中时返回 null", () => {
    expect(voteRecallTopic({ sessionKey: SELF, hits: [], book })).toBeNull();
  });
});

describe("voteRepoTopic", () => {
  const SELF = sessionKey(9);
  const keys = [2, 3, 4, 5, 6, 7].map((n) => sessionKey(n));
  function bookOf(topics: string[]) {
    return recallBook(
      topics.map((topicId, index) => event("topic.assigned", { topicId, sessionKey: keys[index] as string }, "2026-11-09T05:00:00.000Z")),
    );
  }

  it("同目录至少 5 个已归会话、六成以上在同一话题时选它，并跟随合并", () => {
    const book = bookOf(["topic-a", "topic-b", "topic-a", "topic-c", "topic-a"]);
    expect(voteRepoTopic({ sessionKey: SELF, sessions: [SELF, ...keys.slice(0, 5)], book })).toBe("topic-a");
  });

  it("已归会话不到 5 个时不选", () => {
    const book = bookOf(["topic-a", "topic-a", "topic-a", "topic-a"]);
    expect(voteRepoTopic({ sessionKey: SELF, sessions: keys.slice(0, 4), book })).toBeNull();
  });

  it("没有话题占到六成时不选", () => {
    const book = bookOf(["topic-a", "topic-c", "topic-a", "topic-c", "topic-c", "topic-a"]);
    expect(voteRepoTopic({ sessionKey: SELF, sessions: keys, book })).toBeNull();
  });
});
