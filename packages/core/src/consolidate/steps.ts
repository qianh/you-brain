import type { EventOf, EventType } from "@you-brain/protocol";

import { isLlmAbortError } from "../llm/errors.js";
import type { LlmBackend } from "../llm/types.js";
import type { TopicBook } from "../topics/types.js";
import { partitionTopics } from "../topics/zones.js";
import { completeJsonWithRetry } from "./llm-json.js";
import { normalizeMergePairs, parseTopicRewrite } from "./normalize.js";
import { buildMergeSuggestionsPrompt, buildTopicSummaryPrompt } from "./prompt.js";
import { finishedDayOf, instantOnLocalDay } from "./schedule.js";
import { MERGE_SUGGESTIONS_JSON_SCHEMA, TOPIC_SUMMARY_JSON_SCHEMA } from "./schema.js";
import {
  recentTopicSessions,
  selectChangedTopics,
  selectMergeCandidates,
} from "./select.js";
import type { TopicFilesResult } from "../topic-files/sync.js";
import { MERGE_SUGGESTIONS_CURSOR } from "./suggestions.js";
import type { TwinClaim } from "./normalize.js";
import type { CodingRuleProposal } from "./coding-proposals.js";
import type { TwinEvalReport } from "./eval-report.js";
import { portraitEvalStep, portraitMonthlyStep, portraitRuleCheckStep, portraitStep } from "./portrait.js";
import { sameText } from "./text.js";
import { todoExpiryStep } from "./todo-expiry.js";
import { todoReviewStep } from "./todo-review.js";
import type { TwinLayer } from "./twin.js";

export { portraitEvalStep, portraitMonthlyStep, portraitRuleCheckStep, portraitStep, todoExpiryStep, todoReviewStep };

/** One event to emit, typed so `data` matches `type`. */
export type ConsolidationEventInput = { [T in EventType]: { type: T; data: EventOf<T>["data"] } }[EventType];

const TOPIC_CONCURRENCY = 2;

export interface TwinFileRef {
  text: string;
  etag: string;
  fileId: string;
}

export interface StoredTwinClaim extends TwinClaim {
  day: string;
}

export interface TwinProbe {
  id: string;
  layer: "persona" | "coding";
  situation: string;
  expect: string;
  /** Day the probe was written from that week's sessions. Probes without it are only scored in-sample. */
  day?: string;
  /** Day of the latest eval where the twin and both baselines all got it right, or all got it wrong. */
  flat?: string;
}

/** One dated snapshot of the full layer, parsed from the snapshot file name. */
export interface TwinSnapshotRef {
  /** Bare file name inside the snapshot directory, no separators. */
  file: string;
  version: string;
  day: string;
}

export interface ConsolidationPortrait {
  /** Current files of the three layers. A missing file is null. */
  read(): Promise<Record<TwinLayer, TwinFileRef | null>>;
  /** The user's own turns, in order, for sessions updated on or after `day`. */
  sessions(
    day: string,
    options?: { budgetUnits?: number; until?: string },
  ): Promise<Array<{ sessionKey: string; title: string; turns: string[]; contexts?: string[]; repo?: string }>>;
  /** Pending corrections for any layer, oldest first. */
  corrections(): Array<{ correctionId: string; variant: string; section: string; text: string }>;
  /** Low-confidence claims kept from earlier days. */
  pendingClaims(): Promise<StoredTwinClaim[]>;
  /** Write `claims/<name>.jsonl`; a non-null `pending` replaces `claims/pending.jsonl`. */
  saveClaims(input: {
    name: string;
    claims: readonly StoredTwinClaim[];
    pending: readonly StoredTwinClaim[] | null;
  }): Promise<void>;
  /** Claims saved for these days. Missing days are skipped. */
  claimsOf(days: readonly string[]): Promise<StoredTwinClaim[]>;
  /**
   * Back up each previous file, update it with ifMatch (or create it), write the full
   * snapshot when full changed, prepend the changelog entry, then refresh the local cache.
   */
  save(input: {
    day: string;
    version: string;
    files: Array<{ layer: TwinLayer; text: string; previous: TwinFileRef | null }>;
    changelog: string;
  }): Promise<{ snapshot: string | null; links: Partial<Record<TwinLayer, string>> }>;
  probes(): Promise<TwinProbe[]>;
  saveProbes(probes: readonly TwinProbe[]): Promise<void>;
  /** Probes written from recent sessions that the user has not reviewed yet. They are never scored. */
  pendingProbes(): Promise<TwinProbe[]>;
  savePendingProbes(probes: readonly TwinProbe[]): Promise<void>;
  /** Probes the user discarded in review, oldest first. The probe writer sees them as what not to write. */
  droppedProbes?(): Promise<TwinProbe[]>;
  saveDroppedProbes?(probes: readonly TwinProbe[]): Promise<void>;
  /** The latest eval run in detail: each probe's results, the twin's wrong answers and fix suggestions. */
  evalReport?(): Promise<TwinEvalReport | null>;
  saveEvalReport?(report: TwinEvalReport): Promise<void>;
  /**
   * full and coding as they stood right before the run of `day`. Null when a layer is missing.
   * Absent where history is unavailable; held-out scoring is then skipped.
   */
  twinBefore?(day: string): Promise<{ full: string; coding: string } | null>;
  /** Prepend an entry to the changelog. */
  appendChangelog(entry: string): Promise<void>;
  /** full snapshots written on change, oldest first. Absent where listing is unavailable. */
  snapshots?(): Promise<TwinSnapshotRef[]>;
  /** Read one snapshot by its bare file name. */
  readSnapshot?(file: string): Promise<string | null>;
  /** Pending coding-rule proposals awaiting user approval. */
  codingProposals?(): Promise<CodingRuleProposal[]>;
  /** Replace the pending coding-rule proposals list. */
  saveCodingProposals?(proposals: readonly CodingRuleProposal[]): Promise<void>;
}

