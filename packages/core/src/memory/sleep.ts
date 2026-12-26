// Nightly review shares the main device's existing consolidation clock and eligibility checks.
import type { DeviceRecord, Event, EventOf } from "@you-brain/protocol";
import { localDayKey } from "../consolidate/schedule.js";
import { foldMemoryItems, type MemoryItemView } from "./fold.js";
import { memoryGate } from "./gate.js";
import { reviewMemories, resolveReview, type ReviewPair } from "./review.js";

export type SleepMode = "off" | "preview" | "safe";
export type SleepStatus = {
  mode: SleepMode; eligible: boolean;
  last?: { day: string; applied: number; deferred: number; status: string };
};

type Archive = Pick<EventOf<"memory.retired">, "type" | "data"> | Pick<EventOf<"memory.superseded">, "type" | "data">;
export type SleepWindow = {
  account: string;
  device: string;
  main: string | null;
  enabled: boolean;
  mode: SleepMode;
  day: string;
  timeZone: string;
  now: number;
  cancelled: boolean;
  // Account-scoped high water mark. The Drive lease alone is not a lock.
  finishedDay: string | null;
};
type Ref = { id: string; first: string; second?: string; reason: ReviewPair["reason"] };
export type Plan = Pick<SleepWindow, "account" | "device" | "day" | "mode"> & { refs: Ref[] };
type Outcome = { status: "skipped" | "closed" | "preview" | "checked"; events: Archive[]; deferred: number };

function allowed(w: SleepWindow): boolean {
  return !!w.account && !!w.device && w.device === w.main && w.enabled && !w.cancelled &&
    w.mode !== "off" && (!w.finishedDay || w.finishedDay < w.day) &&
    localDayKey(new Date(w.now), w.timeZone) === w.day;
}

export async function planSleep(events: readonly Event[], w: SleepWindow, embed?: (texts: string[]) => Promise<number[][] | null>): Promise<Plan | null> {
  if (!allowed(w)) return null;
  // Semantic similarity can only produce a suggestion.
  const { account, device, day, mode } = w;
  const preview = await reviewMemories([...foldMemoryItems(events).values()], w.now, embed, Infinity);
  return {
    account, device, day, mode,
    refs: (preview.pairs ?? []).map(({ id, first, second, reason }) => ({
      id, first: first.memoryId, ...(second ? { second: second.memoryId } : {}), reason,
    })),
  };
}

function editable(m: MemoryItemView): boolean {
  return !m.edited && m.origin !== "user" && m.kind !== "todo" && m.kind !== "preference";
}

// Call again inside the daemon's serial section using the freshest local store and devices.
// Do not accept a plan supplied over the network. Keep its lifecycle within the scheduled job.
// Emit exactly this array with #emitUserBatch, advance account cursor only upon success.
export function prepareSleep(plan: Plan | null, events: readonly Event[], w: SleepWindow, devices: readonly DeviceRecord[]): Outcome {
  const deferred = plan?.refs.length ?? 0;
  if (!plan || !allowed(w) || plan.account !== w.account || plan.device !== w.device ||
      plan.mode !== w.mode || plan.day !== w.day) return { status: "skipped", events: [], deferred };
  if (w.mode !== "safe") return { status: "preview", events: [], deferred };
  if (!memoryGate(devices, w.now).open) return { status: "closed", events: [], deferred };
  const items = foldMemoryItems(events);
  const byScope = new Map<string, Archive[]>();
  const changed = new Set<string>();
  for (const ref of plan.refs) {
    if (ref.reason === "similar") continue;
    const a = items.get(ref.first);
    const b = ref.second && items.get(ref.second);
    if (!a || (ref.second && !b)) continue;
    const pair = resolveReview(b ? [a, b] : [a], { action: "apply", ...ref }, w.now);
    if (!pair || !editable(pair.first)) continue;
    const { first, second } = pair;
    let event: Archive;
    if (ref.reason === "expired" && !second && first.kind === "event" && first.validUntil &&
        Date.parse(first.validUntil) <= w.now && Date.parse(first.validFrom) <= Date.parse(first.validUntil)) {
      event = { type: "memory.retired", data: { memoryId: first.memoryId, actor: "auto", reason: "已过显式有效期" } };
    } else if (ref.reason === "duplicate" && second && editable(second) && first.text === second.text &&
               first.confidence === "high" && Date.parse(first.validFrom) <= w.now &&
               Date.parse(first.validFrom) >= Date.parse(second.validFrom) && !changed.has(first.memoryId)) {
      // Link only. Preserve the original evidence on both items and every source event.
      event = { type: "memory.superseded", data: {
        memoryId: second.memoryId, by: first.memoryId, actor: "auto", reason: "同范围原文完全相同，保留较新记录",
      } };
    } else continue;
    if (changed.has(event.data.memoryId)) continue;
    changed.add(event.data.memoryId);
    const scope = JSON.stringify([first.scope.type, first.scope.id]);
    const list = byScope.get(scope) ?? [];
    list.push(event);
    byScope.set(scope, list);
  }
  // Keep an entire large group pending. Never partially collapse a topic.
  const selected: Archive[] = [];
  for (const group of byScope.values()) {
    if (group.length <= 5 && selected.length + group.length <= 50) selected.push(...group);
  }
  return { status: "checked", events: selected, deferred: deferred - selected.length };
}
