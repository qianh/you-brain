import type { LlmBackend } from "../llm/types.js";
import { completeJsonWithRetry } from "./llm-json.js";
import { parseTwinAnswers, parseTwinJudge, parseTwinRuleProbes } from "./normalize.js";
import {
  buildTwinRuleBaselinePrompt,
  buildTwinRuleJudgePrompt,
  buildTwinRuleProbesPrompt,
} from "./prompt.js";
import { TWIN_EVAL_ANSWERS_JSON_SCHEMA, TWIN_EVAL_JUDGE_JSON_SCHEMA, TWIN_RULE_PROBES_JSON_SCHEMA } from "./schema.js";
import { isProjectsPointerLine, splitTwin } from "./twin.js";

/**
 * Baseline check for coding rules: does an assistant that never read the twin, with only what its CLI
 * already tells it, act the way a rule asks? A rule it follows anyway adds context to every session and
 * changes nothing, so a new proposal like that is dropped and an existing rule like that is offered for
 * removal. Models keep absorbing rules as they improve, so the check reruns when the model changes.
 */

/** Rounds the baseline must pass, every one of them, before a rule counts as absorbed. */
export const RULE_BASELINE_ROUNDS = 3;

export type BaselineCompleter = <T>(
  stage: string,
  llm: LlmBackend,
  prompt: { system: string; user: string },
  jsonSchema: Record<string, unknown>,
  parse: (input: unknown) => T,
  signal?: AbortSignal,
  cacheKeyInput?: string,
) => Promise<T>;

export interface RuleBaselineResult {
  line: string;
  /** True when the baseline assistant passed every round: the rule asks for nothing it would not do anyway. */
  absorbed: boolean;
  situation: string;
  expect: string;
  /** The baseline's answer from its last round. */
  answer: string;
}

const completeDirect: BaselineCompleter = (_stage, llm, prompt, jsonSchema, parse, signal) =>
  completeJsonWithRetry(llm, prompt, jsonSchema, parse, {
    ...(signal === undefined ? {} : { signal }),
    wrapError: (detail) => new Error(`编码规则基线检查没有完成：${detail.split("\n")[0] ?? ""}`),
  });

/**
 * A CLI agent backend (Codex, Gemini and the like) may load the user's own AGENTS.md / CLAUDE.md, which
 * holds the very rules under test, so its baseline cannot be trusted to have never read them.
 */
export function baselineIsolated(llm: LlmBackend): boolean {
  return (llm as Partial<LlmBackend>).descriptor?.kind !== "cli";
}

/** The rule lines of a coding layer, without the program-owned project pointer. */
export function codingRuleLines(coding: string): string[] {
  return splitTwin(coding)
    .sections.flatMap((section) => section.text.split("\n").slice(1))
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") && !isProjectsPointerLine(line));
}

/**
 * One probe per rule, then up to `RULE_BASELINE_ROUNDS` rounds of baseline answers and blind judging.
 * A rule leaves the loop at its first failed round, so only rules the baseline keeps passing cost all rounds.
 * A rule the probe writer skipped counts as not absorbed.
 */
export async function checkRulesAgainstBaseline(input: {
  llm: LlmBackend;
  lines: readonly string[];
  signal?: AbortSignal;
  complete?: BaselineCompleter;
}): Promise<RuleBaselineResult[]> {
  const { llm, signal } = input;
  const complete = input.complete ?? completeDirect;
  const rules = input.lines.map((line, index) => ({ id: `r${index + 1}`, line }));
  if (rules.length === 0) return [];
  // 缓存键带上模型和系统提示词：换了模型或改了 CLI 默认行为清单，旧的作答不能拿来用。
  const descriptor = (llm as Partial<LlmBackend>).descriptor;
  const scope = `model:${llm.id}/${descriptor?.provider ?? ""}/${descriptor?.model ?? ""}`;
  const key = (stage: string, prompt: { system: string; user: string }, round?: number) =>
    [stage, scope, ...(round === undefined ? [] : [`round:${round}`]), prompt.system, prompt.user].join("\n");
  const probePrompt = buildTwinRuleProbesPrompt({ rules });
  const probes = (
    await complete(
      "rule_probes",
      llm,
      probePrompt,
      TWIN_RULE_PROBES_JSON_SCHEMA,
      parseTwinRuleProbes,
      signal,
      key("rule_probes", probePrompt),
    )
  ).filter((probe) => rules.some((rule) => rule.id === probe.id));

  const answers = new Map<string, string>();
  let open = [...probes];
  for (let round = 0; round < RULE_BASELINE_ROUNDS && open.length > 0; round += 1) {
    signal?.throwIfAborted();
    // 同一提示词要各采样一轮，缓存键带上轮次，免得几轮被合成一次。
    const answerPrompt = buildTwinRuleBaselinePrompt({ probes: open });
    const answered = await complete(
      "rule_baseline",
      llm,
      answerPrompt,
      TWIN_EVAL_ANSWERS_JSON_SCHEMA,
      parseAnswers,
      signal,
      key("rule_baseline", answerPrompt, round),
    );
    const judgePrompt = buildTwinRuleJudgePrompt({
      items: open.map((probe) => ({ ...probe, answer: answered[probe.id] ?? "" })),
    });
    const verdicts = await complete(
      "rule_judge",
      llm,
      judgePrompt,
      TWIN_EVAL_JUDGE_JSON_SCHEMA,
      parseVerdicts,
      signal,
      key("rule_judge", judgePrompt, round),
    );
    for (const probe of open) answers.set(probe.id, answered[probe.id] ?? "");
    // 没作答的题不算答对，哪怕判分给了 true。
    open = open.filter((probe) => verdicts[probe.id] === true && (answered[probe.id] ?? "").trim() !== "");
  }
  const absorbed = new Set(open.map((probe) => probe.id));
  return rules.map((rule) => {
    const probe = probes.find((item) => item.id === rule.id);
    return {
      line: rule.line,
      absorbed: absorbed.has(rule.id),
      situation: probe?.situation ?? "",
      expect: probe?.expect ?? "",
      answer: answers.get(rule.id) ?? "",
    };
  });
}

/** Cached stage results are stored as JSON, so answers and verdicts stay plain objects rather than Maps. */
function parseAnswers(input: unknown): Record<string, string> {
  return Object.fromEntries(parseTwinAnswers(input));
}

function parseVerdicts(input: unknown): Record<string, boolean> {
  return Object.fromEntries(parseTwinJudge(input));
}
