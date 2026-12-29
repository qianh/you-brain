import { isAutomatedBatchPrompt, isCliControlTurn, isInjectedPrompt } from "../adapters/conversation.js";
import { ConflictError } from "../drive/errors.js";
import { sha256Hex } from "../drive/hash.js";
import type { LlmBackend } from "../llm/types.js";
import { isLlmAbortError } from "../llm/errors.js";
import { completeJsonWithRetry } from "./llm-json.js";
import { EVAL_FIX_REFRESH_DAYS, type TwinEvalFix, type TwinEvalReport, type TwinEvalReportProbe } from "./eval-report.js";
import {
  RULE_BASELINE_ROUNDS,
  baselineIsolated,
  checkRulesAgainstBaseline,
  codingRuleLines,
  type RuleBaselineResult,
} from "./coding-baseline.js";
import {
  nextCodingProposalNumber,
  normalizeCodingRuleLine,
  seedCodingFromMarkdown,
  type CodingRuleProposal,
} from "./coding-proposals.js";
import {
  parseProjectMergePlan,
  parseTwinAnswers,
  extractedClaimKey,
  parseTwinClaims,
  parseTwinCodingProposals,
  parseTwinEdits,
  parseTwinEvalFixes,
  parseTwinJudge,
  parseTwinMonthly,
  parseTwinProbes,
  type ProjectMergePlanItem,
  type TwinClaim,
  type TwinEditsUpdate,
} from "./normalize.js";
import {
  buildProjectMergePlanPrompt,
  buildProjectTidyPrompt,
  buildTwinClaimsPrompt,
  buildTwinCodingProposalsPrompt,
  buildTwinEvalAnswerPrompt,
  buildTwinEvalFixPrompt,
  buildTwinEvalJudgePrompt,
  buildTwinFixPrompt,
  buildTwinMergePrompt,
  buildTwinMonthlyPrompt,
  buildTwinProbesPrompt,
  buildTwinProjectMergePrompt,
  TWIN_EVAL_GENERIC_PERSONA,
  type TwinProjectDirectoryEntry,
  type TwinPromptCorrection,
} from "./prompt.js";
import { localDayKey, shiftDateKey } from "./schedule.js";
import {
  TWIN_CLAIMS_JSON_SCHEMA,
  TWIN_PROJECT_MERGE_PLAN_JSON_SCHEMA,
  TWIN_CODING_PROPOSALS_JSON_SCHEMA,
  TWIN_EDITS_JSON_SCHEMA,
  TWIN_EVAL_ANSWERS_JSON_SCHEMA,
  TWIN_EVAL_FIXES_JSON_SCHEMA,
  TWIN_EVAL_JUDGE_JSON_SCHEMA,
  TWIN_MONTHLY_JSON_SCHEMA,
  TWIN_PROBES_JSON_SCHEMA,
} from "./schema.js";
import type {
  ConsolidationPortrait,
  ConsolidationStep,
  StoredTwinClaim,
  TwinFileRef,
  TwinProbe,
} from "./steps.js";
import { clipUnits, textUnits } from "./text.js";
import {
  CODING_PRINCIPLES_HEADING,
  TWIN_BUDGET,
  TWIN_LAYERS,
  TWIN_SKELETON,
  TWIN_SCAN,
  applyTwinEdits,
  bumpVersion,
  changedLayers,
  checkTwin,
  joinTwin,
  normalizeProjectsTwin,
  parseProjectGroups,
  projectDecisionText,
  projectPrefixOfHeading,
  skeletonTwin,
  splitTwin,
  twinBody,
  twinVersion,
  withHeader,
  withProjectsPointer,
  type TwinCheck,
  type TwinLayer,
  type TwinTexts,
  type VersionBump,
} from "./twin.js";
import { CODING_TOTAL_LIMIT, twinCrossLayerProblems, twinStandardProblems } from "./twin-standard.js";

const EXTRACT_CONCURRENCY = 3;
/** Units of user text per extraction call. */
const CHUNK_UNITS = 10_000;
/** Units of user text one day may send; the rest waits for the next run. */
const DAY_UNITS = 40_000;
const TURN_CLIP = 1_500;
/** Units of claims per rebuild merge. */
const REBUILD_BATCH_UNITS = 11_000;
const REBUILD_FIX_PASSES = 3;
const PENDING_KEEP_DAYS = 60;
const EVAL_INTERVAL_DAYS = 7;
/** New probes one weekly run may add. */
const WEEKLY_PROBES = 8;
/** Rounds of answering and judging per condition; one round flipped two or three of 16 probes. */
const EVAL_ROUNDS = 3;
/** Units of the week's user turns sent to the probe writer, and the most one session may take. */
const PROBE_INPUT_UNITS = 30_000;
const PROBE_SESSION_UNITS = 4_000;
/** Discarded probes remembered as counterexamples for the probe writer. */
export const DROPPED_PROBES_KEPT = 40;
/** Wrong probes one run drafts fixes for. */
const EVAL_FIX_LIMIT = 8;
/**
 * 留出题少于这个数时不据留出组报警：新题入库前已筛成两组对照都答错，出题前的分身也没见过那条偏好，
 * 几道题上三组持平是常态，一两道题的翻转就能改结论。
 */
const HELD_OUT_ALERT_MIN = 6;

export const PORTRAIT_TURNS_CURSOR = "portrait.turns";
export const PORTRAIT_EVAL_CURSOR = "portrait.eval";
export const PORTRAIT_STAGE_CURSOR = "portrait.stages";
/** 保真评测自己的断点缓存。不和 `portrait.stages` 共用：portrait 步骤结束时会清空后者。 */
export const PORTRAIT_EVAL_STAGE_CURSOR = "portrait.eval_stages";
const MAX_STAGE_CACHE_ENTRIES = 64;
/** 一次评测最多二三十次模型调用，缓存要装得下一整轮。 */
const MAX_EVAL_STAGE_CACHE_ENTRIES = 160;

interface PortraitStageCacheState {
  day: string;
  entries: Record<string, unknown>;
}

type StageCompleter = <T>(
  stage: string,
  llm: LlmBackend,
  prompt: { system: string; user: string },
  jsonSchema: Record<string, unknown>,
  parse: (input: unknown) => T,
  signal?: AbortSignal,
  cacheKeyInput?: string,
) => Promise<T>;

/** 没有断点缓存时（命令行单独跑评测）直接问模型。 */
const completeWithoutCache: StageCompleter = (_stage, llm, prompt, jsonSchema, parse, signal) =>
  completeJson(llm, prompt, jsonSchema, parse, signal);

function parseStageCache(raw: string | null, day: string): PortraitStageCacheState {
  if (!raw || raw.trim() === "") return { day, entries: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { day, entries: {} };
    const record = parsed as { day?: unknown; entries?: unknown };
    if (record.day !== day) return { day, entries: {} };
    if (!record.entries || typeof record.entries !== "object" || Array.isArray(record.entries)) {
      return { day, entries: {} };
    }
    return { day, entries: { ...(record.entries as Record<string, unknown>) } };
  } catch {
    return { day, entries: {} };
  }
}

function createStageCompleter(
  cursors: { get(key: string): string | null; set(key: string, value: string): void },
  day: string,
  cursorKey: string = PORTRAIT_STAGE_CURSOR,
  maxEntries: number = MAX_STAGE_CACHE_ENTRIES,
): { complete: StageCompleter; clear: () => void } {
  const state = parseStageCache(cursors.get(cursorKey), day);
  let hasStored = cursors.get(cursorKey) !== null && cursors.get(cursorKey) !== "";

  const complete: StageCompleter = async (
    stage,
    llm,
    prompt,
    jsonSchema,
    parse,
    signal,
    cacheKeyInput,
  ) => {
    const keyPayload =
      cacheKeyInput ??
      `${stage}\n${prompt.system}\n${prompt.user}\n${JSON.stringify(jsonSchema)}`;
    const key = sha256Hex(Buffer.from(keyPayload, "utf8"));
    if (Object.prototype.hasOwnProperty.call(state.entries, key)) {
      return state.entries[key] as ReturnType<typeof parse>;
    }
    const result = await completeJson(llm, prompt, jsonSchema, parse, signal);
    state.entries[key] = result;
    const keys = Object.keys(state.entries);
    while (keys.length > maxEntries) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete state.entries[oldest];
    }
    cursors.set(cursorKey, JSON.stringify(state));
    hasStored = true;
    return result;
  };

  const clear = (): void => {
    if (!hasStored) return;
    hasStored = false;
    state.entries = {};
    cursors.set(cursorKey, "");
  };

  return { complete, clear };
}

