import { z } from "zod";

import { NEXT_STEP_MAX, REASON_MAX, SUMMARY_MAX, collapseText, textUnits } from "./text.js";
import type { TwinEdit, VersionBump } from "./twin.js";

const RewriteSchema = z.object({
  summary: z.string(),
  nextStep: z.string(),
});

const PairSchema = z.object({
  fromTopicId: z.string(),
  intoTopicId: z.string(),
  reason: z.string(),
});

const MergeSchema = z.object({
  pairs: z.array(PairSchema),
});

const ClaimsSchema = z.object({
  claims: z.array(
    z.object({
      layer: z.enum(["persona", "coding", "project"]),
      project: z.string(),
      repo: z.string().optional(),
      confidence: z.enum(["high", "low"]),
      text: z.string(),
    }),
  ),
});

const EditsSchema = z.object({
  bump: z.enum(["patch", "minor", "major"]),
  changelog: z.array(z.string()),
  edits: z.array(
    z.object({
      layer: z.enum(["full", "coding", "projects"]),
      heading: z.string(),
      text: z.string(),
    }),
  ),
});

const ProjectMergePlanSchema = z.object({
  merges: z.array(z.object({ into: z.string(), from: z.array(z.string()), aliases: z.array(z.string()) })),
});

export interface ProjectMergePlanItem {
  into: string;
  from: string[];
  aliases: string[];
}

export function parseProjectMergePlan(input: unknown): ProjectMergePlanItem[] {
  return ProjectMergePlanSchema.parse(input).merges.map((item) => ({
    into: item.into.trim(),
    from: item.from.map((name) => name.trim()).filter((name) => name !== ""),
    aliases: item.aliases.map((name) => name.trim()).filter((name) => name !== ""),
  }));
}

const CodingProposalsSchema = z.object({
  proposals: z.array(
    z.object({
      section: z.enum(["## 行为与范围", "## 安全与授权", "## 验证与交付", "## 并行与指令优先级"]),
      action: z.enum(["add", "replace"]),
      targetLine: z.string().optional(),
      proposedLine: z.string(),
      reason: z.string(),
    }),
  ),
});

const TodoReviewSchema = z.object({
  items: z.array(
    z.object({
      todoId: z.string(),
      verdict: z.enum(["keep", "done", "dropped"]),
      quote: z.string(),
    }),
  ),
});

const ProbesSchema = z.object({
  probes: z.array(
    z.object({
      layer: z.enum(["persona", "coding"]),
      situation: z.string(),
      expect: z.string(),
    }),
  ),
});

const RuleProbesSchema = z.object({
  probes: z.array(z.object({ id: z.string(), situation: z.string(), expect: z.string() })),
});

const EvalFixesSchema = z.object({
  fixes: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(["rule", "drop"]),
      section: z.string().optional(),
      action: z.enum(["add", "replace"]).optional(),
      targetLine: z.string().optional(),
      text: z.string().optional(),
      reason: z.string(),
    }),
  ),
});
const AnswersSchema = z.object({
  answers: z.array(z.object({ id: z.string(), answer: z.string() })),
});

const JudgeSchema = z.object({
  results: z.array(z.object({ id: z.string(), pass: z.boolean() })),
});

const MonthlySchema = z.object({
  notes: z.array(z.string().min(1)).max(12),
});

export interface TopicRewrite {
  summary: string;
  nextStep: string;
}

export interface MergePair {
  fromTopicId: string;
  intoTopicId: string;
  reason: string;
}

export interface TwinClaim {
  layer: "persona" | "coding" | "project";
  project: string;
  repo?: string;
  confidence: "high" | "low";
  text: string;
}

export interface TwinEditsUpdate {
  bump: VersionBump;
  changelog: string[];
  edits: TwinEdit[];
}

export interface CodingProposalDraft {
  section: "## 行为与范围" | "## 安全与授权" | "## 验证与交付" | "## 并行与指令优先级";
  action: "add" | "replace";
  targetLine?: string;
  proposedLine: string;
  reason: string;
}

