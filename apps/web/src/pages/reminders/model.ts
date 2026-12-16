import type { TaskCreateInput } from "@you-brain/core/tasks/types.js";

export const SNOOZE_DAYS = {
  tomorrow: 1,
  threeDays: 3,
  nextWeek: 7,
} as const;

export type SnoozeChoice = keyof typeof SNOOZE_DAYS;

export type ReminderActionName = "reactivate" | "done" | "snooze" | "mute" | "ignore";

const SNOOZE_HOUR = 9;

export function isDigestReminder(reminder: { kind: string; topicId: string | null }): boolean {
  return (
    reminder.topicId === null ||
    reminder.kind === "morning_digest" ||
    reminder.kind === "weekly_review"
  );
}

/** A reminder raised because the user was talking about its topic, loud or quiet. */
export function isRecallReminder(reminder: { kind: string }): boolean {
  return reminder.kind === "recall" || reminder.kind === "recall_quiet";
}

export function reminderFirstLine(text: string): { line: string; more: boolean } {
  const normalized = text.replaceAll("\r\n", "\n");
  const index = normalized.indexOf("\n");
  if (index < 0) return { line: normalized, more: false };
  return { line: normalized.slice(0, index), more: true };
}

/**
 * 晨间摘要正文是 core 按固定句式拼的(packages/core/src/reminders/text.ts digestText)。
 * 现在的早报先在「今日接续：」下逐行列出具体待办(items),再在「昨天定下的：」下每个话题一行
 * 「· 话题名：结论」(decided),不再给结论数。
 * 旧早报第一行是「昨日结论 N 条：…」,卡片只取结论数;更早的还带待办数(todos)和话题名。
 * 句式认不出(旧格式或改过文案)时返回 null,卡片退回原文显示。
 */
export interface DigestSummary {
  /** 旧早报的结论数;现在的早报是 decided 的条数,只用来判断有没有结论可看。 */
  conclusions: number;
  /** 现在的早报:昨天各话题定下的结论,按正文顺序。 */
  decided?: Array<{ topic: string; text: string }>;
  /** 旧早报的待办数;现在的早报不再给数字。 */
  todos?: number;
  /** 旧早报:话题名;items 为 true 时是具体待办,顺序与 digestFollowUpTopicIds 一致。 */
  suggestions: string[];
  items?: true;
  recent?: true;
  note?: string;
}

export function parseDigest(text: string): DigestSummary | null {
  let conclusions: number | undefined;
  let todos: number | undefined;
  let suggestions: string[] = [];
  let items = false;
  let recent = false;
  let note: string | undefined;
  let decided: DigestSummary["decided"];
  let decidedHeader = false;
  // 正在读哪一段的列表行:「今日接续：」下的编号行,或「昨天定下的：」下的「· 」行。
  let listing: "items" | "decided" | null = null;
  for (const raw of text.replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (line === "昨天定下的：" && conclusions === undefined && decided === undefined) {
      decided = [];
      decidedHeader = true;
      listing = "decided";
      continue;
    }
    if (line === "昨天没有新结论。" && conclusions === undefined && decided === undefined) {
      decided = [];
      listing = null;
      continue;
    }
    if (listing === "decided") {
      const body = line.startsWith("· ") ? line.slice(2).trim() : "";
      const cut = body.indexOf("：");
      if (cut <= 0 || cut === body.length - 1) return null;
      decided?.push({ topic: body.slice(0, cut).trim(), text: body.slice(cut + 1).trim() });
      continue;
    }
    const many = /^昨日结论 (\d+) 条：/u.exec(line);
    const todo = /^未完成待办 (\d+) 件。$/u.exec(line);
    const recentTodo = /^昨日新增待办 (\d+) 件未完成。$/u.exec(line);
    const item = listing === "items" ? /^\d+\. (.+)$/u.exec(line) : null;
    if (item) suggestions.push(item[1]!.trim());
    else if (line === "昨日没有新结论。") conclusions = 0;
    else if (many) conclusions = Number(many[1]);
    else if (line.startsWith("昨日结论：")) conclusions = 1;
    else if (line === "没有未完成的待办。") todos = 0;
    else if (todo) todos = Number(todo[1]);
    else if (recentTodo) {
      todos = Number(recentTodo[1]);
      recent = true;
    } else if (line === "今日接续：" && todos === undefined) {
      items = true;
      listing = "items";
      recent = true;
      suggestions = [];
    } else if (line === "今天没有特别建议跟进的话题。" || line === "没有需要接续的昨日待办。") {
      suggestions = [];
      if (todos === undefined) recent = true;
    }
    else if (line.startsWith("建议跟进：")) suggestions = splitNames(line.slice("建议跟进：".length));
    else if (line.startsWith("今日接续：")) suggestions = splitNames(line.slice("今日接续：".length));
    else if (line.startsWith("数据不完整：")) note = line;
    else return null;
  }
  if (decided !== undefined) {
    // 现在的早报:没有结论数行,必须有今日接续段(列表或「没有需要接续」),列表段不能是空的。
    if (conclusions !== undefined || todos !== undefined || !recent) return null;
    if (items !== (suggestions.length > 0) || (decidedHeader && decided.length === 0)) return null;
    conclusions = decided.length;
  }
  if (conclusions === undefined) return null;
  // 旧早报必有待办数;没有待办数的只能是现在的「今日接续」句式。
  if (todos === undefined && !recent) return null;
  return {
    conclusions,
    ...(decided === undefined ? {} : { decided }),
    ...(todos === undefined ? {} : { todos }),
    suggestions,
    ...(items ? { items: true } : {}),
    ...(recent ? { recent: true } : {}),
    ...(note ? { note } : {}),
  };
}

