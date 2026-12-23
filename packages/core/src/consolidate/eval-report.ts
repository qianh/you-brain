import type { ConsolidationPortrait, TwinProbe } from "./steps.js";

/**
 * 一次保真评测的明细：每道题三组的对错、分身答错时的原话，以及针对答错题起草的修正建议。
 * 存在 Drive 的 `eval/last-run.json`，只保留最近一次；数字分身页、提醒详情和 CLI 都读它。
 */
export interface TwinEvalReport {
  day: string;
  current: TwinEvalReportScores;
  heldOut: TwinEvalReportScores | null;
  probes: TwinEvalReportProbe[];
}

export interface TwinEvalReportScores {
  total: number;
  twin: number;
  blank: number;
  generic: number;
}

export interface TwinEvalReportProbe {
  id: string;
  layer: TwinProbe["layer"];
  situation: string;
  expect: string;
  day?: string;
  twin: boolean;
  blank: boolean;
  generic: boolean;
  /** 出题前的分身答对没有；不是留出题时不写。 */
  heldOut?: boolean;
  /** 当前分身答错时它的回答。 */
  answer?: string;
  fix?: TwinEvalFix;
  /** 用户在评测明细里丢掉这题的日期；题已移出题库，下次评测不再出现。 */
  dropped?: string;
}

/**
 * 针对一道答错的题起草的修正。`rule` 是一条通用规则：编码题直接进编码提案待审，
 * 人格题等用户采纳后变成一条分身修正，由每日提炼合入。`drop` 是建议丢掉这道题。
 */
export interface TwinEvalFix {
  /** 起草日期。同一道题持续答错时，过了刷新期才重新起草。 */
  day: string;
  verdict: "rule" | "drop";
  reason: string;
  section?: string;
  action?: "add" | "replace";
  targetLine?: string;
  text?: string;
  /** 编码题转成的提案编号。 */
  proposalId?: string;
  /** 人格题被采纳的日期和生成的修正。 */
  adopted?: string;
  correctionId?: string;
}

/** 同一道题持续答错时，旧的修正建议保留这么多天，到期再重新起草。 */
export const EVAL_FIX_REFRESH_DAYS = 28;

export function parseEvalReport(value: unknown): TwinEvalReport | null {
  if (!isRecord(value) || typeof value.day !== "string") return null;
  const current = parseScores(value.current);
  if (!current || !Array.isArray(value.probes)) return null;
  const probes = value.probes.flatMap((item) => {
    const probe = parseReportProbe(item);
    return probe ? [probe] : [];
  });
  return { day: value.day, current, heldOut: parseScores(value.heldOut), probes };
}

function parseScores(value: unknown): TwinEvalReportScores | null {
  if (!isRecord(value)) return null;
  const numbers = ["total", "twin", "blank", "generic"].map((key) => value[key]);
  if (!numbers.every((item) => typeof item === "number" && Number.isFinite(item))) return null;
  const [total, twin, blank, generic] = numbers as number[];
  return { total: total!, twin: twin!, blank: blank!, generic: generic! };
}

function parseReportProbe(value: unknown): TwinEvalReportProbe | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.situation !== "string" || typeof value.expect !== "string") {
    return null;
  }
  const fix = parseFix(value.fix);
  return {
    id: value.id,
    layer: value.layer === "persona" ? "persona" : "coding",
    situation: value.situation,
    expect: value.expect,
    ...(typeof value.day === "string" ? { day: value.day } : {}),
    twin: value.twin === true,
    blank: value.blank === true,
    generic: value.generic === true,
    ...(typeof value.heldOut === "boolean" ? { heldOut: value.heldOut } : {}),
    ...(typeof value.answer === "string" ? { answer: value.answer } : {}),
    ...(fix ? { fix } : {}),
    ...(typeof value.dropped === "string" ? { dropped: value.dropped } : {}),
  };
}