export interface TodoReviewItem {
  todoId: string;
  verdict: "keep" | "done" | "dropped";
  quote: string;
}

export interface TwinProbeDraft {
  layer: "persona" | "coding";
  situation: string;
  expect: string;
}

/** 两个项目可以有同一句验收条件，后一个分片也可能明确确认先前的候选。 */
export function extractedClaimKey(claim: TwinClaim): string {
  return claim.layer === "project"
    ? JSON.stringify([claim.layer, claim.project, claim.repo, claim.confidence, claim.text])
    : claim.text;
}

/** Blank claims drop; a project claim without a project name drops too. */
export function parseTwinClaims(input: unknown): TwinClaim[] {
  const parsed = ClaimsSchema.parse(input);
  const seen = new Set<string>();
  const claims: TwinClaim[] = [];
  for (const claim of parsed.claims) {
    const text = collapseText(claim.text);
    const project = claim.layer === "project" ? collapseText(claim.project) : "";
    const repo =
      claim.layer === "project" && typeof claim.repo === "string"
        ? collapseText(claim.repo).replace(/[/\\]/gu, "")
        : "";
    if (text === "" || (claim.layer === "project" && project === "")) continue;
    const normalized = {
      layer: claim.layer,
      project,
      ...(repo !== "" ? { repo } : {}),
      confidence: claim.confidence,
      text,
    };
    const key = extractedClaimKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    claims.push(normalized);
  }
  return claims;
}

/** Section text stays verbatim: structure and whitespace are part of the document. */
export function parseTwinEdits(input: unknown): TwinEditsUpdate {
  const parsed = EditsSchema.parse(input);
  const edits: TwinEdit[] = [];
  for (const edit of parsed.edits) {
    const heading = edit.heading.trim();
    if (heading === "") throw new Error("edits 里有空的 heading");
    edits.push({ layer: edit.layer, heading, text: edit.text });
  }
  return {
    bump: parsed.bump,
    changelog: parsed.changelog.map((line) => line.trim().replace(/\s+/gu, " ")).filter((line) => line !== ""),
    edits,
  };
}

