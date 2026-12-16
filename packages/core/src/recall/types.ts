/**
 * Reminder kinds. New reminders are always `recall` and raise a system notification;
 * `recall_quiet` stays a valid value so old records still fold and display.
 */
export const RECALL_KIND = { notify: "recall", quiet: "recall_quiet" } as const;
export type RecallKind = (typeof RECALL_KIND)[keyof typeof RECALL_KIND];

/** How much of the user's own words the model sees, newest first. */
export const RECALL_USER_CHARS = 6_000;
export const RECALL_TEXT_MAX = 60;
/** Below this text-match score a session is not taken to belong to any topic. */
export const RECALL_MIN_SCORE = 0.25;
/** Similar sessions that vote for a topic when the session has none yet (see voteRecallTopic). */
export const RECALL_VOTE_HITS = 10;
export const RECALL_VOTE_MIN_HITS = 2;
export const RECALL_VOTE_MIN_SHARE = 0.5;
/** The tail of the user's words used as the search query for that vote. */
export const RECALL_QUERY_CHARS = 1_500;
/**
 * Last resort when neither the words nor similar sessions name a topic: the topic most of
 * the sessions in the same working directory went to. Measured on this Mac (2026-12-01) it
 * was right for 79% of placed sessions against 90% for the similar-session vote, so it only
 * applies to a directory with enough placed sessions that mostly agree.
 */
export const RECALL_REPO_MIN_SESSIONS = 5;
export const RECALL_REPO_MIN_SHARE = 0.6;
/**
 * A session recall could not place, or placed by a guess, is watched this long for the
 * topic refining gives it; refining waits for the session to go idle first.
 */
export const RECALL_LATE_MATCH_MS = 30 * 60_000;
export const RECALL_CONCLUSIONS = 10;
export const RECALL_RECENT_FACTS = 12;
export const RECALL_TODOS = 20;
export const RECALL_ITEM_CHARS = 300;
export const RECALL_TOPIC_COOLDOWN_MS = 24 * 60 * 60_000;
export const RECALL_DAILY_LIMIT = 5;
export const RECALL_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
/** Historical sessions of the topic handed to the model as raw excerpts. */
export const RECALL_HISTORY_SESSIONS = 3;
/** Per-session excerpt budget, in characters of the user's own turns. */
export const RECALL_HISTORY_CHARS = 2_400;
/** Sessions tried for an excerpt before the port gives up on missing files. */
export const RECALL_HISTORY_CANDIDATES = 6;
/** The topic's replies newer than this are shown to the model as context. */
export const RECALL_REPLY_KEEP_MS = 14 * 24 * 60 * 60_000;
export const RECALL_REPLIES = 5;

/** One reply the user sent from the reminder popup, as stored on this machine. */
export interface RecallReplyItem {
  day: string | null;
  text: string;
}

/** An excerpt of an older session of the same topic, given to the model as history. */
export interface RecallHistoryItem {
  id: string;
  sessionKey: string;
  day: string | null;
  title: string;
  text: string;
}

export type RecallGrade = "important" | "normal";

export interface RecallMemoryItem {
  id: string;
  kind: "next_step" | "todo" | "conclusion";
  text: string;
  /** Local date the item was written, `YYYY-MM-DD`. */
  day: string | null;
  /** Session that wrote it; null for the topic's next step. */
  sessionKey: string | null;
}

/**
 * Non-citable recent or follow-up facts in the same topic (e.g. conclusions from the
 * current session, recent <12h sessions, or later conclusions in the same session as an
 * open todo). Shown to the model ONLY to verify whether an older memory item is already
 * completed or superseded.
 */
export interface RecallFactItem {
  day: string | null;
  text: string;
}

/** One dialogue turn from the current session, for judging whether an item was just handled. */
export interface RecallDialogueTurn {
  role: "user" | "assistant";
  text: string;
}

export interface RecallMemory {
  topicId: string;
  name: string;
  summary: string;
  /** Last day another session touched this topic. */
  lastActiveDay: string | null;
  items: RecallMemoryItem[];
  recentFacts?: readonly RecallFactItem[];
}

export type RecallDecision =
  | { say: false }
  | { say: true; grade: RecallGrade; text: string; basisId: string; highlight?: string };

/**
 * A session last written longer ago than this is history being rescanned (a restart, a
 * full re-index), not a conversation going on: it is never considered.
 */
export const RECALL_FRESH_MS = 10 * 60_000;

/**
 * Only old work is recalled. A session written within this window is still the present:
 * the conversation itself, a second capture of it from another tool, or something just
 * discussed elsewhere. None of its todos or conclusions are handed back as a reminder.
 */
export const RECALL_RECENT_MS = 12 * 60 * 60_000;
