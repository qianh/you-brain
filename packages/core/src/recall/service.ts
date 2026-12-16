import { localDayKey } from "../consolidate/schedule.js";
import type { LlmBackend } from "../llm/types.js";
import type { CandidateTopic } from "../refine/types.js";
import type { ReminderRecord } from "../store/types.js";
import type { TopicBook } from "../topics/types.js";
import { resolveMergedTopic } from "../topics/zones.js";
import { decideRecallDelivery, recallReminderId } from "./delivery.js";
import type { RecallLogEntry } from "./log.js";
import { matchRecallTopic, voteRecallTopic, voteRepoTopic } from "./match.js";
import { historyCandidates, buildRecallMemory } from "./memory.js";
import {
  RECALL_JSON_SCHEMA,
  buildRecallPrompt,
  parseRecallDecision,
  stripRecallBoilerplate,
} from "./prompt.js";
import {
  RECALL_KIND,
  RECALL_LATE_MATCH_MS,
  RECALL_REPLY_KEEP_MS,
  RECALL_REPLIES,
  RECALL_RETRY_DELAYS_MS,
  RECALL_USER_CHARS,
  type RecallDialogueTurn,
  type RecallGrade,
  type RecallHistoryItem,
  type RecallReplyItem,
} from "./types.js";

export const RECALL_CONSIDERED_CURSOR = "recall.considered";
const CONSIDERED_KEEP_MS = 7 * 24 * 60 * 60_000;
/** How many of the latest user messages are matched against topics when the session has none. */
const MATCH_TURNS = 3;

export interface RecallPorts {
  llm(): LlmBackend | null;
  book(): TopicBook;
  candidateTopics(): CandidateTopic[];
  sessionUpdatedAt(): Readonly<Record<string, string>>;
  reminders(): readonly ReminderRecord[];
  topicMuted(topicId: string): boolean;
  /**
   * Raw excerpts of the topic's older sessions, newest first. Best effort: a read
   * failure returns fewer items or none, and never blocks the reminder.
   */
  history(input: { sessionKeys: readonly string[] }): Promise<readonly RecallHistoryItem[]>;
  /** What the user replied to earlier reminders on this topic, newest first. */
  replies(topicId: string): readonly RecallReplyItem[];
  /**
   * Session keys of indexed sessions closest to the text, best first. Optional: without
   * it a session with no topic waits for refining to place it.
   */
  similarSessions?(text: string): Promise<readonly string[]>;
  /**
   * Other sessions that ran in the same working directory as this one. Optional: the last
   * thing tried when neither the words nor similar sessions name a topic.
   */
  repoSessions?(sessionKey: string): Promise<readonly string[]>;
  emit(data: {
    reminderId: string;
    kind: string;
    topicId: string;
    text: string;
    sessionKey?: string;
    recall: { grade: RecallGrade; highlight?: string };
  }): Promise<void>;
  /** A newer reminder for the topic takes the old one's place. */
  resolve(data: { reminderId: string; topicId: string | null }): Promise<void>;
  cursors: { get(key: string): string | null; set(key: string, value: string): void };
  log(entry: RecallLogEntry): void;
  nowMs(): number;
  timeZone(): string;
}

interface RecallTask {
  sessionKey: string;
  topicId: string;
  userTurns: readonly string[];
  dialogue?: readonly RecallDialogueTurn[] | undefined;
  dueAt: number;
  failures: number;
}

/** A session whose topic is a guess or unknown, until refining places it. */
interface Unplaced {
  userTurns: readonly string[];
  dialogue?: readonly RecallDialogueTurn[] | undefined;
  /** The topic this session was last considered under; null when none was found. */
  topicId: string | null;
  since: number;
}

interface ConsideredEntry {
  sessionKey: string;
  topicId: string;
  ts: string;
}

/**
 * Decides, for a session that just got a new user message, whether the topic's memory holds
 * something worth saying now. `consider` only queues; `tick` runs one due task at a time.
 * Nothing here throws into the caller: a reminder must never get in the way of collecting.
 */
export class RecallService {
  readonly #ports: RecallPorts;
  readonly #queue: RecallTask[] = [];
  readonly #turnCounts = new Map<string, number>();
  readonly #unplaced = new Map<string, Unplaced>();
  readonly #guessing = new Set<string>();
  /** How the topic of a session not placed yet was found, for the log. */
  readonly #via = new Map<string, NonNullable<RecallLogEntry["via"]>>();
  #running = false;

  constructor(ports: RecallPorts) {
    this.#ports = ports;
  }

  pending(): number {
    return this.#queue.length;
  }

