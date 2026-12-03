import { compareText } from "../topics/order.js";
import type { TopicBook } from "../topics/types.js";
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
