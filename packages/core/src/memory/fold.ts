import type { Event, EventOf, MemoryKind, MemoryScope } from "@you-brain/protocol";

/**
 * Memory items as one view (docs/记忆系统设计.md 第 4 节): every `conclusion.added` is an
 * item of kind `decision` scoped to its topic, every `memory.added` is an item of its own,
 * and the `memory.*` status events say which of them still hold. Nothing here is written
 * back; the view is rebuilt from the event log, so it is the same on every device.
 */

export type MemoryStatus = "active" | "superseded" | "disputed" | "retired";

export interface MemoryItemView {
  memoryId: string;
  kind: MemoryKind;
  scope: MemoryScope;
  text: string;
  evidence: Array<{ sessionKey: string; quote?: string; ts: string }>;
  validFrom: string;
  validUntil?: string;
  confidence: "high" | "low";
  origin: "refine" | "agent" | "user" | "import" | "dream";
  status: MemoryStatus;
  supersededBy: string | null;
  disputedWith: string[];
  /** Last reason given for a supersede or retirement. */
  note: string | null;
  pinned: boolean;
  /** The user changed the wording. */
  edited: boolean;
  sensitivity?: "normal" | "sensitive";
}

const MEMORY_TYPES = new Set<Event["type"]>([
  "conclusion.added",
  "memory.added",
  "memory.superseded",
  "memory.disputed",
  "memory.edited",
  "memory.retired",
  "memory.pinned",
]);

/** The event types this view reads; pass them to `listEventsByType`. */
export const MEMORY_FOLD_EVENT_TYPES = [...MEMORY_TYPES] as Array<Event["type"]>;

function compare(left: Event, right: Event): number {
  return (
    left.ts.localeCompare(right.ts) ||
    left.device.localeCompare(right.device) ||
    left.seq - right.seq ||
    left.id.localeCompare(right.id)
  );
}

function fromConclusion(event: EventOf<"conclusion.added">): MemoryItemView {
  const at = event.data.occurredAt ?? event.ts;
  return {
    memoryId: event.data.conclusionId,
    kind: "decision",
    scope: { type: "topic", id: event.data.topicId },
    text: event.data.text,
    evidence: [{ sessionKey: event.data.sessionKey, ts: at }],
    validFrom: at,
    confidence: "high",
    origin: "refine",
    status: "active",
    supersededBy: null,
    disputedWith: [],
    note: null,
    pinned: false,
    edited: false,
  };
}

function fromAdded(event: EventOf<"memory.added">): MemoryItemView {
  const data = event.data;
  return {
    memoryId: data.memoryId,
    kind: data.kind,
    scope: data.scope,
    text: data.text,
    evidence: data.evidence.map((item) => ({ ...item })),
    validFrom: data.validFrom,
    ...(data.validUntil ? { validUntil: data.validUntil } : {}),
    confidence: data.confidence,
    origin: data.origin,
    status: "active",
    supersededBy: null,
    disputedWith: [],
    note: null,
    pinned: false,
    edited: false,
    ...(data.sensitivity ? { sensitivity: data.sensitivity } : {}),
  };
}

/**
 * Applies events in log order. Rules:
 * - an automatic supersede or retirement never touches an item the user pinned;
 * - a dispute only marks an item that is still active;
 * - status events for an item this device has not seen are skipped.
 */
export function foldMemoryItems(events: readonly Event[]): Map<string, MemoryItemView> {
  const items = new Map<string, MemoryItemView>();
  const seen = new Set<string>();
  const ordered = events.filter((event) => MEMORY_TYPES.has(event.type)).sort(compare);
  for (const event of ordered) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    switch (event.type) {
      case "conclusion.added":
        if (!items.has(event.data.conclusionId)) items.set(event.data.conclusionId, fromConclusion(event));
        break;
      case "memory.added":
        if (!items.has(event.data.memoryId)) items.set(event.data.memoryId, fromAdded(event));
        break;
      case "memory.superseded": {
        const item = items.get(event.data.memoryId);
        if (!item || (item.pinned && event.data.actor === "auto")) break;
        item.status = "superseded";
        item.supersededBy = event.data.by;
        item.note = event.data.reason ?? null;
        break;
      }
      case "memory.disputed": {
        const item = items.get(event.data.memoryId);
        if (!item || item.status !== "active") break;
        item.status = "disputed";
        item.disputedWith = [...event.data.against];
        item.note = event.data.note;
        break;
      }
      case "memory.edited": {
        const item = items.get(event.data.memoryId);
        if (!item) break;
        item.text = event.data.text;
        item.edited = true;
        break;
      }
      case "memory.retired": {
        const item = items.get(event.data.memoryId);
        if (!item || (item.pinned && event.data.actor === "auto")) break;
        item.status = "retired";
        item.note = event.data.reason;
        break;
      }
      case "memory.pinned": {
        const item = items.get(event.data.memoryId);
        if (item) item.pinned = event.data.pinned;
        break;
      }
      default:
        break;
    }
  }
  return items;
}

/** Ids whose memory no longer holds; readers leave them out unless history is asked for. */
export function inactiveMemoryIds(items: ReadonlyMap<string, MemoryItemView>): Set<string> {
  const out = new Set<string>();
  for (const item of items.values()) {
    if (item.status === "superseded" || item.status === "retired") out.add(item.memoryId);
  }
  return out;
}

/**
 * Marks items superseded from a source outside the event log (a topic page's refs) without
 * touching pinned or already inactive ones. Returns how many it changed.
 */
export function markSupersededFrom(items: Map<string, MemoryItemView>, ids: ReadonlySet<string>, note: string): number {
  let changed = 0;
  for (const id of ids) {
    const item = items.get(id);
    if (!item || item.pinned || item.status === "superseded" || item.status === "retired") continue;
    item.status = "superseded";
    item.note = note;
    changed += 1;
  }
  return changed;
}