  consider(input: {
    sessionKey: string;
    userTurns: readonly string[];
    dialogue?: readonly RecallDialogueTurn[] | undefined;
  }): void {
    try {
      this.#consider(input);
    } catch {
      // A broken port never reaches the caller.
    }
  }

  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      this.#placeLate();
      const now = this.#ports.nowMs();
      const task = this.#queue.find((item) => item.dueAt <= now);
      if (task) await this.#run(task);
    } catch {
      // See consider().
    } finally {
      this.#running = false;
    }
  }

  #consider(input: {
    sessionKey: string;
    userTurns: readonly string[];
    dialogue?: readonly RecallDialogueTurn[] | undefined;
  }): void {
    const cleanedTurns = input.userTurns.map(stripRecallBoilerplate).filter((text) => text !== "");
    const { sessionKey, dialogue } = input;
    const previous = this.#turnCounts.get(sessionKey);
    if (cleanedTurns.length === 0 || (previous !== undefined && cleanedTurns.length <= previous)) return;
    this.#turnCounts.set(sessionKey, cleanedTurns.length);
    const now = this.#ports.nowMs();

    const book = this.#ports.book();
    const assigned = book.memory.sessions.get(sessionKey)?.topicId ?? null;
    const userText = cleanedTurns.slice(-MATCH_TURNS).join("\n").slice(-RECALL_USER_CHARS);
    // A topic already guessed for this session is kept: one search per session is enough.
    const guessed = assigned === null ? (this.#unplaced.get(sessionKey)?.topicId ?? null) : null;
    const topicId =
      guessed ??
      matchRecallTopic({
        assignedTopicId: assigned,
        userText,
        topics: this.#ports.candidateTopics(),
        book,
      });
    if (assigned !== null) {
      this.#unplaced.delete(sessionKey);
      this.#via.delete(sessionKey);
    } else {
      if (guessed === null && topicId !== null) this.#via.set(sessionKey, "words");
      const watched = this.#unplaced.get(sessionKey);
      this.#unplaced.set(sessionKey, {
        userTurns: cleanedTurns,
        dialogue,
        topicId: topicId ?? watched?.topicId ?? null,
        since: watched?.since ?? now,
      });
    }
    if (topicId === null) {
      if (this.#ports.similarSessions || this.#ports.repoSessions) {
        this.#guess(sessionKey, userText);
        return;
      }
      this.#log({ sessionKey, topicId: null, outcome: "no-topic" });
      return;
    }
    this.#queueFor({ sessionKey, topicId, userTurns: cleanedTurns, dialogue });
  }

  /**
   * Looks for the topic among the sessions most similar to what was said. Runs detached;
   * a session already being looked up is not looked up twice.
   */
  #guess(sessionKey: string, userText: string): void {
    const similar = this.#ports.similarSessions;
    const sameRepo = this.#ports.repoSessions;
    if ((!similar && !sameRepo) || this.#guessing.has(sessionKey)) return;
    this.#guessing.add(sessionKey);
    void (async () => {
      let topicId: string | null = null;
      try {
        if (similar) {
          const hits = await similar.call(this.#ports, userText);
          topicId = voteRecallTopic({ sessionKey, hits, book: this.#ports.book() });
          if (topicId !== null) this.#via.set(sessionKey, "similar");
        }
        if (topicId === null && sameRepo) {
          const sessions = await sameRepo.call(this.#ports, sessionKey);
          topicId = voteRepoTopic({ sessionKey, sessions, book: this.#ports.book() });
          if (topicId !== null) this.#via.set(sessionKey, "repo");
        }
      } catch {
        topicId = null;
      } finally {
        this.#guessing.delete(sessionKey);
      }
      const watched = this.#unplaced.get(sessionKey);
      if (topicId === null || !watched) {
        this.#log({ sessionKey, topicId: null, outcome: "no-topic" });
        return;
      }
      watched.topicId = topicId;
      this.#queueFor({ sessionKey, topicId, userTurns: watched.userTurns, dialogue: watched.dialogue });
    })().catch(() => {
      // See consider().
    });
  }

  /**
   * Refining places a session only once it has gone idle. When that topic differs from the
   * one recall used (or recall found none), the session is considered again under it.
   */
  #placeLate(): void {
    if (this.#unplaced.size === 0) return;
    const now = this.#ports.nowMs();
    const book = this.#ports.book();
    for (const [sessionKey, watched] of [...this.#unplaced]) {
      if (now - watched.since > RECALL_LATE_MATCH_MS) {
        this.#unplaced.delete(sessionKey);
        this.#via.delete(sessionKey);
        continue;
      }
      const assigned = book.memory.sessions.get(sessionKey)?.topicId ?? null;
      if (assigned === null) continue;
      this.#unplaced.delete(sessionKey);
      this.#via.delete(sessionKey);
      const topicId = resolveMergedTopic(book, assigned);
      if (topicId === watched.topicId) continue;
      this.#queueFor({ sessionKey, topicId, userTurns: watched.userTurns, dialogue: watched.dialogue });
    }
  }

  #queueFor(input: {
    sessionKey: string;
    topicId: string;
    userTurns: readonly string[];
    dialogue?: readonly RecallDialogueTurn[] | undefined;
  }): void {
    const { sessionKey, topicId, userTurns: cleanedTurns, dialogue } = input;
    const now = this.#ports.nowMs();
    const book = this.#ports.book();
    if (this.#ports.topicMuted(topicId)) {
      this.#log({ sessionKey, topicId, outcome: "muted" });
      return;
    }
    if (this.#isConsidered(sessionKey, topicId)) return;
    const queued = this.#queue.find((task) => task.sessionKey === sessionKey && task.topicId === topicId);
    if (queued) {
      queued.userTurns = cleanedTurns;
      queued.dialogue = dialogue;
      return;
    }
    const memory = buildRecallMemory({
      book,
      topicId,
      sessionKey,
      sessionUpdatedAt: this.#ports.sessionUpdatedAt(),
      timeZone: this.#ports.timeZone(),
      nowMs: now,
    });
    if (memory === null) {
      this.#log({ sessionKey, topicId, outcome: "no-memory" });
      return;
    }
    this.#queue.push({ sessionKey, topicId, userTurns: cleanedTurns, dialogue, dueAt: now, failures: 0 });
  }

  async #run(task: RecallTask): Promise<void> {
    const { sessionKey, topicId } = task;
    let failure: string | null = null;
    try {
      const llm = this.#ports.llm();
      if (llm === null) throw new Error("没有可用的模型");
      const memory = buildRecallMemory({
        book: this.#ports.book(),
        topicId,
        sessionKey,
        sessionUpdatedAt: this.#ports.sessionUpdatedAt(),
        timeZone: this.#ports.timeZone(),
        nowMs: this.#ports.nowMs(),
      });
      if (memory === null) {
        this.#drop(task);
        this.#log({ sessionKey, topicId, outcome: "no-memory" });
        return;
      }
      const history = await this.#history(memory.topicId, sessionKey);
      const replies = this.#recentReplies(memory.topicId);
      const prompt = buildRecallPrompt({
        memory,
        userTurns: task.userTurns,
        today: localDayKey(new Date(this.#ports.nowMs()), this.#ports.timeZone()),
        ...(history.length > 0 ? { history } : {}),
        ...(replies.length > 0 ? { replies } : {}),
        ...(task.dialogue && task.dialogue.length > 0 ? { dialogue: task.dialogue } : {}),
      });
      const raw = await llm.complete({
        system: prompt.system,
        user: prompt.user,
        jsonSchema: RECALL_JSON_SCHEMA,
      });
      const decision = parseRecallDecision(raw, memory, history);
      if (!decision.say) {
        this.#finish(task);
        this.#log({ sessionKey, topicId, outcome: "silent" });
        return;
      }
      const reminderId = recallReminderId(sessionKey, topicId);
      if (this.#ports.reminders().some((item) => item.reminderId === reminderId)) {
        this.#finish(task);
        this.#log({ sessionKey, topicId, outcome: "duplicate" });
        return;
      }
      const now = this.#ports.nowMs();
      const delivery = decideRecallDelivery({
        grade: decision.grade,
        topicId,
        reminders: this.#ports.reminders(),
        nowMs: now,
        timeZone: this.#ports.timeZone(),
      });
      if (delivery.kind === null) {
        this.#finish(task);
        this.#log({
          sessionKey,
          topicId,
          outcome: "suppressed",
          grade: decision.grade,
          reason: delivery.reason,
          text: decision.text,
        });
        return;
      }
      const basisMemory = memory.items.find((item) => item.id === decision.basisId);
      const basisHistory = history.find((item) => item.id === decision.basisId);
      const source = basisMemory?.sessionKey ?? basisHistory?.sessionKey ?? null;
      await this.#ports.emit({
        reminderId,
        kind: delivery.kind,
        topicId,
        text: decision.text,
        recall: { grade: decision.grade, ...(decision.highlight ? { highlight: decision.highlight } : {}) },
        ...(source === null ? {} : { sessionKey: source }),
      });
      await this.#supersede(topicId, reminderId);
      this.#finish(task);
      this.#log({
        sessionKey,
        topicId,
        outcome: "issued",
        grade: decision.grade,
        kind: delivery.kind,
        reason: delivery.reason,
        text: decision.text,
      });
      return;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    this.#retryOrGiveUp(task, failure);
  }

  /** Best effort: a history read that fails never blocks the reminder. */
  async #history(topicId: string, sessionKey: string): Promise<readonly RecallHistoryItem[]> {
    try {
      const candidates = historyCandidates({
        book: this.#ports.book(),
        topicId,
        sessionKey,
        sessionUpdatedAt: this.#ports.sessionUpdatedAt(),
        nowMs: this.#ports.nowMs(),
      });
      if (candidates.length === 0) return [];
      return await this.#ports.history({ sessionKeys: candidates });
    } catch {
      return [];
    }
  }

  #recentReplies(topicId: string): readonly RecallReplyItem[] {
    const now = this.#ports.nowMs();
    return this.#ports
      .replies(topicId)
      .filter((reply) => reply.day === null || now - this.#dayMs(reply.day) <= RECALL_REPLY_KEEP_MS)
      .slice(0, RECALL_REPLIES);
  }

  #dayMs(day: string): number {
    const ms = Date.parse(`${day}T00:00:00Z`);
    return Number.isNaN(ms) ? 0 : ms;
  }

  /** A newer reminder takes over: open ones for the same topic are closed as handled. */
  async #supersede(topicId: string, keepReminderId: string): Promise<void> {
    const stale = this.#ports.reminders().filter(
      (item) =>
        item.topicId === topicId &&
        item.reminderId !== keepReminderId &&
        (item.kind === RECALL_KIND.notify || item.kind === RECALL_KIND.quiet) &&
        (item.status === "open" || item.status === "snoozed"),
    );
    for (const item of stale) {
      try {
        await this.#ports.resolve({ reminderId: item.reminderId, topicId });
        this.#log({ sessionKey: "", topicId, outcome: "superseded", text: item.text });
      } catch {
        // Closing the old one is cosmetic; the new reminder is already out.
      }
    }
  }

  #retryOrGiveUp(task: RecallTask, reason: string): void {    task.failures += 1;
    const delay = RECALL_RETRY_DELAYS_MS[task.failures - 1];
    if (delay === undefined) {
      this.#drop(task);
      this.#log({ sessionKey: task.sessionKey, topicId: task.topicId, outcome: "gave-up", reason });
      return;
    }
    task.dueAt = this.#ports.nowMs() + delay;
    this.#log({ sessionKey: task.sessionKey, topicId: task.topicId, outcome: "failed", reason });
  }

  #drop(task: RecallTask): void {
    const index = this.#queue.indexOf(task);
    if (index >= 0) this.#queue.splice(index, 1);
  }

  /** The task is settled for good: leave the queue and remember not to ask again. */
  #finish(task: RecallTask): void {
    this.#drop(task);
    const now = this.#ports.nowMs();
    const kept = this.#readConsidered().filter(
      (entry) => now - Date.parse(entry.ts) < CONSIDERED_KEEP_MS,
    );
    kept.push({ sessionKey: task.sessionKey, topicId: task.topicId, ts: new Date(now).toISOString() });
    this.#ports.cursors.set(RECALL_CONSIDERED_CURSOR, JSON.stringify(kept));
  }

  #isConsidered(sessionKey: string, topicId: string): boolean {
    return this.#readConsidered().some(
      (entry) => entry.sessionKey === sessionKey && entry.topicId === topicId,
    );
  }

  #readConsidered(): ConsideredEntry[] {
    const raw = this.#ports.cursors.get(RECALL_CONSIDERED_CURSOR);
    if (raw === null) return [];
    try {
      const value: unknown = JSON.parse(raw);
      if (!Array.isArray(value)) return [];
      return value.filter(
        (entry): entry is ConsideredEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as ConsideredEntry).sessionKey === "string" &&
          typeof (entry as ConsideredEntry).topicId === "string" &&
          typeof (entry as ConsideredEntry).ts === "string",
      );
    } catch {
      return [];
    }
  }

  #log(entry: Omit<RecallLogEntry, "ts">): void {
    try {
      const via = entry.via ?? (entry.topicId !== null ? this.#via.get(entry.sessionKey) : undefined);
      this.#ports.log({ ts: new Date(this.#ports.nowMs()).toISOString(), ...entry, ...(via ? { via } : {}) });
    } catch {
      // The record is for tuning; losing a line must not change what the user sees.
    }
  }
}
