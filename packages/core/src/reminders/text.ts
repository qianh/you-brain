const LINE = 80;
const TOTAL = 200;

export function textLength(value: string): number {
  return Array.from(value).length;
}

export function clipText(value: string, max: number): string {
  const chars = Array.from(value.replace(/[\r\n]+/gu, " ").trim());
  if (chars.length <= max) return chars.join("");
  if (max <= 1) return "…";
  return `${chars.slice(0, max - 1).join("")}…`;
}

/** Keep every line within 80 characters and the whole note within 200 (or `total`). */
export function boundReminder(lines: readonly string[], total = TOTAL): string {
  const clipped = lines.map((line) => clipText(line, LINE)).filter((line) => line.length > 0);
  const kept: string[] = [];
  let used = 0;
  for (const line of clipped) {
    const length = textLength(line);
    const next = kept.length === 0 ? length : used + 1 + length;
    if (kept.length > 0 && next > total) break;
    kept.push(length > total ? clipText(line, total) : line);
    used = kept.length === 1 ? textLength(kept[0] ?? "") : next;
  }
  return kept.join("\n");
}

export function staleText(name: string, openTodos: number): string {
  return boundReminder([
    `「${clipText(displayName(name), 24)}」已 7 天没有新进展，还有 ${openTodos} 件待办未完成。`,
  ]);
}

export function historyText(name: string, openTodos: number): string {
  return boundReminder([
    `「${clipText(displayName(name), 24)}」还有 ${openTodos} 件待办未完成，本周可以看一下。`,
  ]);
}

/** 旧版早报的待办计数行，只用来识别以前发出的早报。 */
export const DIGEST_TODO_PREFIX = "昨日新增待办 ";
/** 旧版早报的接续话题行：「今日接续：A、B。」 */
export const DIGEST_FOLLOW_PREFIX = "今日接续：";
/** 现在的早报：这一行单独成行，下面每行一件具体待办「1. …」。 */
export const DIGEST_FOLLOW_HEADER = "今日接续：";
export const DIGEST_NO_FOLLOW = "没有需要接续的昨日待办。";
export const DIGEST_INCOMPLETE = "数据不完整：部分会话尚未提炼或无法确认发生日期。";
/** 「今日接续」之后的一段：这一行单独成行，下面每行「· 话题名：结论」。 */
export const DIGEST_DECIDED_HEADER = "昨天定下的：";
/** 现在的早报里昨天没有结论；和旧句式「昨日没有新结论。」区分开。 */
export const DIGEST_NO_DECIDED = "昨天没有新结论。";
/** 每件接续事项在正文里最多保留的字数。 */
const DIGEST_FOLLOW_CHARS = 44;
/** 「· 话题名：结论」一行的字数上限，话题名最多占 12 个字。 */
const DIGEST_DECIDED_CHARS = 60;
const DIGEST_TOPIC_CHARS = 12;
/** 三件接续加五个话题的结论都放得下。 */
const DIGEST_TOTAL = 480;

export function hasLegacyDigestWarning(text: string): boolean {
  return text.endsWith(`\n${DIGEST_INCOMPLETE}`);
}

export function digestText(input: {
  highlights: ReadonlyArray<{ topic: string; text: string }>;
  followUps: readonly string[];
}): string {
  const followLines =
    input.followUps.length === 0
      ? [DIGEST_NO_FOLLOW]
      : [DIGEST_FOLLOW_HEADER, ...input.followUps.map((text, index) => `${index + 1}. ${clipText(text, DIGEST_FOLLOW_CHARS)}`)];
  const decidedLines =
    input.highlights.length === 0
      ? [DIGEST_NO_DECIDED]
      : [
          DIGEST_DECIDED_HEADER,
          ...input.highlights.map(({ topic, text }) => {
            // 话题名里的「：」换成空格，客户端按第一个「：」切开话题名和结论。
            const name = clipText(displayName(topic).replaceAll("：", " "), DIGEST_TOPIC_CHARS);
            return `· ${name}：${clipText(text, DIGEST_DECIDED_CHARS - textLength(name) - 3)}`;
          }),
        ];
  return boundReminder([...followLines, ...decidedLines], DIGEST_TOTAL);
}

export function weeklyText(input: {
  activeCount: number;
  conclusionCount: number;
  staleNames: readonly string[];
  /** Archived topics worth another look: still has open todos and touched recently. */
  followUps: ReadonlyArray<{ name: string; openTodos: number }>;
  /** Topics with open todos that have gone quiet for longer than the follow-up window. */
  olderCount: number;
  mergeSuggestions?: readonly { fromName: string; intoName: string; reason: string }[];
}): string {
  const followUpLine =
    input.followUps.length === 0
      ? "没有需要回头跟进的话题。"
      : `可以回头看一下：${input.followUps
          .map((item) => `${clipText(displayName(item.name), 16)}（${item.openTodos} 项待办）`)
          .join("、")}。`;
  const olderLine =
    input.olderCount > 0 ? `另有 ${input.olderCount} 个较早话题还有未完成待办，在话题册历史区。` : null;
  const lines = [
    `本周活跃话题 ${input.activeCount} 个。`,
    `新增结论 ${input.conclusionCount} 条。`,
    `停滞话题：${nameList(input.staleNames)}。`,
    followUpLine,
    ...(olderLine === null ? [] : [olderLine]),
  ];
  for (const item of (input.mergeSuggestions ?? []).slice(0, 3)) {
    lines.push(`${item.fromName} 与 ${item.intoName} 看起来是同一件事（${item.reason}）。`);
  }
  return boundReminder(lines);
}

function nameList(names: readonly string[]): string {
  if (names.length === 0) return "无";
  return names.map((name) => clipText(displayName(name), 12)).join("、");
}

function displayName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length === 0 ? "未命名话题" : trimmed;
}