/** 详情接口返回的结论全文(packages/core/src/reminders/detail.ts),拆成列表项。 */
export interface DigestDetail {
  conclusions: Array<{ text: string; topic: string | null }>;
  note: string | null;
  suggestions: string[];
}

export function parseDigestDetail(detail: string): DigestDetail | null {
  const conclusions: DigestDetail["conclusions"] = [];
  const suggestions: string[] = [];
  let note: string | null = null;
  for (const raw of detail.replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (line === "" || line === "建议跟进" || line === "今日接续" || line === "昨日没有新结论。" || /^昨日结论（\d+ 条）$/u.test(line)) continue;
    const item = /^\d+\. (.*)$/u.exec(line);
    if (item) {
      const body = item[1] ?? "";
      const cut = body.lastIndexOf("  —— ");
      conclusions.push(
        cut < 0 ? { text: body, topic: null } : { text: body.slice(0, cut).trim(), topic: body.slice(cut + 5).trim() || null },
      );
    } else if (line.startsWith("· ")) suggestions.push(line.slice(2).trim());
    else if (line.startsWith("……")) note = line.slice(2).trim();
    else return null;
  }
  return { conclusions, note, suggestions };
}

type DigestTopic = { topicId: string; name: string };

/**
 * 「昨天定下的」各行对应的话题:优先用早报存下的话题编号(按位置),
 * 没有编号的旧数据按名字找(正文里话题名的「：」换成了空格,被截短的以「…」结尾)。
 */
export function digestDecidedLinks(
  decided: ReadonlyArray<{ topic: string; text: string }>,
  topicIds: readonly string[] | undefined,
  topics: readonly DigestTopic[],
): Array<{ topic: string; text: string; topicId: string | null }> {
  const known = new Set(topics.map((topic) => topic.topicId));
  const byName = topics.map((topic) => ({ ...topic, name: topic.name.trim().replaceAll("：", " ") }));
  return decided.map((item, index) => {
    if (topicIds !== undefined && topicIds.length === decided.length) {
      const id = topicIds[index];
      return { ...item, topicId: id !== undefined && known.has(id) ? id : null };
    }
    return { ...item, topicId: digestTopicLinks([item.topic], undefined, byName)[0]?.topicId ?? null };
  });
}