export interface ConsolidationContext {
  day: string;
  timeZone: string;
  now: () => Date;
  load: () => {
    book: TopicBook;
    sessionUpdatedAt: Readonly<Record<string, string>>;
  };
  zone: { activeLimit: number; historyDays: number };
  llm: LlmBackend;
  warnings: string[];
  emit: <T extends EventType>(type: T, data: EventOf<T>["data"]) => Promise<void>;
  /** Many events as one write. Absent where only `emit` is wired; steps then emit one by one. */
  emitMany?: (items: readonly ConsolidationEventInput[]) => Promise<void>;
  cursors: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  /** Absent when Drive or the portrait service is not open. The step then succeeds. */
  portrait?: ConsolidationPortrait;
  /**
   * Absent when this device should not publish topic files.
   * The step then succeeds without writing.
   */
  topicFiles?: () => Promise<TopicFilesResult>;
  /**
   * Full user + assistant transcript text for sessions of a topic updated on `day`.
   * Absent where Drive transcripts are not wired; `todo_review` then succeeds without changes.
   */
  topicTranscripts?: (input: { day: string; sessionKeys: readonly string[] }) => Promise<string>;
  /** Cancellation signal for the current step (combines daemon/job abort and step budget). */
  signal?: AbortSignal;
}

export interface ConsolidationStep {
  id: string;
  /** Skipped when any listed step failed. */
  dependsOn?: readonly string[];
  /** Whole-state idempotent step; during multi-day catch-up it only runs on the final day. */
  finalDayOnly?: boolean;
  /** Failure is recorded in step results and warnings but does not fail the run or block the lease. */
  advisory?: boolean;
  run(ctx: ConsolidationContext): Promise<void>;
}

/** Steps registered by tests. Built-in steps stay in {@link consolidationSteps}. */
const registeredSteps: ConsolidationStep[] = [];

export function registerConsolidationStep(step: ConsolidationStep): void {
  if (registeredSteps.some((item) => item.id === step.id)) return;
  registeredSteps.push(step);
}

export function resetConsolidationSteps(): void {
  registeredSteps.length = 0;
}

export function consolidationSteps(): ConsolidationStep[] {
  return [
    todoReviewStep,
    todoExpiryStep,
    topicSummariesStep,
    mergeSuggestionsStep,
    portraitStep,
    portraitEvalStep,
    portraitMonthlyStep,
    portraitRuleCheckStep,
    topicFilesStep,
    ...registeredSteps,
  ];
}

export const topicSummariesStep: ConsolidationStep = {
  id: "topic_summaries",
  async run(ctx) {
    const day = finishedDayOf(ctx.day);
    const loaded = ctx.load();
    const changed = selectChangedTopics({
      book: loaded.book,
      sessionUpdatedAt: loaded.sessionUpdatedAt,
      day,
      timeZone: ctx.timeZone,
      now: ctx.now().toISOString(),
      activeLimit: ctx.zone.activeLimit,
      historyDays: ctx.zone.historyDays,
    });
    // Write each topic as soon as it returns, one emit at a time: when the step budget or
    // a daemon restart cuts the batch short, finished topics stay written and the retry
    // only redoes the rest (selectChangedTopics skips topics rewritten after their last change).
    let writes = Promise.resolve();
    const outcomes = await mapWithLimit(changed, TOPIC_CONCURRENCY, async (item) => {
      const outcome = await rewriteTopic(ctx, day, loaded, item.topic.topicId);
      const rewrite = outcome.rewrite;
      if (rewrite && !ctx.signal?.aborted) {
        writes = writes.then(() =>
          ctx.emit("topic.summary_rewritten", {
            topicId: outcome.topicId,
            summary: rewrite.summary,
            nextStep: rewrite.nextStep,
          }),
        );
        await writes;
      }
      return outcome;
    });
    let failed = 0;
    for (const outcome of outcomes) {
      if (outcome.failed) {
        failed += 1;
        ctx.warnings.push(`话题 ${outcome.topicId} 概要重写失败`);
      }
    }
    if (failed > 0) throw new Error("部分话题概要没有写完");
  },
};

