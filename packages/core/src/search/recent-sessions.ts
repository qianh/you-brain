import { conversationKey } from "@you-brain/protocol";

import type { NormalizedSession } from "../domain/session.js";
import type { SearchHit, SearchRequest } from "../http/types.js";
import { stripRecallBoilerplate } from "../recall/prompt.js";
import { parseSearchRange, updatedAtInRange } from "./time-range.js";

export const RECENT_SESSION_MS = 24 * 60 * 60_000;
const MAX_SESSIONS = 50;
const MAX_TEXT = 48_000;
const READ_BUDGET_MS = 900;

function normalizeSpacing(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ")
    .replace(/(?<=\p{Script=Han}) (?=[a-z0-9])|(?<=[a-z0-9]) (?=\p{Script=Han})/giu, "");
}

export function sessionMatchText(text: string): string {
  return normalizeSpacing(text).toLowerCase();
}

export interface RecentDocument {
  title: string;
  text: string;
}

export function recentDocument(session: NormalizedSession): RecentDocument | null {
  const prompt = session.turns.find((turn) => turn.role === "user" && stripRecallBoilerplate(turn.text));
  if (!prompt) return null;
  const title = stripRecallBoilerplate(prompt.text).slice(0, 160);
  const parts: string[] = [];
  let remaining = MAX_TEXT;
  for (let index = session.turns.length - 1; index >= 0 && remaining > 0; index--) {
    const turn = session.turns[index]!;
    const text = stripRecallBoilerplate(turn.text).slice(-remaining);
    if (text) parts.push(text);
    remaining -= text.length + 1;
  }
  const text = normalizeSpacing(parts.reverse().join("\n"));
  return { title, text };
}

interface RecentSource {
  source: string;
  conversationId: string;
  startedAt: string;
  updatedAt: string;
  hash: string;
}

export class RecentSessions {
  readonly #cache = new Map<string, { hash: string; doc: Promise<RecentDocument | null>; retryAt?: number }>();

  remember(key: string, hash: string, generation: string, doc: RecentDocument | null): void {
    this.#cache.delete(key);
    this.#cache.set(key, { hash: `${generation}:${hash}`, doc: Promise.resolve(doc) });
    if (this.#cache.size > MAX_SESSIONS) this.#cache.delete(this.#cache.keys().next().value!);
  }

  async search<Source extends RecentSource>(
    input: SearchRequest,
    options: {
      sessions: Iterable<Source>;
      now: number;
      read: (source: Source) => Promise<NormalizedSession | null>;
      allowed: (source: Source) => boolean;
      generation: string;
    },
  ): Promise<SearchHit[]> {
    const needle = sessionMatchText(input.query);
    const range = parseSearchRange({ ...(input.from && { since: input.from }), ...(input.to && { until: input.to }) });
    const recent = [...options.sessions]
      .filter((item) => Date.parse(item.updatedAt) >= options.now - RECENT_SESSION_MS &&
        (!input.sources?.length || input.sources.includes(item.source)) &&
        updatedAtInRange(item.updatedAt, range) && options.allowed(item))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, MAX_SESSIONS);
    const results: SearchHit[] = [];
    const deadline = AbortSignal.timeout(READ_BUDGET_MS);
    const timedOut = new Promise<undefined>((resolve) => deadline.addEventListener("abort", () => resolve(undefined), { once: true }));
    for (const item of recent) {
      const key = conversationKey(item.source, item.conversationId);
      let entry = this.#cache.get(key);
      const hash = `${options.generation}:${item.hash}`;
      if (entry?.hash !== hash || (entry.retryAt !== undefined && entry.retryAt <= options.now)) {
        const doc = options.read(item).then((session) => session ? recentDocument(session) : null).catch(() => null);
        entry = { hash, doc };
      }
      this.#cache.delete(key);
      this.#cache.set(key, entry);
      if (this.#cache.size > MAX_SESSIONS) this.#cache.delete(this.#cache.keys().next().value!);
      const doc = await Promise.race([entry.doc, timedOut]);
      if (doc === undefined) break;
      if (!doc) {
        entry.retryAt ??= options.now + 15_000;
        continue;
      }
      const offset = doc.text.toLowerCase().indexOf(needle);
      const titleMatch = sessionMatchText(doc.title).includes(needle);
      if (!titleMatch && offset < 0) continue;
      const start = Math.max(0, offset - 36);
      results.push({
        source: item.source,
        conversationId: item.conversationId,
        startedAt: item.startedAt,
        updatedAt: item.updatedAt,
        score: 1,
        excerpt: titleMatch ? doc.title : doc.text.slice(start, start + 200),
      });
      if (results.length >= (input.limit ?? 10)) break;
    }
    return results;
  }
}
