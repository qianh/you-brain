import type { MemoryItemView, MemoryStatus } from "../memory/fold.js";
import type { ConclusionRecord, TodoRecord, TopicRecord } from "../store/types.js";

/**
 * Keyword search over what refining wrote down: conclusions, todos and topics.
 *
 * The session index only holds transcripts, so a decision made months ago is found only
 * if its original wording comes up again. These records are short and few (about 13k on
 * a heavy user's machine), so a BM25 index is built in memory from the store's tables and
 * nothing is written to disk: the MCP process can use it without becoming a writer.
 * Each record is indexed together with its topic's name and aliases, so "法务" finds a
 * conclusion that only says "比对报告改用左右对照" (the contextual-retrieval idea,
 * without a model call).
 */

export type MemoryDocKind = "conclusion" | "todo" | "topic" | "memory";

export interface MemoryDoc {
  kind: MemoryDocKind;
  /** conclusionId, todoId, topicId or memoryId. */
  id: string;
  topicId: string;
  topicName: string;
  text: string;
  /** When it was written; null for a topic without a date. */
  ts: string | null;
  /** The session it came from; null for a topic. */
  sessionKey: string | null;
  /** Todo status, or the topic's status. Absent for conclusions. */
  status?: string;
  /** For conclusions and memory items: whether it still holds (memory/fold.ts). */
  memoryStatus?: MemoryStatus;
  /** For memory items: decision, fact, lesson and so on. */
  memoryKind?: string;
  /** The item that replaced this one, when superseded. */
  supersededBy?: string;
}

export interface MemoryHit extends MemoryDoc {
  score: number;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const hanRun = /\p{Script=Han}+/gu;
const word = /[\p{L}\p{N}_]+/gu;

/**
 * Han text becomes overlapping character pairs (a lone character stays as itself);
 * other scripts become lower-cased words of two or more characters.
 */
export function memoryTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(hanRun)) {
    const run = [...match[0]];
    if (run.length === 1) tokens.push(run[0] as string);
    for (let index = 0; index + 1 < run.length; index += 1) tokens.push(`${run[index]}${run[index + 1]}`);
  }
  const latin = text.replace(hanRun, " ");
  for (const match of latin.matchAll(word)) {
    if (match[0].length >= 2) tokens.push(match[0].toLowerCase());
  }
  return tokens;
}

/** Follows merges so every record is filed under the topic it lives in now. */
function topicResolver(topics: readonly TopicRecord[]): (topicId: string) => TopicRecord | null {
  const byId = new Map(topics.map((topic) => [topic.topicId, topic]));
  return (topicId) => {
    let current = byId.get(topicId) ?? null;
    for (let hops = 0; current?.mergedInto && hops < 32; hops += 1) {
      const next = byId.get(current.mergedInto);
      if (!next) break;
      current = next;
    }
    return current;
  };
}

export function buildMemoryDocs(input: {
  topics: readonly TopicRecord[];
  conclusions: readonly ConclusionRecord[];
  todos: readonly TodoRecord[];
  /** Memory items folded from the event log; gives conclusions their status and adds new items. */
  memory?: ReadonlyMap<string, MemoryItemView>;
}): MemoryDoc[] {
  const resolve = topicResolver(input.topics);
  const docs: MemoryDoc[] = [];
  for (const topic of input.topics) {
    if (topic.mergedInto !== null) continue;
    const text = [topic.summary, topic.nextStep ? `下一步：${topic.nextStep}` : ""].filter(Boolean).join(" ");
    docs.push({
      kind: "topic",
      id: topic.topicId,
      topicId: topic.topicId,
      topicName: topic.name,
      text,
      ts: topic.lastActive,
      sessionKey: null,
      status: topic.status,
    });
  }
  const statusOf = (item: MemoryItemView | undefined) =>
    item
      ? {
          memoryStatus: item.status,
          ...(item.supersededBy ? { supersededBy: item.supersededBy } : {}),
        }
      : {};
  for (const item of input.conclusions) {
    const topic = resolve(item.topicId);
    const memory = input.memory?.get(item.conclusionId);
    docs.push({
      kind: "conclusion",
      id: item.conclusionId,
      topicId: topic?.topicId ?? item.topicId,
      topicName: topic?.name ?? "",
      // A wording the user corrected wins over what refining wrote.
      text: memory?.edited ? memory.text : item.text,
      ts: item.ts,
      sessionKey: item.sessionKey,
      ...statusOf(memory),
    });
  }
  // Conclusions are memory items too; only items written as `memory.added` are new here.
  const listed = new Set(docs.map((doc) => doc.id));
  for (const item of input.memory?.values() ?? []) {
    if (listed.has(item.memoryId)) continue;
    const topic = item.scope.type === "topic" && item.scope.id ? resolve(item.scope.id) : null;
    docs.push({
      kind: "memory",
      id: item.memoryId,
      topicId: topic?.topicId ?? item.scope.id ?? "",
      topicName: topic?.name ?? (item.scope.id ? `${item.scope.type}:${item.scope.id}` : item.scope.type),
      text: item.text,
      ts: item.validFrom,
      sessionKey: item.evidence[0]?.sessionKey ?? null,
      memoryKind: item.kind,
      ...statusOf(item),
    });
  }
  for (const item of input.todos) {
    const topic = resolve(item.topicId);
    docs.push({
      kind: "todo",
      id: item.todoId,
      topicId: topic?.topicId ?? item.topicId,
      topicName: topic?.name ?? "",
      text: item.text,
      ts: item.ts,
      sessionKey: item.sessionKey,
      status: item.status,
    });
  }
  return docs;
}