export const topicFilesStep: ConsolidationStep = {
  id: "topic_files",
  dependsOn: ["topic_summaries"],
  finalDayOnly: true,
  advisory: true,
  async run(ctx) {
    const write = ctx.topicFiles;
    if (!write) return;
    const result = await write();
    for (const warning of result.warnings) ctx.warnings.push(warning);
    if (result.failed > 0) {
      const summary = `话题文件有 ${result.failed} 个没有写上`;
      if (!ctx.warnings.includes(summary)) ctx.warnings.push(summary);
      throw new Error("部分话题文件没有写完");
    }
  },
};

export const mergeSuggestionsStep: ConsolidationStep = {
  id: "merge_suggestions",
  finalDayOnly: true,
  async run(ctx) {
    const loaded = ctx.load();
    const zoned = partitionTopics(loaded.book, {
      now: ctx.now().toISOString(),
      activeLimit: ctx.zone.activeLimit,
      historyDays: ctx.zone.historyDays,
      sessionUpdatedAt: loaded.sessionUpdatedAt,
    });
    const candidates = selectMergeCandidates([...zoned.active, ...zoned.history]);
    if (candidates.length < 2) {
      ctx.cursors.set(MERGE_SUGGESTIONS_CURSOR, JSON.stringify({ day: ctx.day, pairs: [] }));
      return;
    }
    const allowed = new Set(candidates.map((topic) => topic.topicId));
    const prompt = buildMergeSuggestionsPrompt({
      day: ctx.day,
      topics: candidates.map((topic) => ({
        topicId: topic.topicId,
        name: topic.name,
        aliases: topic.aliases,
        summary: topic.summary,
        zone: topic.zone,
      })),
    });
    const pairs = await completeJsonWithRetry(
      ctx.llm,
      prompt,
      MERGE_SUGGESTIONS_JSON_SCHEMA,
      (parsed) => normalizeMergePairs(parsed, allowed),
      {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        wrapError: () => new Error("合并建议没有写完"),
      },
    );
    ctx.cursors.set(MERGE_SUGGESTIONS_CURSOR, JSON.stringify({ day: ctx.day, pairs }));
  },
};

interface RewriteOutcome {
  topicId: string;
  rewrite: { summary: string; nextStep: string } | null;
  failed: boolean;
}

async function rewriteTopic(
  ctx: ConsolidationContext,
  day: string,
  loaded: ReturnType<ConsolidationContext["load"]>,
  topicId: string,
): Promise<RewriteOutcome> {
  const topic = loaded.book.topics.find((item) => item.topicId === topicId);
  if (!topic || topic.userLocked || topic.mergedInto !== null) {
    return { topicId, rewrite: null, failed: false };
  }
  const sessions = recentTopicSessions({
    book: loaded.book,
    topicId,
    sessionUpdatedAt: loaded.sessionUpdatedAt,
    day,
    timeZone: ctx.timeZone,
  });
  const sessionIds = new Set(sessions.map((session) => session.sessionKey));
  const conclusionsBySession = new Map<string, string[]>();
  for (const conclusion of loaded.book.conclusions) {
    if (conclusion.topicId !== topicId || !sessionIds.has(conclusion.sessionKey)) continue;
    if (!instantOnLocalDay(conclusion.ts, day, ctx.timeZone)) continue;
    const list = conclusionsBySession.get(conclusion.sessionKey) ?? [];
    list.push(conclusion.text);
    conclusionsBySession.set(conclusion.sessionKey, list);
  }
  const prompt = buildTopicSummaryPrompt({
    day,
    name: topic.name,
    aliases: topic.aliases,
    summary: topic.summary,
    nextStep: topic.nextStep,
    sessions: sessions.map((session) => ({
      title: session.title,
      summary: session.summary,
      conclusions: conclusionsBySession.get(session.sessionKey) ?? [],
    })),
    openTodos: loaded.book.todos
      .filter((todo) => todo.topicId === topicId && todo.status === "open")
      .map((todo) => todo.text),
  });
  try {
    const rewrite = await completeJsonWithRetry(
      ctx.llm,
      prompt,
      TOPIC_SUMMARY_JSON_SCHEMA,
      parseTopicRewrite,
      { ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    if (sameText(rewrite.summary, topic.summary) && sameText(rewrite.nextStep, topic.nextStep)) {
      return { topicId, rewrite: null, failed: false };
    }
    return { topicId, rewrite, failed: false };
  } catch (error) {
    if (isLlmAbortError(error)) throw error;
    return { topicId, rewrite: null, failed: true };
  }
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        const item = items[index];
        if (item === undefined) return;
        results[index] = await run(item);
      }
    }),
  );
  return results;
}