export const portraitStep: ConsolidationStep = {
  id: "portrait",
  async run(ctx) {
    const portrait = ctx.portrait;
    if (!portrait) return;
    const stageCache = createStageCompleter(ctx.cursors, ctx.day);
    const files = await portrait.read();
    if (!files.full || !files.coding) {
      ctx.warnings.push("没有现有数字分身，跳过");
      stageCache.clear();
      return;
    }
    const before = textsOf(files);
    const seen = parseTurnCursor(ctx.cursors.get(PORTRAIT_TURNS_CURSOR));
    const input = collectTurns(
      await portrait.sessions(ctx.day, { budgetUnits: DAY_UNITS, until: ctx.day }),
      seen,
    );
    const corrections = portrait.corrections();
    const keepFrom = shiftDateKey(ctx.day, -PENDING_KEEP_DAYS);
    const earlier = (await portrait.pendingClaims()).filter((claim) => claim.day !== ctx.day);
    const earlierHigh = earlier.filter(
      (claim) => claim.confidence === "high" && claim.day >= keepFrom && !hasSensitiveHit(claim.text),
    );
    const earlierLow = earlier.filter(
      (claim) => claim.confidence === "low" && claim.day >= keepFrom && !hasSensitiveHit(claim.text),
    );
    if (input.chunks.length === 0 && corrections.length === 0 && earlierHigh.length === 0) {
      stageCache.clear();
      return;
    }

    const claims =
      input.chunks.length > 0
        ? (
            await extractClaims(
              ctx.llm,
              input.chunks,
              "sessions",
              projectDirectory(before.projects),
              undefined,
              ctx.signal,
              stageCache.complete,
            )
          ).map((claim) => ({
            ...claim,
            day: ctx.day,
          }))
        : [];
    const low = claims.filter((claim) => claim.confidence === "low" && !hasSensitiveHit(claim.text));

    // 1. Session coding claims become reviewable proposals instead of mutating coding.md directly.
    const codingClaims = claims.filter((claim) => claim.layer === "coding");
    const codingEarlier = earlierLow.filter((claim) => claim.layer === "coding");
    const shouldProposeCoding =
      codingClaims.some((claim) => claim.confidence === "high") ||
      (codingClaims.some((claim) => claim.confidence === "low") && codingEarlier.length > 0);
    // Earlier low-confidence claims that were shown to a finished merge or proposal step are
    // retired from pending; otherwise they keep being replayed until they expire.
    const consumedLow = new Set<StoredTwinClaim>();
    if (shouldProposeCoding && portrait.codingProposals && portrait.saveCodingProposals) {
      const addedProposals = await proposeCodingRules(ctx.llm, {
        day: ctx.day,
        coding: before.coding,
        portrait,
        claims: codingClaims,
        pending: codingEarlier,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        complete: stageCache.complete,
        warnings: ctx.warnings,
      });
      for (const claim of codingEarlier) consumedLow.add(claim);
      if (addedProposals > 0) {
        await ctx.emit("reminder.issued", {
          reminderId: `portrait-coding-proposals-${ctx.day}`,
          kind: "portrait_coding_proposal",
          topicId: null,
          text: `编码分身新增 ${addedProposals} 条待确认规则提案，可在数字分身页或运行 you-brain portrait-proposals 审核`,
        });
      }
    }

    // 2. Resident merge: persona claims + explicit full/coding corrections (without sending 60KB projects.md).
    const personaClaims = dedupeStoredClaims([
      ...earlierHigh.filter((claim) => claim.layer === "persona"),
      ...claims.filter((claim) => claim.layer === "persona"),
    ]);
    const personaEarlier = earlierLow.filter((claim) => claim.layer === "persona");
    const residentCorrections = corrections.filter((item) => item.variant !== "projects");
    const codingCorrections = residentCorrections.filter((item) => item.variant === "coding");
    const shouldMergeResident =
      personaClaims.some((claim) => claim.confidence === "high") ||
      (personaClaims.some((claim) => claim.confidence === "low") && personaEarlier.length > 0) ||
      residentCorrections.length > 0;

    // 3. Per-project local merge: only touched project groups are sent and rewritten.
    // 讨论中的取舍、目标和验收条件留在待定记录，重复讨论不代表已拍板。
    const eligible = (claim: StoredTwinClaim) => claim.layer === "project"
      && (claim.confidence === "high" || projectDecisionText(claim.text) === null);
    const projectClaims = dedupeStoredClaims([
      ...earlierHigh.filter(eligible),
      ...claims.filter(eligible),
    ]);
    const projectEarlier = earlierLow.filter(eligible);
    const projectCorrections = corrections.filter((item) => item.variant === "projects");
    const shouldMergeProjects =
      projectClaims.some((claim) => claim.confidence === "high") ||
      (projectClaims.some((claim) => claim.confidence === "low") && projectEarlier.length > 0) ||
      projectCorrections.length > 0;

    if (!shouldMergeResident && !shouldMergeProjects) {
      if (input.chunks.length > 0 || earlierHigh.length > 0) {
        await portrait.saveClaims({
          name: ctx.day,
          claims,
          pending: [...earlierLow.filter((claim) => !consumedLow.has(claim)), ...low],
        });
      }
      ctx.cursors.set(PORTRAIT_TURNS_CURSOR, JSON.stringify(pruneTurnCursor(input.cursor, ctx)));
      stageCache.clear();
      return;
    }

    let workingTexts: TwinTexts = before;
    let combinedBump: VersionBump = "patch";
    const combinedChangelog: string[] = [];
    const includedCorrectionIds: string[] = [];

    if (shouldMergeResident) {
      const residentPrompt = buildTwinMergePrompt({
        day: ctx.day,
        docs: { full: workingTexts.full, coding: workingTexts.coding },
        claims: personaClaims,
        pending: personaEarlier,
        corrections: residentCorrections,
      });
      const residentUpdate = await stageCache.complete(
        "resident_merge",
        ctx.llm,
        residentPrompt,
        TWIN_EDITS_JSON_SCHEMA,
        parseTwinEdits,
        ctx.signal,
      );
      const allowedEdits =
        codingCorrections.length > 0
          ? residentUpdate.edits
          : residentUpdate.edits.filter((edit) => edit.layer !== "coding");
      workingTexts = applyEditsWithIndex(workingTexts, allowedEdits);
      combinedBump = higherBump(combinedBump, residentUpdate.bump);
      combinedChangelog.push(...residentUpdate.changelog);
      includedCorrectionIds.push(...residentPrompt.includedCorrectionIds);
    }

    if (shouldMergeProjects) {
      const targetProjectsText = selectTargetProjectSections(
        workingTexts.projects,
        projectClaims,
        projectCorrections,
      );
      const projectPrompt = buildTwinProjectMergePrompt({
        day: ctx.day,
        targetProjectsText,
        directory: projectDirectory(workingTexts.projects),
        claims: projectClaims,
        pending: projectEarlier,
        corrections: projectCorrections,
      });
      const projectUpdate = await stageCache.complete(
        "project_merge",
        ctx.llm,
        projectPrompt,
        TWIN_EDITS_JSON_SCHEMA,
        parseTwinEdits,
        ctx.signal,
      );
      const projectEdits = projectUpdate.edits.filter((edit) => edit.layer === "projects");
      workingTexts = applyEditsWithIndex(workingTexts, projectEdits);
      combinedBump = higherBump(combinedBump, projectUpdate.bump);
      combinedChangelog.push(...projectUpdate.changelog);
      includedCorrectionIds.push(...projectPrompt.includedCorrectionIds);
    }

    const merged: MergeResult = {
      texts: workingTexts,
      bump: combinedBump,
      changelog: combinedChangelog.slice(0, 8),
      includedCorrectionIds,
    };
    const outcome = await finishTwin(ctx.llm, before, merged.texts, {
      guardShrink: true,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      complete: stageCache.complete,
    });
    if ("skip" in outcome) {
      if (input.chunks.length > 0 || earlierHigh.length > 0) {
        const unmergedHigh = [...personaClaims, ...projectClaims].filter(
          (claim) => claim.confidence === "high" && !hasSensitiveHit(claim.text),
        );
        await portrait.saveClaims({
          name: ctx.day,
          claims,
          pending: dedupeStoredClaims([
            ...earlierLow.filter((claim) => !consumedLow.has(claim)),
            ...low,
            ...unmergedHigh,
          ]),
        });
      }
      ctx.warnings.push(outcome.skip);
      ctx.cursors.set(PORTRAIT_TURNS_CURSOR, JSON.stringify(pruneTurnCursor(input.cursor, ctx)));
      stageCache.clear();
      return;
    }
    let written: WrittenTwin | null = null;
    if (outcome.changed.size > 0) {
      try {
        written = await writeTwin(portrait, {
          day: ctx.day,
          files,
          after: outcome.texts,
          changed: outcome.changed,
          bump: merged.bump,
          changelog: merged.changelog,
          sizes: outcome.sizes,
        });
      } catch (error) {
        if (error instanceof ConflictError) {
          ctx.warnings.push("数字分身在沉淀期间被别处更新，已跳过");
          stageCache.clear();
          return;
        }
        throw error;
      }
      for (const warning of outcome.warnings) ctx.warnings.push(warning);
    }
    if (shouldMergeResident) for (const claim of personaEarlier) consumedLow.add(claim);
    if (shouldMergeProjects) {
      for (const claim of projectEarlier) consumedLow.add(claim);
      // 仅在合并成功后移除同项目、同内容的待定副本，其他项目的同名目标继续保留。
      const confirmed = new Set(projectClaims.filter((claim) => claim.confidence === "high").map(decisionKey));
      for (const claim of [...earlierLow, ...low]) {
        const key = decisionKey(claim);
        if (key !== null && confirmed.has(key)) consumedLow.add(claim);
      }
    }
    if (input.chunks.length > 0 || earlierHigh.length > 0) {
      await portrait.saveClaims({
        name: ctx.day,
        claims,
        pending: [...earlierLow, ...low].filter((claim) => !consumedLow.has(claim)),
      });
    }
    ctx.cursors.set(PORTRAIT_TURNS_CURSOR, JSON.stringify(pruneTurnCursor(input.cursor, ctx)));
    stageCache.clear();
    const applied = new Set(merged.includedCorrectionIds);
    for (const correction of corrections) {
      if (!applied.has(correction.correctionId)) continue;
      await ctx.emit("portrait.correction_applied", {
        correctionId: correction.correctionId,
        snapshot: written?.snapshot ?? `v${twinVersionText(before)}`,
      });
    }
    if (written && written.notify) {
      await ctx.emit("reminder.issued", {
        reminderId: `portrait-v${written.version}`,
        kind: "portrait_updated",
        topicId: null,
        text: written.notice,
      });
    }
  },
};

