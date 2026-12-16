import { compareText } from "../topics/order.js";
import type { ConclusionState, TopicBook } from "../topics/types.js";
import { localDateKey, localParts } from "./time.js";

export const MAX_DIGEST_CONCLUSIONS = 60;

interface DigestDay {
  book: TopicBook;
  day: string;
  offsetMinutes: number;
  sourceSessionUpdatedAt: Readonly<Record<string, string>>;
  asOf: number;
}

export function occurrenceTime(
  item: { occurredAt?: string; sessionKey: string; ts: string },
  sourceSessionUpdatedAt: Readonly<Record<string, string>>,
  offsetMinutes: number,
): number {
  if (item.occurredAt !== undefined) return Date.parse(item.occurredAt);
  const activityMs = Date.parse(sourceSessionUpdatedAt[item.sessionKey] ?? "");
  const eventMs = Date.parse(item.ts);
  if (!Number.isFinite(activityMs) || !Number.isFinite(eventMs)) return Number.NaN;
  const eventDay = localDateKey(localParts(eventMs, offsetMinutes));
  const activityDay = localDateKey(localParts(activityMs, offsetMinutes));
  return activityMs <= eventMs || activityDay === eventDay ? activityMs : Number.NaN;
}

function sourceTime(
  item: { occurredAt?: string; sessionKey: string; ts: string },
  input: DigestDay,
): number {
  return occurrenceTime(item, input.sourceSessionUpdatedAt, input.offsetMinutes);
}

function onDay(ms: number, input: DigestDay): boolean {
  return Number.isFinite(ms) && localDateKey(localParts(ms, input.offsetMinutes)) === input.day;
}

export function digestConclusions(input: DigestDay) {
  return input.book.conclusions
    .flatMap((item) => {
      const ms = sourceTime(item, input);
      return Date.parse(item.ts) <= input.asOf && onDay(ms, input) ? [{ item, ms }] : [];
    })
    .sort((left, right) => right.ms - left.ms || compareText(left.item.conclusionId, right.item.conclusionId))
    .map(({ item }) => item);
}

/** 像拍板的说法：结论里出现这些词，多半是定下了做法。 */
const DECISION_WORDS = /拍板|决定|确定|统一|改为|改用|改成|不再|一律|只取|只用|定为|采用/u;
/** 像过程汇报的说法：测试、提交、部署这类进度，早报里不优先展示。 */
const PROGRESS_WORDS = /测试|通过|推送|提交|审查|部署|复测|验证|签名|安装|重启|工作区|origin\/|\b[0-9a-f]{7,}\b/u;

function decisionScore(text: string): number {
  return (DECISION_WORDS.test(text) ? 1 : 0) - (PROGRESS_WORDS.test(text) ? 1 : 0);
}

/**
 * 早报「昨天定下的」：昨天有结论的话题按结论数从多到少取前 `limit` 个，
 * 每个话题挑一条最像拍板的结论（同分取最新）。`conclusions` 须按 `digestConclusions` 的新到旧排好。
 */
export function digestHighlights(conclusions: readonly ConclusionState[], limit: number) {
  const byTopic = new Map<string, ConclusionState[]>();
  for (const item of conclusions) {
    const list = byTopic.get(item.topicId);
    if (list) list.push(item);
    else byTopic.set(item.topicId, [item]);
  }
  // Map 保留首次出现顺序，即各话题最新结论的先后；sort 稳定，同数量时最近活动的在前。
  return [...byTopic.values()]
    .sort((left, right) => right.length - left.length)
    .slice(0, limit)
    .map((list) => {
      let pick = list[0]!;
      let best = decisionScore(pick.text);
      for (const item of list.slice(1)) {
        const score = decisionScore(item.text);
        if (score > best) {
          pick = item;
          best = score;
        }
      }
      return { topicId: pick.topicId, conclusionId: pick.conclusionId, text: pick.text };
    });
}

export function hasUndatedDigestItems(input: DigestDay): boolean {
  const unknown = (item: { occurredAt?: string; sessionKey: string; ts: string }) => {
    const emitted = Date.parse(item.ts);
    return Number.isFinite(emitted) && emitted <= input.asOf &&
      localDateKey(localParts(emitted, input.offsetMinutes)) >= input.day &&
      !Number.isFinite(sourceTime(item, input));
  };
  return input.book.conclusions.some(unknown) || input.book.todos.some((todo) => todo.status === "open" && unknown(todo));
}

export function digestTodos(input: DigestDay) {
  return input.book.todos
    .flatMap((todo) => {
      if (todo.status !== "open" || !(Date.parse(todo.ts) <= input.asOf)) return [];
      const ms = sourceTime(todo, input);
      return onDay(ms, input) ? [{ todo, ms }] : [];
    })
    .sort((left, right) => right.ms - left.ms || compareText(left.todo.todoId, right.todo.todoId));
}

/**
 * 早报「今日接续」：从昨天新增、仍开着的待办里挑最多 `limit` 件具体事项。
 * 先每个话题取最新的一件（按话题最近活动排序），不够再按时间补。
 */
export function digestFollowUps(input: DigestDay, limit: number) {
  const todos = digestTodos(input).filter(({ todo }) => todo.text.trim() !== "");
  const picked: typeof todos = [];
  const topics = new Set<string>();
  for (const entry of todos) {
    if (picked.length >= limit) break;
    if (topics.has(entry.todo.topicId)) continue;
    topics.add(entry.todo.topicId);
    picked.push(entry);
  }
  for (const entry of todos) {
    if (picked.length >= limit) break;
    if (!picked.includes(entry)) picked.push(entry);
  }
  return picked.map(({ todo }) => ({ todoId: todo.todoId, topicId: todo.topicId, text: todo.text }));
}