function parseFix(value: unknown): TwinEvalFix | null {
  if (!isRecord(value) || typeof value.day !== "string" || typeof value.reason !== "string") return null;
  if (value.verdict !== "rule" && value.verdict !== "drop") return null;
  const text = (key: string) => (typeof value[key] === "string" && value[key] !== "" ? { [key]: value[key] } : {});
  return {
    day: value.day,
    verdict: value.verdict,
    reason: value.reason,
    ...text("section"),
    ...(value.action === "add" || value.action === "replace" ? { action: value.action } : {}),
    ...text("targetLine"),
    ...text("text"),
    ...text("proposalId"),
    ...text("adopted"),
    ...text("correctionId"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 人格题的修正建议还能采纳：是一条规则、没被采纳过、题也没被丢掉。 */
export function canAdoptFix(probe: TwinEvalReportProbe): boolean {
  return (
    probe.layer === "persona" &&
    probe.dropped === undefined &&
    probe.fix?.verdict === "rule" &&
    probe.fix.adopted === undefined &&
    (probe.fix.text ?? "") !== ""
  );
}

/** 采纳后写进分身修正的内容：改写已有句子时带上原句，让提炼知道改哪一句。 */
export function fixCorrection(fix: TwinEvalFix): { section: string; text: string } {
  const section = (fix.section ?? "").replace(/^#+\s*/u, "").trim() || "行为签名";
  const body = fix.text ?? "";
  const text =
    fix.action === "replace" && fix.targetLine
      ? `把「${fix.targetLine}」改写为：${body}`
      : body;
  return { section, text };
}

export function markFixAdopted(
  report: TwinEvalReport,
  id: string,
  day: string,
  correctionId: string,
): TwinEvalReport {
  return {
    ...report,
    probes: report.probes.map((probe) =>
      probe.id === id && probe.fix ? { ...probe, fix: { ...probe.fix, adopted: day, correctionId } } : probe,
    ),
  };
}

/**
 * 从题库里丢掉一道正式题：移出 probes.jsonl，记进丢弃列表给出题人当反例，评测明细里标上丢弃日期。
 * 可以重复调用：题已经不在题库里（上次只做了一半）时，只补标明细。题库和明细里都没有时 found 为 false。
 */
export async function dropScoredProbe(input: {
  portrait: ConsolidationPortrait;
  id: string;
  day: string;
  droppedKept: number;
}): Promise<{ found: boolean; report: TwinEvalReport | null }> {
  const { portrait, id } = input;
  const probes = await portrait.probes();
  const probe = probes.find((item) => item.id === id);
  if (probe) {
    if (portrait.droppedProbes && portrait.saveDroppedProbes) {
      const earlier = (await portrait.droppedProbes()).filter((item) => item.id !== id);
      await portrait.saveDroppedProbes([...earlier, probe].slice(-input.droppedKept));
    }
    await portrait.saveProbes(probes.filter((item) => item.id !== id));
  }
  const report = portrait.evalReport ? await portrait.evalReport() : null;
  const listed = report?.probes.some((item) => item.id === id && item.dropped === undefined) ?? false;
  if (!probe && !listed) return { found: false, report };
  if (!report || !listed || !portrait.saveEvalReport) return { found: true, report };
  const next = {
    ...report,
    probes: report.probes.map((item) => (item.id === id ? { ...item, dropped: input.day } : item)),
  };
  await portrait.saveEvalReport(next);
  return { found: true, report: next };
}

/**
 * 明细里记的编码提案号只在那条提案还在待审、而且就是这道题提的时才显示；
 * 提案审完后编号会被新提案复用，留着旧号会指错。
 */
export function withLiveProposals(
  report: TwinEvalReport,
  pending: readonly { id: string; reason: string }[],
): TwinEvalReport {
  return {
    ...report,
    probes: report.probes.map((probe) => {
      const id = probe.fix?.proposalId;
      if (!probe.fix || id === undefined) return probe;
      const live = pending.some((item) => item.id === id && item.reason.startsWith(`评测题 ${probe.id} `));
      if (live) return probe;
      const { proposalId: _, ...fix } = probe.fix;
      return { ...probe, fix };
    }),
  };
}

function scoreText(label: string, scores: TwinEvalReportScores): string {
  const gap = scores.twin - Math.max(scores.blank, scores.generic);
  const verdict = gap > 0 ? `比对照多答对 ${gap} 道` : gap < 0 ? `比对照少答对 ${-gap} 道` : "和对照持平";
  return `${label} ${scores.total} 道：分身 ${scores.twin}，不读分身 ${scores.blank}，通用人设 ${scores.generic}，${verdict}`;
}

/** 评测明细的纯文本：提醒详情和 CLI 共用。只列当前分身答错的题。 */
export function formatEvalReport(report: TwinEvalReport): string {
  const lines = [`评测日期 ${report.day}`, scoreText("全部", report.current)];
  if (report.heldOut) lines.push(scoreText("留出", report.heldOut));
  const failed = report.probes.filter((probe) => !probe.twin && probe.dropped === undefined);
  if (failed.length === 0) {
    lines.push("", "当前分身没有答错的题。");
    return lines.join("\n");
  }
  lines.push("", `答错 ${failed.length} 道：`);
  for (const probe of failed) {
    lines.push(
      "",
      `${probe.id}（${probe.layer === "coding" ? "编码" : "人格"}${probe.day ? `，${probe.day} 出题` : ""}）`,
      `情境：${probe.situation}`,
      `你的反应：${probe.expect}`,
      `分身的回答：${probe.answer?.trim() || "（没有记录）"}`,
    );
    const fix = probe.fix;
    if (!fix) continue;
    if (fix.verdict === "drop") {
      lines.push(`建议丢掉这题：${fix.reason}`);
      continue;
    }
    const where = fix.section ? `「${fix.section.replace(/^#+\s*/u, "")}」` : "";
    const status = fix.proposalId
      ? `，已转为编码提案 ${fix.proposalId}，待审`
      : fix.adopted
        ? `，${fix.adopted} 已采纳`
        : probe.layer === "persona"
          ? "，可在数字分身页采纳"
          : "";
    lines.push(`修正建议${where}${status}：${fix.text ?? ""}`, `理由：${fix.reason}`);
  }
  return lines.join("\n");
}