export function digestTopicLinks(
  suggestions: readonly string[],
  topicIds: readonly string[] | undefined,
  topics: readonly DigestTopic[],
  items = false,
): Array<{ name: string; topicId: string | null }> {
  if (items) {
    // 具体待办:文字保留原样,按位置对上所在话题。
    const known = new Set(topics.map((topic) => topic.topicId));
    return suggestions.map((name, index) => {
      const topicId = topicIds?.[index];
      return { name, topicId: topicId !== undefined && known.has(topicId) ? topicId : null };
    });
  }
  if (topicIds !== undefined) {
    const byId = new Map(topics.map((topic) => [topic.topicId, topic]));
    const resolved = topicIds.map((id) => byId.get(id));
    if (resolved.every((topic) => topic !== undefined)) return resolved;
    return suggestions.map((name) => ({ name, topicId: null }));
  }
  return suggestions.map((name) => {
    const prefix = name.endsWith("…") ? name.slice(0, -1).trimEnd() : "";
    const matches = topics.filter((topic) => {
      const candidate = topic.name.trim();
      return candidate === name || (prefix !== "" && candidate.startsWith(prefix));
    });
    const match = matches.length === 1 ? matches[0] : undefined;
    return match ?? { name, topicId: null };
  });
}

function splitNames(value: string): string[] {
  return value
    .replace(/。$/u, "")
    .split("、")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

export function reminderFailureMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return fallback;
}

/** Local calendar date `days` ahead, at 09:00 in `timeZone`. */
export function snoozeUntil(now: Date, timeZone: string, days: number): string {
  const offset = zoneOffsetMinutes(timeZone, now);
  const local = new Date(now.getTime() + offset * 60_000);
  const wall = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() + days,
    SNOOZE_HOUR,
    0,
    0,
  );
  let instant = wall - offset * 60_000;
  const shifted = zoneOffsetMinutes(timeZone, new Date(instant));
  if (shifted !== offset) instant = wall - shifted * 60_000;
  return new Date(instant).toISOString();
}

export function snoozeChoiceUntil(now: Date, timeZone: string, choice: SnoozeChoice): string {
  return snoozeUntil(now, timeZone, SNOOZE_DAYS[choice]);
}

const TODO_TITLE_MAX = 180;

/**
 * Converts a reminder (plus optional user note) into a follow-up `/todos` item.
 * `projectId` defaults to `null` so it records for follow-up without auto-dispatching T3.
 */
export function reminderToTaskInput(
  reminder: { text: string; topicName?: string | null },
  note?: string,
): TaskCreateInput {
  const fullText = reminder.text.trim();
  const lines = fullText
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const headline = (lines[0] ?? fullText).replace(/\s+/gu, " ").trim() || "记忆提醒跟进";
  const topic = reminder.topicName?.trim() ?? "";
  const rawTitle = topic && !headline.includes(topic) ? `[${topic}] ${headline}` : headline;
  const title = rawTitle.length <= TODO_TITLE_MAX ? rawTitle : `${rawTitle.slice(0, TODO_TITLE_MAX - 1)}…`;

  const descParts: string[] = [];
  if (lines.length > 1 || rawTitle.length > TODO_TITLE_MAX) {
    descParts.push(fullText);
  }
  const cleanNote = note?.trim() ?? "";
  if (cleanNote !== "") {
    descParts.push(`备注：${cleanNote}`);
  }
  descParts.push(topic ? `来源：记忆提醒 · 话题「${topic}」` : "来源：记忆提醒");

  return {
    title,
    description: descParts.join("\n\n").slice(0, 20_000),
    projectId: null,
    priority: 2,
  };
}

function zoneOffsetMinutes(timeZone: string, now: Date): number {
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(now);
    const bag = new Map<string, string>();
    for (const part of formatted) {
      if (part.type !== "literal") bag.set(part.type, part.value);
    }
    let hour = bag.get("hour") ?? "00";
    if (hour === "24") hour = "00";
    const asUtc = Date.UTC(
      Number(bag.get("year")),
      Number(bag.get("month")) - 1,
      Number(bag.get("day")),
      Number(hour),
      Number(bag.get("minute")),
      Number(bag.get("second")),
    );
    if (!Number.isFinite(asUtc)) return 0;
    return Math.round((asUtc - now.getTime()) / 60_000);
  } catch {
    return 0;
  }
}