export function parseTwinCodingProposals(input: unknown): CodingProposalDraft[] {
  const parsed = CodingProposalsSchema.parse(input);
  const seen = new Set<string>();
  const out: CodingProposalDraft[] = [];
  for (const item of parsed.proposals) {
    const proposedLine = collapseText(item.proposedLine);
    const reason = collapseText(item.reason);
    const targetLine = item.targetLine ? collapseText(item.targetLine) : "";
    if (proposedLine === "" || reason === "") continue;
    if (seen.has(proposedLine)) continue;
    seen.add(proposedLine);
    out.push({
      section: item.section,
      action: item.action,
      ...(targetLine !== "" ? { targetLine } : {}),
      proposedLine,
      reason,
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function parseTodoReview(input: unknown): TodoReviewItem[] {
  return TodoReviewSchema.parse(input).items.map((item) => ({
    todoId: item.todoId.trim(),
    verdict: item.verdict,
    quote: collapseText(item.quote),
  }));
}

export function parseTwinProbes(input: unknown): TwinProbeDraft[] {
  return ProbesSchema.parse(input)
    .probes.map((probe) => ({
      layer: probe.layer,
      situation: collapseText(probe.situation),
      expect: collapseText(probe.expect),
    }))
    .filter((probe) => probe.situation !== "" && probe.expect !== "");
}

export interface TwinRuleProbeDraft {
  id: string;
  situation: string;
  expect: string;
}

/** Probes without text are dropped; the same rule keeps its first probe. */
export function parseTwinRuleProbes(input: unknown): TwinRuleProbeDraft[] {
  const seen = new Set<string>();
  const out: TwinRuleProbeDraft[] = [];
  for (const item of RuleProbesSchema.parse(input).probes) {
    const id = item.id.trim();
    const situation = collapseText(item.situation);
    const expect = collapseText(item.expect);
    if (id === "" || situation === "" || expect === "" || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, situation, expect });
  }
  return out;
}

export interface TwinEvalFixDraft {
  id: string;
  verdict: "rule" | "drop";
  section?: string;
  action?: "add" | "replace";
  targetLine?: string;
  text?: string;
  reason: string;
}

/** A rule without text, or with no reason, is dropped; the same probe keeps its first fix. */
export function parseTwinEvalFixes(input: unknown): TwinEvalFixDraft[] {
  const seen = new Set<string>();
  const out: TwinEvalFixDraft[] = [];
  for (const item of EvalFixesSchema.parse(input).fixes) {
    const id = item.id.trim();
    const reason = collapseText(item.reason);
    const text = collapseText(item.text ?? "");
    const section = collapseText(item.section ?? "");
    const targetLine = collapseText(item.targetLine ?? "");
    if (id === "" || reason === "" || seen.has(id)) continue;
    if (item.verdict === "rule" && (text === "" || section === "")) continue;
    seen.add(id);
    out.push({
      id,
      verdict: item.verdict,
      reason,
      ...(item.verdict === "rule"
        ? {
            section,
            text,
            action: item.action === "replace" && targetLine !== "" ? "replace" : "add",
            ...(item.action === "replace" && targetLine !== "" ? { targetLine } : {}),
          }
        : {}),
    });
  }
  return out;
}
export function parseTwinAnswers(input: unknown): Map<string, string> {
  const answers = new Map<string, string>();
  for (const item of AnswersSchema.parse(input).answers) answers.set(item.id.trim(), item.answer);
  return answers;
}

export function parseTwinJudge(input: unknown): Map<string, boolean> {
  const results = new Map<string, boolean>();
  for (const item of JudgeSchema.parse(input).results) results.set(item.id.trim(), item.pass);
  return results;
}

/** Trimmed, non-empty notes, at most six. */
export function parseTwinMonthly(input: unknown): string[] {
  const notes = MonthlySchema.parse(input).notes
    .map((note) => note.trim())
    .filter((note) => note !== "");
  return notes.slice(0, 6);
}

export function parseTopicRewrite(input: unknown): TopicRewrite {
  const parsed = RewriteSchema.parse(input);
  const summary = collapseText(parsed.summary);
  const nextStep = collapseText(parsed.nextStep);
  if (summary === "") throw new Error("概要为空");
  if (textUnits(summary) > SUMMARY_MAX) throw new Error("概要超过 200 字");
  if (textUnits(nextStep) > NEXT_STEP_MAX) throw new Error("下一步超过 80 字");
  return { summary, nextStep };
}

/** Drop illegal pairs and keep at most 5. An unusable list becomes empty. */
export function normalizeMergePairs(
  input: unknown,
  allowedIds: ReadonlySet<string>,
): MergePair[] {
  const parsed = MergeSchema.parse(input);
  const seen = new Set<string>();
  const pairs: MergePair[] = [];
  for (const pair of parsed.pairs) {
    const fromTopicId = pair.fromTopicId.trim();
    const intoTopicId = pair.intoTopicId.trim();
    const reason = collapseText(pair.reason);
    if (!allowedIds.has(fromTopicId) || !allowedIds.has(intoTopicId)) continue;
    if (fromTopicId === intoTopicId) continue;
    if (reason === "" || textUnits(reason) > REASON_MAX) continue;
    const forward = `${fromTopicId}\0${intoTopicId}`;
    const reverse = `${intoTopicId}\0${fromTopicId}`;
    if (seen.has(forward) || seen.has(reverse)) continue;
    seen.add(forward);
    pairs.push({ fromTopicId, intoTopicId, reason });
    if (pairs.length >= 5) break;
  }
  return pairs;
}