export class MemoryIndex {
  readonly #docs: readonly MemoryDoc[];
  readonly #lengths: Uint32Array;
  /** Per token: document index and term frequency, interleaved. */
  readonly #postings: Map<string, number[]>;
  readonly #averageLength: number;

  constructor(docs: readonly MemoryDoc[], aliases: ReadonlyMap<string, readonly string[]> = new Map()) {
    this.#docs = docs;
    const lengths = new Uint32Array(docs.length);
    const postings = new Map<string, number[]>();
    const counts = new Map<string, number>();
    let total = 0;
    for (let index = 0; index < docs.length; index += 1) {
      const doc = docs[index] as MemoryDoc;
      const context = [doc.topicName, ...(aliases.get(doc.topicId) ?? [])].join(" ");
      const tokens = memoryTokens(`${context} ${doc.text}`);
      lengths[index] = tokens.length;
      total += tokens.length;
      counts.clear();
      for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
      for (const [token, tf] of counts) {
        const list = postings.get(token);
        if (list) list.push(index, tf);
        else postings.set(token, [index, tf]);
      }
    }
    this.#lengths = lengths;
    this.#postings = postings;
    this.#averageLength = docs.length === 0 ? 0 : total / docs.length;
  }

  get size(): number {
    return this.#docs.length;
  }

  search(
    query: string,
    options: { limit: number; kinds?: readonly MemoryDocKind[]; includeHistory?: boolean },
  ): MemoryHit[] {
    const terms = [...new Set(memoryTokens(query))];
    if (terms.length === 0 || this.#docs.length === 0) return [];
    const scores = new Map<number, number>();
    const total = this.#docs.length;
    const average = this.#averageLength || 1;
    for (const term of terms) {
      const list = this.#postings.get(term);
      if (!list) continue;
      const frequency = list.length / 2;
      const idf = Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5));
      for (let at = 0; at < list.length; at += 2) {
        const doc = list[at] as number;
        const tf = list[at + 1] as number;
        const length = this.#lengths[doc] ?? 0;
        const norm = tf + BM25_K1 * (1 - BM25_B + (BM25_B * length) / average);
        scores.set(doc, (scores.get(doc) ?? 0) + (idf * tf * (BM25_K1 + 1)) / norm);
      }
    }
    const kinds = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
    return [...scores.entries()]
      .map(([doc, score]) => ({ doc: this.#docs[doc] as MemoryDoc, score }))
      .filter((item) => kinds === null || kinds.has(item.doc.kind))
      .filter(
        (item) =>
          options.includeHistory === true ||
          (item.doc.memoryStatus !== "superseded" && item.doc.memoryStatus !== "retired"),
      )
      .sort((left, right) => right.score - left.score || (right.doc.ts ?? "").localeCompare(left.doc.ts ?? ""))
      .slice(0, Math.max(0, options.limit))
      .map((item) => ({ ...item.doc, score: Number(item.score.toFixed(4)) }));
  }
}

/** Without a version to compare, a built index is reused this long before the store is read again. */
export const MEMORY_INDEX_TTL_MS = 60_000;

/**
 * Keeps one built index and rebuilds it only when the data changed: when `version` is
 * given (the store's derived generation), whenever it moves; otherwise after the TTL.
 * Building from about 14k records takes around a second, so it is not done per query.
 */
export function createMemorySearch(options: {
  read: () => {
    topics: readonly TopicRecord[];
    conclusions: readonly ConclusionRecord[];
    todos: readonly TodoRecord[];
    memory?: ReadonlyMap<string, MemoryItemView>;
  };
  version?: () => number | string;
  nowMs?: () => number;
}): (
  query: string,
  search: { limit: number; kinds?: readonly MemoryDocKind[]; includeHistory?: boolean },
) => MemoryHit[] {
  const now = options.nowMs ?? Date.now;
  let built: { at: number; version: number | string | null; index: MemoryIndex } | null = null;
  return (query, search) => {
    const version = options.version ? options.version() : null;
    const stale =
      built === null ||
      (version === null ? now() - built.at > MEMORY_INDEX_TTL_MS : built.version !== version);
    if (stale) {
      const data = options.read();
      const aliases = new Map(data.topics.map((topic) => [topic.topicId, topic.aliases]));
      built = { at: now(), version, index: new MemoryIndex(buildMemoryDocs(data), aliases) };
    }
    return (built as { index: MemoryIndex }).index.search(query, search);
  };
}
