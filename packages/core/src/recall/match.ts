import type { CandidateTopic } from "../refine/types.js";
import { rankTopicsByText } from "../topics/similarity.js";
import type { TopicBook } from "../topics/types.js";
import { resolveMergedTopic } from "../topics/zones.js";
import {
  RECALL_MIN_SCORE,
  RECALL_REPO_MIN_SESSIONS,
  RECALL_REPO_MIN_SHARE,
  RECALL_VOTE_HITS,
  RECALL_VOTE_MIN_HITS,
  RECALL_VOTE_MIN_SHARE,
} from "./types.js";

/**
 * The topic a session is about, or null when there is no good guess.
 * A session the refiner already placed keeps its topic; otherwise the user's words are
 * matched against topic names, aliases, summaries and recent titles. No model call.
 */
export function matchRecallTopic(input: {
  assignedTopicId: string | null;
  userText: string;
  topics: readonly CandidateTopic[];
  book: TopicBook;
}): string | null {
  if (input.assignedTopicId) return resolveMergedTopic(input.book, input.assignedTopicId);
  const best = rankTopicsByText(input.topics, input.userText)[0];
  if (!best || best.score < RECALL_MIN_SCORE) return null;
  return resolveMergedTopic(input.book, best.topic.topicId);
}

/**
 * Votes a topic from the sessions most similar to what the user just said.
 * Refining waits for the session to go idle, so a fresh session has no topic yet; the
 * sessions the search index finds closest to it usually do. Hits are ranked best first.
 * Each of the first `RECALL_VOTE_HITS` counts 1/(rank+1); a topic wins only with at
 * least `RECALL_VOTE_MIN_HITS` hits and `RECALL_VOTE_MIN_SHARE` of the total weight,
 * where hits without a topic still count towards the total.
 * Calibrated 2026-12-01 on 213 real sessions that had matched nothing (truth: the topic
 * refining gave them later), with the RRF-ranked index: 126 right, 14 wrong, 73 unmatched.
 */
export function voteRecallTopic(input: {
  sessionKey: string;
  hits: readonly string[];
  book: TopicBook;
}): string | null {
  const top = input.hits.filter((key) => key !== input.sessionKey).slice(0, RECALL_VOTE_HITS);
  let total = 0;
  const votes = new Map<string, { weight: number; hits: number }>();
  top.forEach((key, rank) => {
    const weight = 1 / (rank + 1);
    total += weight;
    const assigned = input.book.memory.sessions.get(key)?.topicId;
    if (!assigned) return;
    const topicId = resolveMergedTopic(input.book, assigned);
    const vote = votes.get(topicId) ?? { weight: 0, hits: 0 };
    vote.weight += weight;
    vote.hits += 1;
    votes.set(topicId, vote);
  });
  let best: [string, { weight: number; hits: number }] | null = null;
  for (const entry of votes) {
    if (best === null || entry[1].weight > best[1].weight) best = entry;
  }
  if (best === null || total === 0) return null;
  if (best[1].hits < RECALL_VOTE_MIN_HITS || best[1].weight / total < RECALL_VOTE_MIN_SHARE) return null;
  return best[0];
}

/** The topic most sessions from the same working directory are in, when enough of them agree. */
export function voteRepoTopic(input: { sessionKey: string; sessions: readonly string[]; book: TopicBook }): string | null {
  const counts = new Map<string, number>();
  let placed = 0;
  for (const key of new Set(input.sessions)) {
    if (key === input.sessionKey) continue;
    const assigned = input.book.memory.sessions.get(key)?.topicId;
    if (!assigned) continue;
    const topicId = resolveMergedTopic(input.book, assigned);
    counts.set(topicId, (counts.get(topicId) ?? 0) + 1);
    placed += 1;
  }
  if (placed < RECALL_REPO_MIN_SESSIONS) return null;
  let best: [string, number] | null = null;
  for (const entry of counts) if (best === null || entry[1] > best[1]) best = entry;
  return best && best[1] / placed >= RECALL_REPO_MIN_SHARE ? best[0] : null;
}