export const portraitEvalStep: ConsolidationStep = {
  id: "portrait_eval",
  dependsOn: ["portrait"],
  // 评测只是质量指标，不是当天的沉淀产物：超时或失败只记警告，不能让整天算作未沉淀、租约写不上。
  advisory: true,
  async run(ctx) {
    const portrait = ctx.portrait;
    if (!portrait) return;
    const last = parseEvalCursor(ctx.cursors.get(PORTRAIT_EVAL_CURSOR));
    if (last && last.day > shiftDateKey(ctx.day, -EVAL_INTERVAL_DAYS)) return;
    // 评测要串行调二三十次模型，一个步骤的时间预算可能不够；已完成的调用记在断点缓存里，
    // 下次重试接着跑，不从头来。整轮评测做完才清空。
    const stageCache = createStageCompleter(
      ctx.cursors,
      ctx.day,
      PORTRAIT_EVAL_STAGE_CURSOR,
      MAX_EVAL_STAGE_CACHE_ENTRIES,
    );
    const result = await evaluateTwin({
      llm: ctx.llm,
      portrait,
      day: ctx.day,
      newProbes: WEEKLY_PROBES,
      complete: stageCache.complete,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (!result) {
      stageCache.clear();
      return;
    }
    // 明细和修正建议只是帮用户处理答错的题，写不上不影响这次评测本身。
    let record: TwinEvalRecord | null = null;
    try {
      record = await recordTwinEval({
        llm: ctx.llm,
        portrait,
        day: ctx.day,
        result,
        complete: stageCache.complete,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      if (ctx.signal?.aborted || isLlmAbortError(error)) throw error;
      ctx.warnings.push(`保真评测明细没有写上：${error instanceof Error ? error.message : String(error)}`);
    }
    if (record?.error) ctx.warnings.push(`保真评测修正建议没有起草：${record.error}`);
    const { twin } = result.current;
    ctx.cursors.set(
      PORTRAIT_EVAL_CURSOR,
      JSON.stringify({ day: ctx.day, pass: twin.pass, total: twin.total, ...result.sizes }),
    );
    stageCache.clear();
    const notes: string[] = [];
    if (twin.total > 0) {
      await portrait.appendChangelog(twinEvalLog(ctx.day, result));
      if (last && last.total > 0) {
        const before = last.pass / last.total;
        const now = twin.pass / twin.total;
        if (now < before) notes.push(`保真评测得分从 ${last.pass}/${last.total} 降到 ${twin.pass}/${twin.total}`);
        const grew = result.sizes.full + result.sizes.coding > last.full + last.coding;
        if (grew && now <= before) notes.push("常驻层变长了，评测得分没有上升");
      }
      if (lift(result.current) <= 0) notes.push("分身在全部评测题上没有比对照答得更好");
      if (result.heldOut && result.heldOut.twin.total >= HELD_OUT_ALERT_MIN && lift(result.heldOut) < 0) {
        notes.push("留出题上分身比对照答得还差");
      }
    }
    if (record) {
      const { proposals, persona, drop } = record.drafted;
      if (proposals.length > 0) notes.push(`答错的编码题起草了 ${proposals.length} 条编码提案，等你审核`);
      if (persona.length > 0) notes.push(`答错的人格题有 ${persona.length} 条修正建议，可在数字分身页采纳`);
      if (drop.length > 0) notes.push(`${drop.join("、")} 建议丢掉，可在数字分身页处理`);
    }
    if (result.pending > 0) {
      notes.push(`有 ${result.pending} 道新评测题等你过目，可在数字分身页或运行 you-brain portrait-probes 审核`);
    }
    if (notes.length > 0) {
      const failed = twin.total > 0 ? `答错的题：${twin.failed.join("、") || "无"}` : "";
      await ctx.emit("reminder.issued", {
        reminderId: `portrait-eval-${ctx.day}`,
        kind: "portrait_eval",
        topicId: null,
        text: `${notes.join("；")}。${failed}`,
      });
    }
  },
};

export interface TwinEvalScore {
  pass: number;
  total: number;
  failed: string[];
}

/** The same probes answered with a twin, with no profile at all, and with a generic engineer profile. */
export interface TwinEvalScores {
  twin: TwinEvalScore;
  blank: TwinEvalScore;
  generic: TwinEvalScore;
}

export interface TwinEvalResult {
  added: number;
  /** New probes the writer drafted that both baselines already answered right, so they never reached review. */
  screened: number;
  /** Probes waiting for the user's review after this run, new ones included. */
  pending: number;
  /** Every probe, answered with the current twin. */
  current: TwinEvalScores;
  /** Dated probes, each answered with the twin from before the sessions it was written from. */
  heldOut: TwinEvalScores | null;
  /** Probes that cannot tell the twin from the baselines this run: all three right, or all three wrong. */
  flat: { right: string[]; wrong: string[] };
  sizes: { full: number; coding: number };
  /** The scored probes of this run. */
  probes: TwinProbe[];
  /** The current twin's answer to each scored probe, the one that matches its verdict. */
  answers: Record<string, string>;
  /** Probes answered by the twin from before their week; their held-out failures are in `heldOut.twin.failed`. */
  heldOutIds: string[];
}

/**
 * Write up to `newProbes` probes from the past week's sessions for the user to review, then
 * score every reviewed probe against the current twin, the twin from before each probe's week,
 * and the two baselines (spec §7).
 */
export async function evaluateTwin(input: {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  newProbes: number;
  signal?: AbortSignal;
  /** 带断点缓存的调用；不传就每次都直接问模型。 */
  complete?: StageCompleter;
}): Promise<TwinEvalResult | null> {
  const { llm, portrait, day, signal } = input;
  const complete = input.complete ?? completeWithoutCache;
  const files = await portrait.read();
  if (!files.full || !files.coding) return null;
  const sizes = { full: byteSize(files.full.text), coding: byteSize(files.coding.text) };

  const probes = await portrait.probes();
  let pending = await portrait.pendingProbes();
  let added = 0;
  let screened = 0;
  if (input.newProbes > 0) {
    const turns = probeTurns(await portrait.sessions(shiftDateKey(day, 1 - EVAL_INTERVAL_DAYS)));
    if (turns !== "") {
      const existing = [...probes, ...pending];
      const dropped = portrait.droppedProbes ? await portrait.droppedProbes() : [];
      const prompt = buildTwinProbesPrompt({ turns, existing, dropped, limit: input.newProbes });
      // 缓存键只取当天：出题后 pending 会变，提示词里的“已有题”跟着变，按内容做键重试时会再出一批题。
      const drafts = (
        await complete("probes", llm, prompt, TWIN_PROBES_JSON_SCHEMA, parseTwinProbes, signal, `probes\n${day}`)
      ).slice(0, input.newProbes);
      // 上一次尝试已经存下的题（同一天、同一情境）不再重复存，也照样算这次新出的。
      const saved = (draft: { situation: string }) => existing.some((item) => item.situation === draft.situation);
      const unsaved = drafts.filter((draft) => !saved(draft));
      const resumed = drafts.filter((draft) =>
        existing.some((item) => item.situation === draft.situation && item.day === day),
      ).length;
      const fresh = await screenDrafts(llm, unsaved, signal, complete);
      screened = unsaved.length - fresh.length;
      if (fresh.length > 0) {
        // 丢掉的题号也不再用：评测明细按题号接续修正建议，复用题号会让新题接上旧题的建议。
        let next = nextProbeNumber([...existing, ...dropped]);
        pending = [...pending, ...fresh.map((draft) => ({ id: `p${String(next++).padStart(2, "0")}`, ...draft, day }))];
        await portrait.savePendingProbes(pending);
      }
      added = fresh.length + resumed;
    }
  }
  if (probes.length === 0) {
    const none = { pass: 0, total: 0, failed: [] };
    return {
      added,
      screened,
      pending: pending.length,
      current: { twin: none, blank: none, generic: none },
      heldOut: null,
      flat: { right: [], wrong: [] },
      sizes,
      probes: [],
      answers: {},
      heldOutIds: [],
    };
  }

  const { answers, ...twin } = await scoreProbes(
    llm,
    twinProfile(files.full.text, files.coding.text),
    probes,
    signal,
    complete,
  );
  const current: TwinEvalScores = {
    twin,
    blank: withoutAnswers(await scoreProbes(llm, [], probes, signal, complete)),
    generic: withoutAnswers(
      await scoreProbes(llm, [{ title: "人设", text: TWIN_EVAL_GENERIC_PERSONA }], probes, signal, complete),
    ),
  };
  const flat = flatProbes(probes, current);
  const marked = probes.map(({ flat: _, ...probe }): TwinProbe =>
    flat.right.includes(probe.id) || flat.wrong.includes(probe.id) ? { ...probe, flat: day } : probe,
  );
  if (marked.some((probe, index) => probe.flat !== probes[index]?.flat)) {
    await portrait.saveProbes(marked);
  }

  // The daemon reads sessions from one day before the window, so the held-out twin predates that day too.
  const groups = new Map<string, TwinProbe[]>();
  for (const probe of probes) {
    if (probe.day === undefined) continue;
    const before = shiftDateKey(probe.day, -EVAL_INTERVAL_DAYS);
    groups.set(before, [...(groups.get(before) ?? []), probe]);
  }
  let heldOut: TwinEvalScores | null = null;
  const scored = new Set<string>();
  if (groups.size > 0 && portrait.twinBefore) {
    const scores: TwinEvalScore[] = [];
    for (const [before, group] of groups) {
      const old = await portrait.twinBefore(before);
      if (!old) continue;
      scores.push(withoutAnswers(await scoreProbes(llm, twinProfile(old.full, old.coding), group, signal, complete)));
      for (const probe of group) scored.add(probe.id);
    }
    if (scored.size > 0) {
      heldOut = {
        twin: {
          pass: scores.reduce((sum, score) => sum + score.pass, 0),
          total: scored.size,
          failed: scores.flatMap((score) => score.failed),
        },
        blank: scoreSubset(current.blank, scored),
        generic: scoreSubset(current.generic, scored),
      };
    }
  }
  return {
    added,
    screened,
    pending: pending.length,
    current,
    heldOut,
    flat,
    sizes,
    probes,
    answers,
    heldOutIds: [...scored],
  };
}

export interface TwinEvalRecord {
  report: TwinEvalReport;
  /** Fixes drafted this run: coding proposals added, persona fixes to adopt, probes suggested for dropping. */
  drafted: { proposals: string[]; persona: string[]; drop: string[] };
  /** Why drafting failed; the report is saved without new fixes. */
  error?: string;
}

/**
 * Save the run in detail to `eval/last-run.json`, and draft a fix for each probe the current twin got
 * wrong (spec §7): a coding rule goes to the pending coding proposals, a persona rule waits in the
 * report for the user to adopt, and a probe that cannot teach the twin anything is marked for dropping.
 * A probe that keeps failing keeps its fix until {@link EVAL_FIX_REFRESH_DAYS} pass.
 */
export async function recordTwinEval(input: {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  result: TwinEvalResult;
  signal?: AbortSignal;
  complete?: StageCompleter;
}): Promise<TwinEvalRecord | null> {
  const { llm, portrait, day, result, signal } = input;
  const complete = input.complete ?? completeWithoutCache;
  if (!portrait.saveEvalReport || result.probes.length === 0) return null;
  const previous = portrait.evalReport ? await portrait.evalReport() : null;
  const earlier = new Map((previous?.probes ?? []).map((probe) => [probe.id, probe]));
  const failed = (score: TwinEvalScore) => new Set(score.failed);
  const twinFailed = failed(result.current.twin);
  const blankFailed = failed(result.current.blank);
  const genericFailed = failed(result.current.generic);
  const heldOutIds = new Set(result.heldOutIds);
  const heldOutFailed = new Set(result.heldOut?.twin.failed ?? []);
  const refreshAfter = shiftDateKey(day, -EVAL_FIX_REFRESH_DAYS);

  const rows: TwinEvalReportProbe[] = result.probes.map((probe) => {
    const wrong = twinFailed.has(probe.id);
    // 题号对得上、题目也没换、上次没被丢掉，才算同一道题，接着用上次的修正。
    const before = earlier.get(probe.id);
    const same = before && before.dropped === undefined && before.situation === probe.situation;
    const kept = same ? before.fix : undefined;
    return {
      id: probe.id,
      layer: probe.layer,
      situation: probe.situation,
      expect: probe.expect,
      ...(probe.day === undefined ? {} : { day: probe.day }),
      twin: !wrong,
      blank: !blankFailed.has(probe.id),
      generic: !genericFailed.has(probe.id),
      ...(heldOutIds.has(probe.id) ? { heldOut: !heldOutFailed.has(probe.id) } : {}),
      ...(wrong ? { answer: result.answers[probe.id] ?? "" } : {}),
      ...(wrong && kept && kept.day > refreshAfter ? { fix: kept } : {}),
    };
  });

  const drafted: TwinEvalRecord["drafted"] = { proposals: [], persona: [], drop: [] };
  const need = rows.filter((row) => !row.twin && row.fix === undefined).slice(0, EVAL_FIX_LIMIT);
  let error: string | undefined;
  try {
    await draftEvalFixes({ llm, portrait, day, need, drafted, complete, ...(signal ? { signal } : {}) });
  } catch (caught) {
    // 起草失败也要把这次的得分和答错原话写下来，提醒的「查看详情」才有内容。
    if (signal?.aborted || isLlmAbortError(caught)) throw caught;
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const report: TwinEvalReport = {
    day,
    current: reportScores(result.current),
    heldOut: result.heldOut ? reportScores(result.heldOut) : null,
    probes: rows,
  };
  await portrait.saveEvalReport(report);
  return { report, drafted, ...(error === undefined ? {} : { error }) };
}

/** Draft fixes for `need` in place: each row gets its fix, and coding rules are added to the proposals. */
async function draftEvalFixes(input: {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  need: TwinEvalReportProbe[];
  drafted: TwinEvalRecord["drafted"];
  complete: StageCompleter;
  signal?: AbortSignal;
}): Promise<void> {
  const { llm, portrait, day, need, drafted, complete, signal } = input;
  const files = need.length > 0 ? await portrait.read() : null;
  if (files?.full && files.coding) {
    const prompt = buildTwinEvalFixPrompt({
      full: files.full.text,
      coding: files.coding.text,
      personaSections: TWIN_SKELETON.full,
      probes: need.map((row) => ({
        id: row.id,
        layer: row.layer,
        situation: row.situation,
        expect: row.expect,
        answer: row.answer ?? "",
      })),
    });
    const drafts = await complete(
      "eval_fixes",
      llm,
      prompt,
      TWIN_EVAL_FIXES_JSON_SCHEMA,
      parseTwinEvalFixes,
      signal,
      // 键里带上整份提示词：分身或回答变了就重新起草，不拿旧草稿。
      `eval_fixes\n${day}\n${prompt.user}`,
    );
    const fixes = new Map<string, TwinEvalFix>();
    for (const draft of drafts) {
      const row = need.find((item) => item.id === draft.id);
      if (!row) continue;
      const fix: TwinEvalFix = {
        day,
        verdict: draft.verdict,
        reason: draft.reason,
        ...(draft.section === undefined ? {} : { section: draft.section }),
        ...(draft.action === undefined ? {} : { action: draft.action }),
        ...(draft.targetLine === undefined ? {} : { targetLine: draft.targetLine }),
        ...(draft.text === undefined ? {} : { text: draft.text }),
      };
      fixes.set(row.id, fix);
    }
    const codingRules = need.filter((row) => row.layer === "coding" && fixes.get(row.id)?.verdict === "rule");
    if (codingRules.length > 0 && portrait.codingProposals && portrait.saveCodingProposals) {
      const existing = await portrait.codingProposals();
      // 同一条规则已经在待审里（上次尝试写进去了，或者别处提过）就指向那条，不再加一条。
      const byLine = new Map(existing.map((item) => [normalizeCodingRuleLine(item.proposedLine), item.id]));
      let next = nextCodingProposalNumber(existing);
      const added: CodingRuleProposal[] = [];
      for (const row of codingRules) {
        const fix = fixes.get(row.id)!;
        const line = normalizeCodingRuleLine(fix.text ?? "");
        const section = TWIN_SKELETON.coding.includes(fix.section ?? "") ? fix.section! : CODING_PRINCIPLES_HEADING;
        const known = byLine.get(line);
        if (known !== undefined) {
          fixes.set(row.id, { ...fix, section, text: line, proposalId: known });
          continue;
        }
        const proposal: CodingRuleProposal = {
          id: `cp${String(next++).padStart(2, "0")}`,
          day,
          section,
          action: fix.action === "replace" && fix.targetLine ? "replace" : "add",
          ...(fix.action === "replace" && fix.targetLine ? { targetLine: fix.targetLine } : {}),
          proposedLine: line,
          reason: `评测题 ${row.id} 答错：${fix.reason}`,
        };
        added.push(proposal);
        byLine.set(line, proposal.id);
        fixes.set(row.id, { ...fix, section, text: line, proposalId: proposal.id });
      }
      if (added.length > 0) await portrait.saveCodingProposals([...existing, ...added]);
    }
    for (const row of need) {
      const fix = fixes.get(row.id);
      if (!fix) continue;
      row.fix = fix;
      if (fix.verdict === "drop") drafted.drop.push(row.id);
      else if (fix.proposalId) drafted.proposals.push(fix.proposalId);
      else if (row.layer === "persona") drafted.persona.push(row.id);
    }
  }
}

function reportScores(scores: TwinEvalScores): TwinEvalReport["current"] {
  return {
    total: scores.twin.total,
    twin: scores.twin.pass,
    blank: scores.blank.pass,
    generic: scores.generic.pass,
  };
}

function withoutAnswers(score: TwinEvalScore & { answers: Record<string, string> }): TwinEvalScore {
  const { answers: _, ...rest } = score;
  return rest;
}

/**
 * Walk the probes waiting for review. Kept probes join the scored set, dropped ones are gone,
 * and a probe the user skips stays pending.
 */
export async function reviewProbes(input: {
  portrait: ConsolidationPortrait;
  decide: (probe: TwinProbe) => Promise<boolean | null>;
}): Promise<{ kept: number; dropped: number; left: number }> {
  const kept: TwinProbe[] = [];
  const left: TwinProbe[] = [];
  const dropped: TwinProbe[] = [];
  for (const probe of await input.portrait.pendingProbes()) {
    const verdict = await input.decide(probe);
    if (verdict === true) kept.push(probe);
    else if (verdict === false) dropped.push(probe);
    else left.push(probe);
  }
  // Kept probes are saved first, so a failure in between leaves them pending rather than lost.
  if (kept.length > 0) {
    const ids = new Set(kept.map((probe) => probe.id));
    const scored = (await input.portrait.probes()).filter((probe) => !ids.has(probe.id));
    await input.portrait.saveProbes([...scored, ...kept]);
  }
  // 丢弃的题记下来给出题人当反例；只留最近一批，免得提示词越来越长。
  if (dropped.length > 0 && input.portrait.droppedProbes && input.portrait.saveDroppedProbes) {
    const ids = new Set(dropped.map((probe) => probe.id));
    const earlier = (await input.portrait.droppedProbes()).filter((probe) => !ids.has(probe.id));
    await input.portrait.saveDroppedProbes([...earlier, ...dropped].slice(-DROPPED_PROBES_KEPT));
  }
  if (kept.length + dropped.length > 0) await input.portrait.savePendingProbes(left);
  return { kept: kept.length, dropped: dropped.length, left: left.length };
}

function flatProbes(probes: readonly TwinProbe[], scores: TwinEvalScores): TwinEvalResult["flat"] {
  const failed = [scores.twin.failed, scores.blank.failed, scores.generic.failed].map((ids) => new Set(ids));
  const ids = probes.map((probe) => probe.id);
  return {
    right: ids.filter((id) => failed.every((set) => !set.has(id))),
    wrong: ids.filter((id) => failed.every((set) => set.has(id))),
  };
}

export function twinEvalLog(day: string, result: TwinEvalResult): string {
  const lines = [
    `## 评测 · ${day}`,
    scoreLine(`全部 ${result.current.twin.total} 道，当前分身作答`, result.current),
  ];
  if (result.heldOut) {
    lines.push(scoreLine(`留出 ${result.heldOut.twin.total} 道，出题前一周的分身作答`, result.heldOut));
  }
  if (result.added > 0 || result.pending > 0) {
    lines.push(`- 新出 ${result.added} 道题，${result.pending} 道等你过目后才计分`);
  }
  if (result.screened > 0) {
    lines.push(`- 另有 ${result.screened} 道新题不读分身也能答对，没有区分度，已直接滤掉`);
  }
  const { right, wrong } = result.flat;
  if (right.length + wrong.length > 0) {
    const parts = [
      ...(right.length > 0 ? [`三组都答对 ${right.join("、")}`] : []),
      ...(wrong.length > 0 ? [`三组都答错 ${wrong.join("、")}`] : []),
    ];
    lines.push(`- 没有区分度 ${right.length + wrong.length} 道：${parts.join("；")}`);
  }
  lines.push(`- 常驻层 full ${result.sizes.full} 字节，coding ${result.sizes.coding} 字节`);
  if (result.current.twin.failed.length > 0) {
    lines.push(`- 当前分身答错：${result.current.twin.failed.join("、")}`);
  }
  return lines.join("\n");
}

/** How many more probes the twin got right than the better of the two baselines. */
function lift(scores: TwinEvalScores): number {
  return scores.twin.pass - Math.max(scores.blank.pass, scores.generic.pass);
}

function scoreLine(label: string, scores: TwinEvalScores): string {
  const gap = lift(scores);
  const verdict =
    gap > 0
      ? `比两组对照里较好的多答对 ${gap} 道`
      : gap < 0
        ? `比两组对照里较好的少答对 ${-gap} 道`
        : "和两组对照里较好的持平";
  return `- ${label}：分身 ${scores.twin.pass}，不读分身 ${scores.blank.pass}，通用人设 ${scores.generic.pass}；${verdict}`;
}

/**
 * 新题先让两组对照（不读分身、通用人设）各答一轮：任一组答对，说明不了解他也能猜中，
 * 这种题区分不出分身，直接滤掉，不拿去占用户的审核时间。
 */
async function screenDrafts<T extends { layer: TwinProbe["layer"]; situation: string; expect: string }>(
  llm: LlmBackend,
  drafts: readonly T[],
  signal?: AbortSignal,
  complete: StageCompleter = completeWithoutCache,
): Promise<T[]> {
  if (drafts.length === 0) return [];
  // 临时编号不用 p 前缀，避免和正式题号混在一起。
  const probes = drafts.map((draft, index): TwinProbe => ({ ...draft, id: `d${index + 1}` }));
  const blank = (await scoreRound(llm, [], probes, 0, signal, complete)).passed;
  const rest = probes.filter((probe) => !blank.has(probe.id));
  if (rest.length === 0) return [];
  const generic = (
    await scoreRound(llm, [{ title: "人设", text: TWIN_EVAL_GENERIC_PERSONA }], rest, 0, signal, complete)
  ).passed;
  return drafts.filter((_, index) => {
    const id = `d${index + 1}`;
    return !blank.has(id) && !generic.has(id);
  });
}

function twinProfile(full: string, coding: string): Array<{ title: string; text: string }> {
  return [
    { title: "人格分身", text: full },
    { title: "编码分身", text: coding },
  ];
}

/**
 * A probe passes when most of `EVAL_ROUNDS` rounds of answering and judging pass it. A probe
 * leaves the loop once one side has a majority, so the last round only covers split probes.
 */
async function scoreProbes(
  llm: LlmBackend,
  profile: readonly { title: string; text: string }[],
  probes: readonly TwinProbe[],
  signal?: AbortSignal,
  complete: StageCompleter = completeWithoutCache,
): Promise<TwinEvalScore & { answers: Record<string, string> }> {
  const majority = Math.floor(EVAL_ROUNDS / 2) + 1;
  const passes = new Map<string, number>();
  const fails = new Map<string, number>();
  // 每道题按通过与否各留最近一次回答，最后取和多数结果一致的那条，答错的题就能看到分身是怎么答错的。
  const passAnswers = new Map<string, string>();
  const failAnswers = new Map<string, string>();
  let open = [...probes];
  for (let round = 0; round < EVAL_ROUNDS && open.length > 0; round += 1) {
    signal?.throwIfAborted();
    const { passed, answers } = await scoreRound(llm, profile, open, round, signal, complete);
    for (const probe of open) {
      const pass = passed.has(probe.id);
      const tally = pass ? passes : fails;
      tally.set(probe.id, (tally.get(probe.id) ?? 0) + 1);
      (pass ? passAnswers : failAnswers).set(probe.id, answers[probe.id] ?? "");
    }
    open = open.filter(
      (probe) => (passes.get(probe.id) ?? 0) < majority && (fails.get(probe.id) ?? 0) < majority,
    );
  }
  const failed = probes.filter((probe) => (passes.get(probe.id) ?? 0) < majority).map((probe) => probe.id);
  const failedSet = new Set(failed);
  const answers = Object.fromEntries(
    probes.map((probe) => [
      probe.id,
      (failedSet.has(probe.id) ? failAnswers : passAnswers).get(probe.id) ?? "",
    ]),
  );
  return { pass: probes.length - failed.length, total: probes.length, failed, answers };
}

/** One answer call and one blind judge call; returns the ids that passed and each answer. */
async function scoreRound(
  llm: LlmBackend,
  profile: readonly { title: string; text: string }[],
  probes: readonly TwinProbe[],
  round: number,
  signal?: AbortSignal,
  complete: StageCompleter = completeWithoutCache,
): Promise<{ passed: Set<string>; answers: Record<string, string> }> {
  // 每种身份要重复采样几轮取多数，相同提示词的几轮不能被缓存并成一次，所以键里带上轮次。
  const keyed = (stage: string, prompt: { system: string; user: string }) =>
    `${stage}\nround:${round}\n${prompt.system}\n${prompt.user}`;
  const answerPrompt = buildTwinEvalAnswerPrompt({ profile, probes });
  const answers = await complete(
    "eval_answer",
    llm,
    answerPrompt,
    TWIN_EVAL_ANSWERS_JSON_SCHEMA,
    parseAnswerRecord,
    signal,
    keyed("eval_answer", answerPrompt),
  );
  const judgePrompt = buildTwinEvalJudgePrompt({
    items: probes.map((probe) => ({
      id: probe.id,
      situation: probe.situation,
      expect: probe.expect,
      answer: answers[probe.id] ?? "",
    })),
  });
  const verdicts = await complete(
    "eval_judge",
    llm,
    judgePrompt,
    TWIN_EVAL_JUDGE_JSON_SCHEMA,
    parseJudgeRecord,
    signal,
    keyed("eval_judge", judgePrompt),
  );
  return {
    passed: new Set(probes.filter((probe) => verdicts[probe.id] === true).map((probe) => probe.id)),
    answers,
  };
}

/** 断点缓存存成 JSON，Map 会丢内容，所以评测的作答和评判结果用普通对象。 */
function parseAnswerRecord(input: unknown): Record<string, string> {
  return Object.fromEntries(parseTwinAnswers(input));
}

function parseJudgeRecord(input: unknown): Record<string, boolean> {
  return Object.fromEntries(parseTwinJudge(input));
}

function scoreSubset(score: TwinEvalScore, ids: ReadonlySet<string>): TwinEvalScore {
  const failed = score.failed.filter((id) => ids.has(id));
  return { pass: ids.size - failed.length, total: ids.size, failed };
}

/**
 * The week's user turns for the probe writer, rendered oldest first. Newest sessions and each
 * session's latest turns go in first, so one long session cannot fill the budget.
 */
function probeTurns(sessions: ReadonlyArray<{ title: string; turns: readonly string[] }>): string {
  const pieces: string[] = [];
  let used = 0;
  for (const session of [...sessions].reverse()) {
    const lines: string[] = [];
    let share = 0;
    for (let index = session.turns.length - 1; index >= 0; index -= 1) {
      const text = cleanUserTurn(session.turns[index] ?? "");
      if (text === "") continue;
      const size = textUnits(text) + 2;
      if (share + size > PROBE_SESSION_UNITS || used + size > PROBE_INPUT_UNITS) break;
      lines.unshift(`- ${text}`);
      share += size;
      used += size;
    }
    if (lines.length > 0) pieces.unshift([`### ${session.title.trim() || "（无标题）"}`, ...lines].join("\n"));
  }
  return pieces.join("\n\n");
}

export const PORTRAIT_MONTHLY_CURSOR = "portrait.monthly";
/** How far apart monthly comparisons sit, in days (spec §9). */
const MONTHLY_INTERVAL_DAYS = 30;

function parseMonthlyCursor(raw: string | null): { day: string; pass: number; total: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.day !== "string") return null;
    const number = (value: unknown) => (typeof value === "number" ? value : 0);
    return { day: parsed.day, pass: number(parsed.pass), total: number(parsed.total) };
  } catch {
    return null;
  }
}

/**
 * Compare the full layer against the snapshot closest to a month back and note which
 * values and rules moved, plus how the eval score changed (spec §9). The summary goes
 * into the changelog and out through the portrait reminder channel.
 */
export const portraitMonthlyStep: ConsolidationStep = {
  id: "portrait_monthly",
  dependsOn: ["portrait_eval"],
  async run(ctx) {
    const portrait = ctx.portrait;
    if (!portrait?.snapshots || !portrait.readSnapshot) return;
    const last = parseMonthlyCursor(ctx.cursors.get(PORTRAIT_MONTHLY_CURSOR));
    if (last && last.day > shiftDateKey(ctx.day, -MONTHLY_INTERVAL_DAYS)) return;
    const files = await portrait.read();
    if (!files.full) return;
    const evalNow = parseEvalCursor(ctx.cursors.get(PORTRAIT_EVAL_CURSOR));
    const target = shiftDateKey(ctx.day, -MONTHLY_INTERVAL_DAYS);
    const snapshots = await portrait.snapshots();
    const base = snapshots
      .filter((snapshot) => snapshot.day !== "" && snapshot.day <= target)
      .sort((left, right) => right.day.localeCompare(left.day))[0];
    if (base === undefined) {
      // Nothing a month old yet: start the window now so the next run has a baseline.
      ctx.cursors.set(
        PORTRAIT_MONTHLY_CURSOR,
        JSON.stringify({ day: ctx.day, pass: evalNow?.pass ?? 0, total: evalNow?.total ?? 0 }),
      );
      return;
    }
    const before = await portrait.readSnapshot(base.file);
    if (before === null) return;
    const prompt = buildTwinMonthlyPrompt({ before, after: files.full.text });
    const notes = await completeJson(ctx.llm, prompt, TWIN_MONTHLY_JSON_SCHEMA, parseTwinMonthly, ctx.signal);
    const lines = [`## 月度对比 · ${ctx.day}`, `- 对比基准 ${base.day}（v${base.version}）`];
    if (notes.length === 0) lines.push("- 没有实质变化");
    lines.push(...notes.map((note) => `- ${note}`));
    if (last && last.total > 0 && evalNow !== null && evalNow.total > 0) {
      lines.push(`- 评测得分 ${last.pass}/${last.total} → ${evalNow.pass}/${evalNow.total}`);
    }
    await portrait.appendChangelog(lines.join("\n"));
    const headline = notes.slice(0, 2).join("；");
    await ctx.emit("reminder.issued", {
      reminderId: `portrait-monthly-${ctx.day}`,
      kind: "portrait_monthly",
      topicId: null,
      text:
        headline === ""
          ? `数字分身月度对比：与 ${base.day} 相比没有实质变化`
          : `数字分身月度对比：${headline}（详见 changelog）`,
    });
    ctx.cursors.set(
      PORTRAIT_MONTHLY_CURSOR,
      JSON.stringify({ day: ctx.day, pass: evalNow?.pass ?? last?.pass ?? 0, total: evalNow?.total ?? last?.total ?? 0 }),
    );
  },
};

export const PORTRAIT_RULE_CHECK_CURSOR = "portrait.rule_check";
/** How often existing coding rules are rechecked when the model stays the same, in days. */
const RULE_CHECK_INTERVAL_DAYS = 30;

/** The model a baseline result belongs to: a rule a new model absorbs may still be needed by an old one. */
export function baselineModel(llm: LlmBackend): string {
  const descriptor = (llm as Partial<LlmBackend>).descriptor;
  return descriptor ? `${descriptor.provider}/${descriptor.model}` : llm.id;
}

function parseRuleCheckCursor(raw: string | null): { day: string; model: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.day !== "string" || typeof parsed.model !== "string") return null;
    return { day: parsed.day, model: parsed.model };
  } catch {
    return null;
  }
}

export interface CodingRuleCheckResult {
  model: string;
  results: RuleBaselineResult[];
  /** Ids of the removal proposals added this run. */
  proposed: string[];
  /** Earlier removal proposals this run found still needed, taken out of the queue. */
  withdrawn: string[];
  /** False for a CLI agent backend that may have read the rules: results are logged, nothing is proposed. */
  isolated: boolean;
}

/** One id per rule and day, so a removal never takes over a number an approved or rejected `cp` proposal used. */
function removalId(day: string, line: string): string {
  return `rm${day.replace(/-/gu, "")}${sha256Hex(Buffer.from(line, "utf8")).slice(0, 6)}`;
}

/**
 * Recheck every rule in `coding` against the baseline assistant. Rules it follows anyway become `remove`
 * proposals for the user to approve, and each result goes into the changelog with the model it was
 * checked on, so a later model change can be traced back.
 */
export async function checkCodingRules(input: {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  signal?: AbortSignal;
}): Promise<CodingRuleCheckResult | null> {
  const { llm, portrait, day } = input;
  const files = await portrait.read();
  if (!files.coding) return null;
  const model = baselineModel(llm);
  const results = await checkRulesAgainstBaseline({
    llm,
    lines: codingRuleLines(files.coding.text),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const isolated = baselineIsolated(llm);
  const proposed: string[] = [];
  const withdrawn: string[] = [];
  if (portrait.codingProposals && portrait.saveCodingProposals) {
    const latest = await portrait.codingProposals();
    const needed = new Set(results.filter((result) => !result.absorbed).map((result) => result.line));
    // 换模型后重查：新模型仍需要的规则，旧模型起草的删除提案撤掉，免得待审列表和最新结论相反。
    const existing = latest.filter((item) => {
      const stale = item.action === "remove" && needed.has((item.targetLine ?? "").trim());
      if (stale) withdrawn.push(item.id);
      return !stale;
    });
    const targeted = new Set(existing.flatMap((item) => (item.targetLine ? [item.targetLine.trim()] : [])));
    const sections = splitTwin(files.coding.text).sections;
    const added: CodingRuleProposal[] = [];
    for (const result of isolated ? results : []) {
      if (!result.absorbed || targeted.has(result.line)) continue;
      const section = sections.find((item) => item.text.split("\n").some((line) => line.trim() === result.line));
      const id = removalId(day, result.line);
      added.push({
        id,
        day,
        section: section?.heading ?? CODING_PRINCIPLES_HEADING,
        action: "remove",
        targetLine: result.line,
        proposedLine: result.line,
        reason: `不读分身的助手（${model}）连续 ${RULE_BASELINE_ROUNDS} 轮都自己做对了，这条可能已被模型吸收`,
      });
      proposed.push(id);
    }
    if (added.length > 0 || withdrawn.length > 0) await portrait.saveCodingProposals([...existing, ...added]);
  }
  const absorbed = results.filter((result) => result.absorbed);
  const title = (line: string) => /^- \*\*([^*]+)\*\*/u.exec(line)?.[1] ?? clipUnits(line, 20);
  const log = [
    `## 编码规则基线检查 · ${day}`,
    `- 模型 ${model}：${results.length} 条规则里，不读分身也能做对的有 ${absorbed.length} 条${proposed.length > 0 ? `，起草了 ${proposed.length} 条删除提案` : ""}${withdrawn.length > 0 ? `，撤回了 ${withdrawn.length} 条已不成立的删除提案` : ""}`,
    ...(isolated ? [] : ["- 这是 CLI 类模型后端，可能读过用户级 AGENTS.md / CLAUDE.md，结果只作参考，没有起草删除提案"]),
    ...(absorbed.length > 0 ? [`- 已被模型吸收：${absorbed.map((result) => `「${title(result.line)}」`).join("、")}`] : []),
    ...(absorbed.length < results.length
      ? [`- 仍然需要：${results.filter((result) => !result.absorbed).map((result) => `「${title(result.line)}」`).join("、")}`]
      : []),
  ].join("\n");
  await portrait.appendChangelog(log);
  return { model, results, proposed, withdrawn, isolated };
}

/**
 * Monthly, and whenever the configured model changes, recheck whether each coding rule is still needed.
 * Newer models absorb rules that older ones needed spelled out; a rule they follow anyway only costs context.
 */
export const portraitRuleCheckStep: ConsolidationStep = {
  id: "portrait_rule_check",
  dependsOn: ["portrait"],
  // 只是给出删除建议，失败不影响当天的沉淀。
  advisory: true,
  async run(ctx) {
    const portrait = ctx.portrait;
    if (!portrait?.codingProposals || !portrait.saveCodingProposals) return;
    const model = baselineModel(ctx.llm);
    const last = parseRuleCheckCursor(ctx.cursors.get(PORTRAIT_RULE_CHECK_CURSOR));
    if (last && last.model === model && last.day > shiftDateKey(ctx.day, -RULE_CHECK_INTERVAL_DAYS)) return;
    const result = await checkCodingRules({
      llm: ctx.llm,
      portrait,
      day: ctx.day,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    // 还没有编码分身时没查过任何规则，不推进游标，分身建好后的下一次沉淀就会查。
    if (!result) return;
    ctx.cursors.set(PORTRAIT_RULE_CHECK_CURSOR, JSON.stringify({ day: ctx.day, model }));
    if (result.proposed.length > 0) {
      await ctx.emit("reminder.issued", {
        reminderId: `portrait-rule-check-${ctx.day}`,
        kind: "portrait_coding_proposal",
        topicId: null,
        text: `编码分身有 ${result.proposed.length} 条规则，不读分身的助手（${model}）也能做对，已起草删除提案，可在数字分身页或运行 you-brain portrait-proposals 审核`,
      });
    }
  },
};

/**
 * Score the scored probes with the current twin and with a candidate coding layer, side by side, on the
 * same model. Nothing is written: this is how a slimmer coding layer is tried before it replaces the live one.
 */
export async function compareCodingCandidate(input: {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  candidate: string;
  signal?: AbortSignal;
}): Promise<{ current: TwinEvalScore; candidate: TwinEvalScore; sizes: { current: number; candidate: number } } | null> {
  const files = await input.portrait.read();
  if (!files.full || !files.coding) return null;
  const probes = await input.portrait.probes();
  const current = withoutAnswers(
    await scoreProbes(input.llm, twinProfile(files.full.text, files.coding.text), probes, input.signal),
  );
  const candidate = withoutAnswers(
    await scoreProbes(input.llm, twinProfile(files.full.text, input.candidate), probes, input.signal),
  );
  return {
    current,
    candidate,
    sizes: { current: byteSize(files.coding.text), candidate: byteSize(input.candidate) },
  };
}

export interface RebuildTwinInput {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  log?: (line: string) => void;
}

export interface RebuildTwinResult {
  version: string;
  sizes: { full: number; coding: number; maxSection: number };
  claims: number;
  warnings: string[];
}

/**
 * Rebuild the three layers from whatever the layer files hold now.
 * The old text becomes claims, and the claims are merged into fresh skeletons in batches.
 */
export async function rebuildTwin(input: RebuildTwinInput): Promise<RebuildTwinResult> {
  const log = input.log ?? (() => undefined);
  const files = await input.portrait.read();
  if (!files.full && !files.coding && !files.projects) throw new Error("没有现有数字分身，无法重建");
  const before = textsOf(files);
  const name = `rebuild-${input.day}`;
  let claims = await input.portrait.claimsOf([name]);
  if (claims.length > 0) {
    log(`复用今天已抽取的 ${claims.length} 条主张`);
  } else {
    const chunks = TWIN_LAYERS.flatMap((layer) => chunkDocument(before[layer]));
    log(`旧分身切成 ${chunks.length} 段，开始抽取主张`);
    claims = (
      await extractClaims(input.llm, chunks, "legacy", projectDirectory(before.projects), (done) =>
        log(`主张抽取 ${done}/${chunks.length}`),
      )
    ).map((claim) => ({ ...claim, day: input.day }));
    await input.portrait.saveClaims({ name, claims, pending: null });
  }
  const usable = claims.filter((claim) => claim.confidence === "high");
  log(`抽到 ${claims.length} 条主张，其中高置信 ${usable.length} 条`);

  let texts: TwinTexts = {
    full: skeletonTwin("full"),
    coding: skeletonTwin("coding"),
    projects: skeletonTwin("projects"),
  };
  const batches = rebuildBatches(usable);
  const changelog: string[] = [];
  for (const [index, batch] of batches.entries()) {
    log(`合并第 ${index + 1}/${batches.length} 批（${batch.length} 条）`);
    const merged = await mergeOnce(input.llm, {
      day: input.day,
      docs: texts,
      claims: batch,
      pending: [],
      corrections: [],
    });
    texts = merged.texts;
    const check = checkTwin(texts, new Set(TWIN_LAYERS));
    if (check.blocking.length > 0) {
      log(`第 ${index + 1} 批后需要修正：${check.blocking.join("；")}`);
      texts = await fixOnce(input.llm, texts, check.blocking);
    }
    if (index === 0) changelog.push(...merged.changelog.slice(0, 2));
  }
  // Squeezing some 1500 rules into the budget can take more than the one pass finishTwin gives.
  for (let pass = 1; pass <= REBUILD_FIX_PASSES; pass += 1) {
    const check = checkTwin(texts, new Set(TWIN_LAYERS));
    if (check.blocking.length === 0) break;
    log(`收尾修正第 ${pass} 轮：${check.blocking.join("；")}`);
    texts = await fixOnce(input.llm, texts, check.blocking);
  }
  const outcome = await finishTwin(input.llm, before, texts, { guardShrink: false });
  if ("skip" in outcome) throw new Error(outcome.skip);
  const oldVersion = twinVersionText(before);
  const written = await writeTwin(input.portrait, {
    day: input.day,
    files,
    after: outcome.texts,
    changed: new Set(TWIN_LAYERS),
    bump: "major",
    changelog: [
      `从 v${oldVersion} 重建为三层：人格分身 full、编码分身 coding、项目决定 projects；不再生成 brief`,
      `由 ${claims.length} 条主张重新合并，每条规则只住在一层`,
    ],
    sizes: outcome.sizes,
  });
  return { version: written.version, sizes: outcome.sizes, claims: claims.length, warnings: outcome.warnings };
}

export interface TidyProjectsInput {
  llm: LlmBackend;
  portrait: ConsolidationPortrait;
  day: string;
  /** False only previews the merge plan: nothing is compacted or written. */
  apply: boolean;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface TidyProjectsResult {
  merges: ProjectMergePlanItem[];
  tidied: string[];
  version: string | null;
  groups: { before: number; after: number };
  warnings: string[];
}

/** Keeps only plan items whose names exist and never reuses a project, so one bad item can't cascade. */
function validMergePlan(projectsText: string, plan: readonly ProjectMergePlanItem[]): ProjectMergePlanItem[] {
  const names = new Map(parseProjectGroups(projectsText).groups.map((group) => [group.name.toLowerCase(), group.name]));
  const used = new Set<string>();
  const out: ProjectMergePlanItem[] = [];
  for (const item of plan) {
    const into = names.get(item.into.toLowerCase());
    if (!into || used.has(into.toLowerCase())) continue;
    const from = [
      ...new Set(
        item.from
          .map((name) => names.get(name.toLowerCase()))
          .filter((name): name is string => name !== undefined && name.toLowerCase() !== into.toLowerCase()),
      ),
    ].filter((name) => !used.has(name.toLowerCase()));
    if (from.length === 0) continue;
    used.add(into.toLowerCase());
    for (const name of from) used.add(name.toLowerCase());
    out.push({ into, from, aliases: item.aliases });
  }
  return out;
}

/**
 * Folds the `from` projects into `into`: sections are re-prefixed, repos carry over, and the old
 * names become aliases. Content is not rewritten here; {@link tidyProjects} compacts it afterwards.
 */
export function applyProjectMerges(projectsText: string, plan: readonly ProjectMergePlanItem[]): string {
  const { head, groups } = parseProjectGroups(projectsText);
  const byName = new Map(groups.map((group) => [group.name.toLowerCase(), group]));
  const absorbed = new Set<string>();
  for (const item of plan) {
    const target = byName.get(item.into.toLowerCase());
    if (!target) continue;
    for (const name of item.from) {
      const source = byName.get(name.toLowerCase());
      if (!source || source === target) continue;
      absorbed.add(source.name.toLowerCase());
      for (const repo of source.repos) {
        if (!target.repos.some((existing) => existing.toLowerCase() === repo.toLowerCase())) target.repos.push(repo);
      }
      for (const alias of [source.name, ...source.aliases]) {
        if (!target.aliases.some((existing) => existing.toLowerCase() === alias.toLowerCase())) {
          target.aliases.push(alias);
        }
      }
      const taken = new Set(target.sections.map((section) => section.heading));
      for (const section of source.sections) {
        const rest = section.heading.replace(/^##\s+/u, "").split(/\s*·\s*/u).slice(1).join(" · ");
        let heading = `## ${target.name}${rest ? ` · ${rest}` : ""}`;
        if (taken.has(heading)) heading = `## ${target.name} · ${source.name}${rest ? ` · ${rest}` : ""}`;
        taken.add(heading);
        const [, ...body] = section.text.split("\n");
        target.sections.push({ heading, text: [heading, ...body].join("\n") });
      }
    }
    for (const alias of item.aliases) {
      if (
        alias.toLowerCase() !== target.name.toLowerCase() &&
        !target.aliases.some((existing) => existing.toLowerCase() === alias.toLowerCase())
      ) {
        target.aliases.push(alias);
      }
    }
  }
  const sections = groups
    .filter((group) => !absorbed.has(group.name.toLowerCase()))
    .flatMap((group) => {
      const first = group.sections[0];
      if (!first) return group.sections;
      // The metadata lines are rebuilt from the group on the next normalize pass.
      const meta = [
        ...(group.repos.length > 0 ? [`> repos: ${group.repos.join(", ")}`] : []),
        ...(group.aliases.length > 0 ? [`> aliases: ${group.aliases.join(", ")}`] : []),
      ];
      const [headingLine = first.heading, ...rest] = first.text.split("\n").filter((line) => !/^>\s*(repos|aliases)\s*[:：]/iu.test(line.trim()));
      return [{ heading: first.heading, text: [headingLine, ...meta, ...rest].join("\n") }, ...group.sections.slice(1)];
    });
  return normalizeProjectsTwin(joinTwin({ head, sections }));
}

/**
 * One-off governance of `projects.md`: fold same-system projects together (aliases keep the old
 * names findable), then compact every merged or over-budget project group.
 */
export async function tidyProjects(input: TidyProjectsInput): Promise<TidyProjectsResult> {
  const log = input.log ?? (() => undefined);
  const files = await input.portrait.read();
  if (!files.projects) throw new Error("Drive 上没有项目决定，无法整理");
  const before = textsOf(files);
  const beforeGroups = parseProjectGroups(before.projects).groups;
  const entries = projectDirectory(before.projects);
  const directory = beforeGroups.map((group, index) => ({
    ...entries[index]!,
    bytes: group.sections.reduce((sum, section) => sum + byteSize(section.text), 0),
  }));
  log(`现有 ${beforeGroups.length} 个项目，开始找同义项目`);
  const raw = await completeJson(
    input.llm,
    buildProjectMergePlanPrompt({ directory }),
    TWIN_PROJECT_MERGE_PLAN_JSON_SCHEMA,
    parseProjectMergePlan,
    input.signal,
  );
  const merges = validMergePlan(before.projects, raw);
  for (const item of merges) log(`归并：${item.from.join("、")} → ${item.into}`);
  if (!input.apply) {
    return { merges, tidied: [], version: null, groups: { before: beforeGroups.length, after: beforeGroups.length - merges.reduce((n, m) => n + m.from.length, 0) }, warnings: [] };
  }

  let projects = merges.length > 0 ? applyProjectMerges(before.projects, merges) : before.projects;
  const mergedInto = new Set(merges.map((item) => item.into.toLowerCase()));
  const tidied: string[] = [];
  const tidyWarnings: string[] = [];
  for (const group of parseProjectGroups(projects).groups) {
    const bytes = group.sections.reduce((sum, section) => sum + byteSize(section.text), 0);
    if (!mergedInto.has(group.name.toLowerCase()) && bytes < TWIN_BUDGET.projectGroup) continue;
    log(`整理 ${group.name}（${bytes} 字节）`);
    const sectionsText = group.sections.map((section) => section.text).join("\n\n");
    // A whole group over budget is too much for one request: go section by section, each with its share.
    const requests =
      bytes >= TWIN_BUDGET.projectGroup && group.sections.length > 1
        ? group.sections.map((section) => ({
            label: section.heading,
            prompt: buildProjectTidyPrompt({
              name: group.name,
              sectionsText,
              bytes,
              focus: {
                heading: section.heading,
                text: section.text,
                targetBytes: Math.max(600, Math.floor(TWIN_BUDGET.projectGroup / group.sections.length)),
                otherHeadings: group.sections.filter((other) => other !== section).map((other) => other.heading),
              },
            }),
          }))
        : [{ label: group.name, prompt: buildProjectTidyPrompt({ name: group.name, sectionsText, bytes }) }];
    let touched = false;
    for (const request of requests) {
      try {
        const update = await completeJson(input.llm, request.prompt, TWIN_EDITS_JSON_SCHEMA, parseTwinEdits, input.signal);
        const edits = update.edits.filter((edit) => edit.layer === "projects");
        if (edits.length === 0) continue;
        projects = applyEditsWithIndex({ ...before, projects }, edits).projects;
        touched = true;
      } catch (error) {
        if (input.signal?.aborted || requests.length === 1) throw error;
        // One slow or malformed section must not discard the sections already tidied.
        tidyWarnings.push(`整理「${request.label}」失败，保留原文：${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
    }
    if (touched) tidied.push(group.name);
  }

  const outcome = await finishTwin(input.llm, before, { ...before, projects }, { guardShrink: false, ...(input.signal ? { signal: input.signal } : {}) });
  if ("skip" in outcome) throw new Error(outcome.skip);
  const afterGroups = parseProjectGroups(outcome.texts.projects).groups;
  if (outcome.changed.size === 0) {
    return { merges, tidied, version: null, groups: { before: beforeGroups.length, after: afterGroups.length }, warnings: [...tidyWarnings, ...outcome.warnings] };
  }
  const written = await writeTwin(input.portrait, {
    day: input.day,
    files,
    after: outcome.texts,
    changed: new Set<TwinLayer>(["projects"]),
    bump: "minor",
    changelog: [
      `projects · 整理项目决定：${beforeGroups.length} 个项目归并为 ${afterGroups.length} 个，${tidied.length} 个项目淘汰旧口径与一次性细节`,
      ...merges.slice(0, 6).map((item) => `projects · ${item.from.join("、")} 并入 ${item.into}`),
    ],
    sizes: outcome.sizes,
  });
  return { merges, tidied, version: written.version, groups: { before: beforeGroups.length, after: afterGroups.length }, warnings: [...tidyWarnings, ...outcome.warnings] };
}

interface MergeInput {
  day: string;
  docs: TwinTexts;
  claims: readonly StoredTwinClaim[];
  pending: readonly StoredTwinClaim[];
  corrections: readonly TwinPromptCorrection[];
}

interface MergeResult {
  texts: TwinTexts;
  bump: VersionBump;
  changelog: string[];
  includedCorrectionIds: string[];
}

async function mergeOnce(llm: LlmBackend, input: MergeInput): Promise<MergeResult> {
  const prompt = buildTwinMergePrompt(input);
  const update = await completeJson(llm, prompt, TWIN_EDITS_JSON_SCHEMA, parseTwinEdits);
  return {
    texts: withIndex(applyTwinEdits(input.docs, update.edits)),
    bump: update.bump,
    changelog: update.changelog,
    includedCorrectionIds: prompt.includedCorrectionIds,
  };
}

/** Max wait for an advisory-only fix pass before falling back to the valid merged text. */
const ADVISORY_FIX_TIMEOUT_MS = 90_000;

async function fixOnce(
  llm: LlmBackend,
  texts: TwinTexts,
  problems: readonly string[],
  signal?: AbortSignal,
  complete?: StageCompleter,
): Promise<TwinTexts> {
  const hasFullProblem = problems.some((problem) => /\bfull\b/u.test(problem));
  const hasCodingProblem = problems.some((problem) => /\bcoding\b/u.test(problem));
  const hasProjectsProblem = problems.some((problem) => /\bprojects\b/u.test(problem));
  const projectsOnly = hasProjectsProblem && !hasFullProblem && !hasCodingProblem;
  const isLargeProjects = byteSize(texts.projects) > 16_384;
  const omitLargeProjects = isLargeProjects && !hasProjectsProblem;
  const scopedProjects =
    isLargeProjects && hasProjectsProblem ? scopeProblemProjects(texts.projects, problems) : texts.projects;
  const promptDocs: TwinTexts = {
    full: projectsOnly ? "" : texts.full,
    coding: projectsOnly ? "" : texts.coding,
    projects: omitLargeProjects ? "" : scopedProjects,
  };
  const prompt = buildTwinFixPrompt({ docs: promptDocs, problems });
  const update: TwinEditsUpdate = complete
    ? await complete("fix", llm, prompt, TWIN_EDITS_JSON_SCHEMA, parseTwinEdits, signal)
    : await completeJson(llm, prompt, TWIN_EDITS_JSON_SCHEMA, parseTwinEdits, signal);
  const safeEdits = update.edits.filter((edit) => {
    if (projectsOnly && edit.layer !== "projects") return false;
    if (omitLargeProjects && edit.layer === "projects") return false;
    return true;
  });
  return applyEditsWithIndex(texts, safeEdits);
}

function scopeProblemProjects(projectsText: string, problems: readonly string[]): string {
  const { groups } = parseProjectGroups(projectsText);
  const problemBlob = problems.join("\n");
  const matched = groups.filter(
    (group) =>
      problemBlob.includes(group.name) ||
      group.sections.some(
        (sec) => problemBlob.includes(sec.heading) || /待确认|不升格|两条都有效|证据 ?ID|样本数/u.test(sec.text),
      ),
  );
  if (matched.length === 0) return projectsText;
  return matched.flatMap((group) => group.sections.map((sec) => sec.text)).join("\n\n");
}

function higherBump(left: VersionBump, right: VersionBump): VersionBump {
  const rankBump = (bump: VersionBump) => (bump === "major" ? 2 : bump === "minor" ? 1 : 0);
  return rankBump(right) > rankBump(left) ? right : left;
}

async function proposeCodingRules(
  llm: LlmBackend,
  input: {
    day: string;
    coding: string;
    portrait: ConsolidationPortrait;
    claims: readonly StoredTwinClaim[];
    pending: readonly StoredTwinClaim[];
    signal?: AbortSignal;
    complete?: StageCompleter;
    /** Where a baseline check that could not finish is reported; the proposals then go to review unchecked. */
    warnings?: string[];
  },
): Promise<number> {
  if (!input.portrait.codingProposals || !input.portrait.saveCodingProposals) return 0;
  const existing = await input.portrait.codingProposals();
  const prompt = buildTwinCodingProposalsPrompt({
    day: input.day,
    coding: input.coding,
    existingProposals: existing,
    claims: input.claims,
    pending: input.pending,
  });
  const drafts = input.complete
    ? await input.complete(
        "coding_proposals",
        llm,
        prompt,
        TWIN_CODING_PROPOSALS_JSON_SCHEMA,
        parseTwinCodingProposals,
        input.signal,
        // Key by stable inputs rather than `existingProposals` so a retry after proposals were
        // already persisted still hits cache and runs idempotent dedupe without re-calling the LLM.
        JSON.stringify({
          stage: "coding_proposals",
          day: input.day,
          coding: input.coding,
          claims: input.claims,
          pending: input.pending,
          schema: TWIN_CODING_PROPOSALS_JSON_SCHEMA,
        }),
      )
    : await completeJson(
        llm,
        prompt,
        TWIN_CODING_PROPOSALS_JSON_SCHEMA,
        parseTwinCodingProposals,
        input.signal,
      );
  if (drafts.length === 0) return 0;

  const seenLines = new Set(existing.map((item) => normalizeCodingRuleLine(item.proposedLine)));
  let nextNum = nextCodingProposalNumber(existing);
  const added: CodingRuleProposal[] = [];
  for (const draft of drafts) {
    const normalized = normalizeCodingRuleLine(draft.proposedLine);
    if (seenLines.has(normalized)) continue;
    seenLines.add(normalized);
    added.push({
      id: `cp${String(nextNum++).padStart(2, "0")}`,
      day: input.day,
      section: draft.section,
      action: draft.action,
      ...(draft.targetLine ? { targetLine: draft.targetLine } : {}),
      proposedLine: normalized,
      reason: draft.reason,
    });
  }
  if (added.length === 0) return 0;
  const kept = await withoutAbsorbed(llm, added, input);
  if (kept.length === 0) return 0;
  // 基线检查要调好几次模型，期间用户可能已在别处审过提案：按最新队列追加，不拿开头读到的旧队列覆盖。
  const latest = await input.portrait.codingProposals();
  const latestLines = new Set(latest.map((item) => normalizeCodingRuleLine(item.proposedLine)));
  const latestIds = new Set(latest.map((item) => item.id));
  let renumber = nextCodingProposalNumber(latest);
  const fresh = kept
    .filter((item) => !latestLines.has(item.proposedLine))
    .map((item) => (latestIds.has(item.id) ? { ...item, id: `cp${String(renumber++).padStart(2, "0")}` } : item));
  if (fresh.length === 0) return 0;
  await input.portrait.saveCodingProposals([...latest, ...fresh]);
  return fresh.length;
}

/**
 * Drop proposals whose rule the assistant follows without the twin (baseline check): they would only add
 * context to every session. When the check cannot finish, every proposal still goes to review.
 */
async function withoutAbsorbed(
  llm: LlmBackend,
  proposals: readonly CodingRuleProposal[],
  input: { signal?: AbortSignal; complete?: StageCompleter; warnings?: string[] },
): Promise<CodingRuleProposal[]> {
  if (!baselineIsolated(llm)) return [...proposals];
  try {
    const checked = await checkRulesAgainstBaseline({
      llm,
      lines: proposals.map((proposal) => proposal.proposedLine),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.complete ? { complete: input.complete } : {}),
    });
    const absorbed = new Set(checked.filter((result) => result.absorbed).map((result) => result.line));
    return proposals.filter((proposal) => !absorbed.has(proposal.proposedLine));
  } catch (error) {
    if (input.signal?.aborted || isLlmAbortError(error)) throw error;
    input.warnings?.push(`编码提案的基线检查没有完成，提案未经检查直接进待审：${errorText(error)}`);
    return [...proposals];
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}

function selectTargetProjectSections(
  projectsText: string,
  claims: readonly StoredTwinClaim[],
  corrections: readonly TwinPromptCorrection[],
): string {
  if (projectsText.trim() === "") return "";
  const { groups } = parseProjectGroups(projectsText);
  const targetNames = new Set<string>();
  const targetRepos = new Set<string>();
  for (const claim of claims) {
    if (claim.project.trim() !== "") targetNames.add(claim.project.trim().toLowerCase());
    if (claim.repo && claim.repo.trim() !== "") targetRepos.add(claim.repo.trim().toLowerCase());
  }
  for (const correction of corrections) {
    const prefix = projectPrefixOfHeading(correction.section);
    if (prefix) targetNames.add(prefix.toLowerCase());
  }

  const matched = groups.filter((group) => {
    const nameLower = group.name.toLowerCase();
    if (targetNames.has(nameLower)) return true;
    if (group.aliases.some((alias) => targetNames.has(alias.toLowerCase()))) return true;
    if (group.repos.some((repo) => targetRepos.has(repo.toLowerCase()) || targetNames.has(repo.toLowerCase()))) {
      return true;
    }
    return corrections.some((correction) => correction.text.toLowerCase().includes(nameLower));
  });
  return matched.flatMap((group) => group.sections.map((section) => section.text)).join("\n\n");
}

/**
 * Initialize or replace `coding.md` from a hand-crafted `AGENTS.md` / `CLAUDE.md` file,
 * checking against the coding twin budget and standard before writing to Drive.
 */
export async function seedCodingTwin(input: {
  portrait: ConsolidationPortrait;
  sourceMarkdown: string;
  day: string;
}): Promise<{ version: string; text: string; bytes: number }> {
  const files = await input.portrait.read();
  const before = textsOf(files);
  const nextVersion = bumpVersion(twinVersion(before), "minor");
  const seeded = seedCodingFromMarkdown(input.sourceMarkdown, nextVersion, input.day);
  const candidate: TwinTexts = { ...before, coding: seeded };
  const check = checkTwin(candidate, new Set(["coding"]));
  check.blocking.push(...twinStandardProblems("coding", seeded));
  if (check.blocking.length > 0) {
    throw new Error(`编码分身基线未通过质量检查：${check.blocking.join("；")}`);
  }
  if (check.scanHits.length > 0) {
    throw new Error(`编码分身基线包含疑似敏感信息：${check.scanHits.join("、")}`);
  }
  const entry = [
    `## v${nextVersion} · ${input.day}`,
    "- coding：从手写 AGENTS.md / CLAUDE.md 导入四节编码分身基线",
    `- 体积：full ${check.sizes.full} 字节，coding ${check.sizes.coding} 字节，projects 最大小节 ${check.sizes.maxSection} 字节`,
  ].join("\n");
  await input.portrait.save({
    day: input.day,
    version: nextVersion,
    files: [
      {
        layer: "coding",
        text: seeded,
        previous: files.coding,
      },
    ],
    changelog: entry,
  });
  return { version: nextVersion, text: seeded, bytes: check.sizes.coding };
}

/** The user edited one layer in the app and saved it while the twin had moved on elsewhere. */
export class TwinEditConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TwinEditConflictError";
  }
}

/** A hand edit the twin cannot take as is: over the layer's budget, or newly carrying sensitive data. */
export class TwinEditRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TwinEditRejectedError";
  }
}

export interface TwinEditResult {
  /** Null when the edit changed nothing and no file was written. */
  version: string | null;
  text: string;
}

/**
 * 用户在 App 里手改一层分身后保存：确认改的还是 Drive 上的最新版，再按 patch 升版本号、
 * 备份旧版、写回 Drive 并记一条变更记录。`portrait.save` 会刷新本机缓存和各 CLI 的编码注入；
 * 其他设备的同步会看到 digital-twin 目录的变化并重新拉取。
 */
export async function saveTwinEdit(input: {
  portrait: ConsolidationPortrait;
  layer: TwinLayer;
  /** The whole layer as the user saved it. */
  text: string;
  /** The layer as the user's editor loaded it, to catch edits made elsewhere in between. */
  base: string;
  day: string;
}): Promise<TwinEditResult> {
  const files = await input.portrait.read();
  const current = files[input.layer];
  const currentText = current?.text ?? "";
  if (comparable(input.base) !== comparable(currentText)) {
    throw new TwinEditConflictError("数字分身在你编辑期间已被更新（可能是夜间沉淀或另一台设备），请重新加载后再改");
  }
  const before = textsOf(files);
  const edited = input.layer === "coding" ? withProjectsPointer(input.text) : input.text;
  if (twinBody(edited) === twinBody(currentText)) return { version: null, text: currentText };

  const after: TwinTexts = { ...before, [input.layer]: edited };
  const check = checkTwin(after, new Set([input.layer]), before);
  const previous = checkTwin(before, new Set());
  const budget = input.layer === "full" || input.layer === "coding" ? TWIN_BUDGET[input.layer] : null;
  const size = byteSize(edited);
  // 只拦这次改动造成的问题：原来就超预算或原来就有的命中不算，否则用户连删减都存不下。
  if (budget !== null && size >= budget && size > byteSize(currentText)) {
    throw new TwinEditRejectedError(`${input.layer} 有 ${size} 字节，超过 ${budget} 字节上限；请先精简再保存`);
  }
  if (input.layer === "coding") {
    const rules = codingRuleLines(edited).length + 1;
    if (rules > CODING_TOTAL_LIMIT && rules > codingRuleLines(currentText).length + 1) {
      throw new TwinEditRejectedError(
        `编码分身有 ${rules} 条规则，最多 ${CODING_TOTAL_LIMIT} 条；请合并同类或删掉编码 CLI 默认就会做到的规则再保存`,
      );
    }
  }
  const hits = check.scanHits.filter((hit) => hit.startsWith(`${input.layer}：`) && !previous.scanHits.includes(hit));
  if (hits.length > 0) {
    const names = hits.map((hit) => hit.slice(input.layer.length + 1));
    throw new TwinEditRejectedError(`改动里有疑似敏感信息（${names.join("、")}），分身会同步到各设备和 CLI，请去掉后再保存`);
  }

  const version = bumpVersion(twinVersion(before), "patch");
  const text = withHeader(input.layer, edited, version, input.day);
  const entry = [
    `## v${version} · ${input.day}`,
    `- ${input.layer}：用户在 App 里手动编辑`,
    `- 体积：full ${check.sizes.full} 字节，coding ${check.sizes.coding} 字节，projects 最大小节 ${check.sizes.maxSection} 字节`,
  ].join("\n");
  try {
    await input.portrait.save({
      day: input.day,
      version,
      files: [{ layer: input.layer, text, previous: current }],
      changelog: entry,
    });
  } catch (error) {
    if (error instanceof ConflictError) {
      throw new TwinEditConflictError("数字分身在保存时被别处更新，请重新加载后再改");
    }
    throw error;
  }
  return { version, text };
}

/** Line endings and trailing blanks do not count as a different base. */
function comparable(text: string): string {
  return text.replace(/\r\n/gu, "\n").replace(/\s+$/u, "");
}

function withIndex(texts: TwinTexts): TwinTexts {
  return { ...texts, coding: withProjectsPointer(texts.coding) };
}

function applyEditsWithIndex(texts: TwinTexts, edits: readonly { layer: TwinLayer; heading: string; text: string }[]): TwinTexts {
  const next = applyTwinEdits(texts, edits);
  return edits.some((edit) => edit.layer === "coding")
    ? { ...next, coding: withProjectsPointer(next.coding) }
    : next;
}

type FinishOutcome =
  | { skip: string }
  | {
      texts: TwinTexts;
      changed: Set<TwinLayer>;
      warnings: string[];
      sizes: { full: number; coding: number; maxSection: number };
    };

/**
 * The write-time check plus the quality standard (twin-standard.ts) for the resident layers.
 * The standard holds a layer only once its current text meets it: a layer still in an older
 * shape is not blocked forever, and a layer that meets it can never slip back.
 */
function checkWithStandard(before: TwinTexts, texts: TwinTexts, changed: ReadonlySet<TwinLayer>): TwinCheck {
  const check = checkTwin(texts, changed, before);
  for (const layer of ["full", "coding"] as const) {
    if (!changed.has(layer) || twinStandardProblems(layer, before[layer]).length > 0) continue;
    check.blocking.push(...twinStandardProblems(layer, texts[layer]));
  }
  if (
    (changed.has("full") || changed.has("coding")) &&
    twinCrossLayerProblems(before.full, before.coding).length === 0
  ) {
    check.blocking.push(...twinCrossLayerProblems(texts.full, texts.coding));
  }
  return check;
}

function shrinkSkipReason(
  before: TwinTexts,
  texts: TwinTexts,
  changed: ReadonlySet<TwinLayer>,
): string | null {
  for (const layer of changed) {
    const previous = twinBody(before[layer]);
    if (previous !== "" && textUnits(twinBody(texts[layer])) * 2 < textUnits(previous)) {
      return `数字分身 ${layer} 输出不到原来的一半，已跳过`;
    }
  }
  return null;
}

/** Checks before writing, with one fix pass. Unchanged layers come back byte for byte. */
async function finishTwin(
  llm: LlmBackend,
  before: TwinTexts,
  merged: TwinTexts,
  options: { guardShrink: boolean; signal?: AbortSignal; complete?: StageCompleter },
): Promise<FinishOutcome> {
  let texts = merged;
  let changed = changedLayers(before, texts);
  if (changed.size === 0) return { texts: before, changed, warnings: [], sizes: checkTwin(before, changed).sizes };
  let check = checkWithStandard(before, texts, changed);
  const extraWarnings: string[] = [];
  if (check.blocking.length > 0) {
    texts = await fixOnce(llm, texts, [...check.blocking, ...check.warnings], options.signal, options.complete);
    changed = changedLayers(before, texts);
    check = checkWithStandard(before, texts, changed);
  } else if (check.warnings.length > 0) {
    // Blocking checks already pass: treat the warning-only fix pass as best-effort so a slow or
    // failing optimization rewrite never blocks writing the valid merged portrait.
    const advisoryController = new AbortController();
    const onParentAbort = () => advisoryController.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      advisoryController.abort(options.signal.reason);
    } else {
      options.signal?.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => advisoryController.abort(new Error("优化修正超时")), ADVISORY_FIX_TIMEOUT_MS);
    try {
      const candidate = await fixOnce(llm, texts, check.warnings, advisoryController.signal, options.complete);
      const candidateChanged = changedLayers(before, candidate);
      const candidateCheck = checkWithStandard(before, candidate, candidateChanged);
      const candidateShrink = options.guardShrink
        ? shrinkSkipReason(before, candidate, candidateChanged)
        : null;
      if (candidateCheck.blocking.length === 0 && candidateCheck.scanHits.length === 0 && candidateShrink === null) {
        texts = candidate;
        changed = candidateChanged;
        check = candidateCheck;
      } else {
        extraWarnings.push("数字分身优化修正未通过检查，已保留原合并结果写入");
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const detail = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
      extraWarnings.push(`数字分身优化修正未完成，已保留原合并结果写入${detail ? `（${detail}）` : ""}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onParentAbort);
    }
  }
  if (check.blocking.length > 0) return { skip: `数字分身没有通过写入前检查，已跳过：${check.blocking.join("；")}` };
  if (check.scanHits.length > 0) {
    return { skip: `数字分身里发现疑似敏感信息，已跳过：${check.scanHits.join("、")}` };
  }
  if (options.guardShrink) {
    const shrinkSkip = shrinkSkipReason(before, texts, changed);
    if (shrinkSkip !== null) return { skip: shrinkSkip };
  }
  const kept = { ...texts };
  for (const layer of TWIN_LAYERS) if (!changed.has(layer)) kept[layer] = before[layer];
  return { texts: kept, changed, warnings: [...check.warnings, ...extraWarnings], sizes: check.sizes };
}

interface WrittenTwin {
  version: string;
  snapshot: string | null;
  notify: boolean;
  notice: string;
}

async function writeTwin(
  portrait: ConsolidationPortrait,
  input: {
    day: string;
    files: Record<TwinLayer, TwinFileRef | null>;
    after: TwinTexts;
    changed: ReadonlySet<TwinLayer>;
    bump: VersionBump;
    changelog: readonly string[];
    sizes: { full: number; coding: number; maxSection: number };
  },
): Promise<WrittenTwin> {
  const before = textsOf(input.files);
  const version = bumpVersion(twinVersion(before), input.bump);
  const layers = TWIN_LAYERS.filter((layer) => input.changed.has(layer));
  const entry = [
    `## v${version} · ${input.day}`,
    ...(input.changelog.length > 0 ? input.changelog : [`更新 ${layers.join("、")}`]).map((line) => `- ${line}`),
    `- 体积：full ${input.sizes.full} 字节，coding ${input.sizes.coding} 字节，projects 最大小节 ${input.sizes.maxSection} 字节`,
  ].join("\n");
  const saved = await portrait.save({
    day: input.day,
    version,
    files: layers.map((layer) => ({
      layer,
      text: withHeader(layer, input.after[layer], version, input.day),
      previous: input.files[layer],
    })),
    changelog: entry,
  });
  const resident = (["full", "coding"] as const).filter(
    (layer) => input.changed.has(layer) && substantive(before[layer]) !== substantive(input.after[layer]),
  );
  const link = resident.map((layer) => saved.links[layer]).find((value) => value !== undefined);
  const summary = input.changelog.slice(0, 3).join("；") || `更新了 ${resident.join("、")}`;
  return {
    version,
    snapshot: saved.snapshot,
    notify: resident.length > 0,
    notice: `数字分身更新到 v${version}：${summary}${link ? ` ${link}` : ""}`,
  };
}

/** Body without the version line and the generated projects pointer. */
function substantive(text: string): string {
  return twinBody(withProjectsPointer(text));
}

function textsOf(files: Record<TwinLayer, TwinFileRef | null>): TwinTexts {
  return {
    full: files.full?.text ?? "",
    coding: files.coding?.text ?? "",
    projects: files.projects?.text ?? "",
  };
}

function twinVersionText(texts: TwinTexts): string {
  return twinVersion(texts).join(".");
}

/** Every existing project with its aliases, repos and sub-topic names. */
function projectDirectory(projects: string): TwinProjectDirectoryEntry[] {
  return parseProjectGroups(projects).groups.map((group) => ({
    name: group.name,
    aliases: group.aliases,
    repos: group.repos,
    subtopics: group.sections
      .map((section) => section.heading.replace(/^##\s+/u, "").split(" · ").slice(1).join(" · ").trim())
      .filter((topic) => topic !== ""),
  }));
}

async function extractClaims(
  llm: LlmBackend,
  chunks: readonly string[],
  source: "sessions" | "legacy",
  projects: readonly TwinProjectDirectoryEntry[],
  progress?: (done: number) => void,
  signal?: AbortSignal,
  complete?: StageCompleter,
): Promise<TwinClaim[]> {
  let done = 0;
  const results = await mapWithLimit(chunks, EXTRACT_CONCURRENCY, async (text) => {
    const prompt = buildTwinClaimsPrompt({ source, projects, text });
    const claims = complete
      ? await complete("extract", llm, prompt, TWIN_CLAIMS_JSON_SCHEMA, parseTwinClaims, signal)
      : await completeJson(llm, prompt, TWIN_CLAIMS_JSON_SCHEMA, parseTwinClaims, signal);
    done += 1;
    progress?.(done);
    return claims;
  });
  const seen = new Set<string>();
  return results.flat().filter((claim) => {
    const key = extractedClaimKey(claim);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Claims grouped persona → coding → each project, packed into batches under the unit cap. */
function rebuildBatches(claims: readonly StoredTwinClaim[]): StoredTwinClaim[][] {
  const groups = new Map<string, StoredTwinClaim[]>();
  for (const claim of claims) {
    const key = claim.layer === "project" ? `project:${claim.project}` : claim.layer;
    const list = groups.get(key) ?? [];
    list.push(claim);
    groups.set(key, list);
  }
  const order = [...groups.keys()].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
  const batches: StoredTwinClaim[][] = [];
  let current: StoredTwinClaim[] = [];
  let used = 0;
  for (const key of order) {
    for (const claim of groups.get(key) ?? []) {
      const size = textUnits(claim.text) + 40;
      const switching = current.length > 0 && current[0]?.layer !== claim.layer;
      if (current.length > 0 && (used + size > REBUILD_BATCH_UNITS || switching)) {
        batches.push(current);
        current = [];
        used = 0;
      }
      current.push(claim);
      used += size;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function rank(key: string): number {
  if (key === "persona") return 0;
  if (key === "coding") return 1;
  return 2;
}

/** Split a document at `## ` headings into chunks under {@link CHUNK_UNITS}. */
function chunkDocument(text: string): string[] {
  if (text.trim() === "") return [];
  const doc = splitTwin(text);
  const pieces = [doc.head, ...doc.sections.map((section) => section.text)].flatMap((piece) =>
    textUnits(piece) <= CHUNK_UNITS ? [piece] : splitLines(piece),
  );
  return packPieces(pieces);
}

function splitLines(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    const size = textUnits(line) + 1;
    if (current.length > 0 && used + size > CHUNK_UNITS) {
      out.push(current.join("\n"));
      current = [];
      used = 0;
    }
    current.push(textUnits(line) > CHUNK_UNITS ? clipUnits(line, CHUNK_UNITS) : line);
    used += size;
  }
  if (current.length > 0) out.push(current.join("\n"));
  return out;
}

function packPieces(pieces: readonly string[]): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (piece.trim() === "") continue;
    if (current !== "" && textUnits(current) + textUnits(piece) + 2 > CHUNK_UNITS) {
      chunks.push(current);
      current = "";
    }
    current = current === "" ? piece : `${current}\n\n${piece}`;
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

export type TurnCursor = Record<string, number>;

/** Sessions idle longer than this are never read again, so their cursor entries can go. */
const TURN_CURSOR_KEEP_DAYS = 14;

/** Drops cursor entries of sessions last updated before the keep window; unknown sessions stay. */
function pruneTurnCursor(
  cursor: TurnCursor,
  ctx: { day: string; timeZone: string; load: () => { sessionUpdatedAt: Readonly<Record<string, string>> } },
): TurnCursor {
  const updatedAt = ctx.load().sessionUpdatedAt;
  const keepFrom = shiftDateKey(ctx.day, -TURN_CURSOR_KEEP_DAYS);
  const kept: TurnCursor = {};
  for (const [key, value] of Object.entries(cursor)) {
    const at = updatedAt[key];
    if (at !== undefined && localDayKey(new Date(at), ctx.timeZone) < keepFrom) continue;
    kept[key] = value;
  }
  return kept;
}

export function parseTurnCursor(raw: string | null): TurnCursor {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const cursor: TurnCursor = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) cursor[key] = value;
    }
    return cursor;
  } catch {
    return {};
  }
}

function hasSensitiveHit(text: string): boolean {
  return TWIN_SCAN.some((rule) => new RegExp(rule.pattern.source, rule.pattern.flags).test(text));
}

function decisionKey(claim: StoredTwinClaim): string | null {
  if (claim.layer !== "project") return null;
  const text = projectDecisionText(claim.text);
  return text === null ? null : JSON.stringify([claim.project, claim.repo, text]);
}

function dedupeStoredClaims(claims: readonly StoredTwinClaim[]): StoredTwinClaim[] {
  const seen = new Set<string>();
  const out: StoredTwinClaim[] = [];
  for (const claim of claims) {
    const key = claim.layer === "project" ? extractedClaimKey(claim) : `${claim.layer}\0${claim.confidence}\0${claim.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(claim);
  }
  return out;
}

export interface TurnSessionInput {
  sessionKey: string;
  title: string;
  turns: readonly string[];
  /** Index-aligned assistant message tails that give short user turns their referent. */
  contexts?: readonly string[];
  /** Working-directory name the session ran in, when captured. */
  repo?: string;
}

export interface TurnAccumulator {
  add(session: TurnSessionInput): void;
  full(): boolean;
  finish(): { chunks: string[]; cursor: TurnCursor };
}

/**
 * Stateful accumulator shared by `readTwinSessions` (for early batch stop) and `collectTurns`.
 * Preserves the exact semantics: when one turn exceeds remaining budget, that session stops and
 * later sessions can still fill remaining space; only `used >= budgetUnits` marks full.
 */
const MIN_TURN_UNITS = 3;
const CONTEXT_CLIP = 240;

export function createTurnAccumulator(
  seen: Readonly<Record<string, number>>,
  budgetUnits = DAY_UNITS,
): TurnAccumulator {
  const cursor: TurnCursor = { ...seen };
  const pieces: string[] = [];
  let used = 0;
  const isFull = (): boolean => used + MIN_TURN_UNITS > budgetUnits;
  return {
    add(session) {
      if (isFull()) return;
      const start = Math.min(seen[session.sessionKey] ?? 0, session.turns.length);
      const lines: string[] = [];
      let taken = start;
      for (let index = start; index < session.turns.length; index += 1) {
        const text = cleanUserTurn(session.turns[index] ?? "");
        const context = text === "" ? "" : clipUnits(session.contexts?.[index] ?? "", CONTEXT_CLIP);
        const contextLine = context === "" ? "" : `  > 助手上文（仅供理解指代，不抽主张）：${context}`;
        const size = textUnits(text) + textUnits(contextLine) + 2;
        if (text !== "" && used + size > budgetUnits) break;
        if (text !== "") {
          if (contextLine !== "") lines.push(contextLine);
          lines.push(`- ${text}`);
          used += size;
        }
        taken = index + 1;
      }
      cursor[session.sessionKey] = taken;
      if (lines.length > 0) {
        const heading = `### ${session.title.trim() || "（无标题）"}${session.repo ? `（工作目录：${session.repo}）` : ""}`;
        pieces.push([heading, ...lines].join("\n"));
      }
    },
    full() {
      return isFull();
    },
    finish() {
      return {
        chunks: packPieces(
          pieces.flatMap((piece) => (textUnits(piece) <= CHUNK_UNITS ? [piece] : splitLines(piece))),
        ),
        cursor,
      };
    },
  };
}

/**
 * New user turns per session past the cursor, packed into extraction chunks.
 * Turns over the day's cap stay behind the cursor for the next run.
 */
export function collectTurns(
  sessions: ReadonlyArray<TurnSessionInput>,
  seen: TurnCursor,
): { chunks: string[]; cursor: TurnCursor } {
  const accumulator = createTurnAccumulator(seen, DAY_UNITS);
  for (const session of sessions) {
    if (accumulator.full()) break;
    accumulator.add(session);
  }
  return accumulator.finish();
}

const INJECTED_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gu,
  /<(command|local-command)-[a-z-]+>[\s\S]*?<\/(command|local-command)-[a-z-]+>/gu,
  /<task-notification>[\s\S]*?<\/task-notification>/gu,
];
const INJECTED_TURNS = [
  /^This session is being continued/u,
  /^Caveat: /u,
];

/** The user's own words: injected context blocks, CLI control commands, and batch templates drop out. */
export function cleanUserTurn(raw: string): string {
  if (isInjectedPrompt(raw) || isCliControlTurn(raw) || isAutomatedBatchPrompt(raw)) return "";
  let text = raw;
  for (const pattern of INJECTED_BLOCKS) text = text.replace(pattern, " ");
  text = text.replace(/\s+/gu, " ").trim();
  if (text === "" || isCliControlTurn(text) || isAutomatedBatchPrompt(text)) return "";
  if (INJECTED_TURNS.some((pattern) => pattern.test(text))) return "";
  return clipUnits(text, TURN_CLIP);
}

function parseEvalCursor(
  raw: string | null,
): { day: string; pass: number; total: number; full: number; coding: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.day !== "string") return null;
    const number = (value: unknown) => (typeof value === "number" ? value : 0);
    return {
      day: parsed.day,
      pass: number(parsed.pass),
      total: number(parsed.total),
      full: number(parsed.full),
      coding: number(parsed.coding),
    };
  } catch {
    return null;
  }
}

function nextProbeNumber(probes: readonly TwinProbe[]): number {
  let max = 0;
  for (const probe of probes) {
    const match = /^p(\d+)$/u.exec(probe.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function byteSize(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

async function completeJson<T>(
  llm: LlmBackend,
  prompt: { system: string; user: string },
  jsonSchema: Record<string, unknown>,
  parse: (input: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  return completeJsonWithRetry(llm, prompt, jsonSchema, parse, {
    ...(signal === undefined ? {} : { signal }),
    wrapError: (detail) => new Error(`数字分身没有写完：${detail.split("\n")[0] ?? ""}`),
  });
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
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
