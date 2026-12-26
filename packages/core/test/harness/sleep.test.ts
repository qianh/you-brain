import assert from "node:assert/strict";
import { test } from "bun:test";
import { createEvent, type DeviceRecord, type Event, type EventOf, MEMORY_EVENTS_FEATURE } from "@you-brain/protocol";
import type { ConsolidationRuntime } from "../../src/consolidate/execute.js";
import type { ConsolidateLease } from "../../src/consolidate/lease.js";
import { foldMemoryItems } from "../../src/memory/fold.js";
import { planSleep, prepareSleep, type Plan, type SleepWindow as Window } from "../../src/memory/sleep.js";

test("主设备后台整理预览、保护人工修改、保留历史、补跑及重放幂等", async () => {
  const stamp = (d: number) => new Date(Date.UTC(2026, 9, d)).toISOString();
  const clock: Window = {
    account: "test-a", device: "fake", main: "fake", enabled: true, mode: "safe",
    now: Date.parse(stamp(10)) + 8640000, day: "2026-10-10", timeZone: "UTC", finishedDay: null, cancelled: false,
  };
  const active: DeviceRecord = {
    deviceId: "fake", displayName: "test", kind: "desktop", platform: "darwin", appVersion: "1.0.0",
    protocolVersion: 1, capabilities: ["capture"], lastSeenAt: stamp(9), lastActiveAt: stamp(9),
    features: [MEMORY_EVENTS_FEATURE],
  };
  let seq = 0;
  const event = <T extends Event["type"]>(type: T, data: EventOf<T>["data"], d: number): Event =>
    createEvent({ type, data, device: "fake", seq: ++seq, ts: stamp(d) });
  const added = (id: string, d: number, patch: Partial<EventOf<"memory.added">["data"]> = {}) =>
    event("memory.added", {
      memoryId: id, scope: { type: "project", id: "sandbox" }, kind: "lesson", text: "按步骤核对",
      origin: "agent", confidence: "high", validFrom: stamp(d),
      evidence: [{ sessionKey: String(d).repeat(64), quote: "合成出处" + id, ts: stamp(d) }], ...patch,
    }, d);
  const expire = { kind: "event", validUntil: stamp(8) } as const;
  const original = [added("old", 1), added("new", 2), added("past", 3, expire)];
  const call = (p: Plan | null, events: readonly Event[] = original, window: Partial<Window> = {}, devices = [active]) =>
    prepareSleep(p, events, { ...clock, ...window }, devices);
  const plan = await planSleep(original, clock);
  assert.ok(plan && plan.refs.length === 2);
  assert.ok(!JSON.stringify(plan).includes("合成出处") && !JSON.stringify(plan).includes("按步骤核对"));
  assert.equal(await planSleep(original, { ...clock, mode: "off" }), null);
  assert.equal(call(await planSleep(original, { ...clock, mode: "preview" }), original, { mode: "preview" }).status, "preview");
  assert.equal(call(plan, original, {}, []).status, "closed");
  assert.equal(call(plan, original, {}, [active, { ...active, deviceId: "other", features: [] }]).status, "closed");
  for (const patch of [
    { main: "other" }, { cancelled: true }, { finishedDay: clock.day }, { mode: "off" as const },
    { enabled: false }, { account: "test-b" }, { now: Date.parse(stamp(11)) },
  ]) assert.equal(call(plan, original, patch).status, "skipped");
  const output = call(plan);
  assert.equal(output.events.length, 2);
  assert.ok(output.events.every(e => e.data.actor === "auto"));
  const after = original.concat(output.events.map(e => event(e.type, e.data, 10)));
  const history = foldMemoryItems([...after].reverse().concat(after));
  assert.equal(history.get("new")?.status, "active");
  assert.equal(history.get("old")?.supersededBy, "new");
  assert.equal(history.get("past")?.status, "retired");
  for (const [id, item] of foldMemoryItems(original)) {
    assert.deepEqual(history.get(id)?.evidence, item.evidence);
    assert.equal(history.get(id)?.text, item.text);
  }
  assert.deepEqual(call(plan, after).events, []);
  assert.deepEqual(call(await planSleep(after, clock), after).events, []);
  for (const late of [
    event("memory.pinned", { memoryId: "old", pinned: true }, 9),
    event("memory.edited", { memoryId: "old", text: "按步骤核对" }, 9),
    event("memory.edited", { memoryId: "new", text: "已有新要求" }, 9),
    event("memory.disputed", { memoryId: "old", against: ["new"], note: "合成争议" }, 9),
  ]) assert.deepEqual(call(plan, [...original, late]).events.map(e => e.data.memoryId), ["past"]);
  for (const patch of [
    { scope: { type: "project" as const, id: "elsewhere" } }, { text: "按步骤核对 " },
    { text: "按步骤核对一下" }, { sensitivity: "sensitive" as const }, { origin: "user" as const },
    { confidence: "low" as const },
  ]) {
    const sample = [added("a", 1), added("b", 2, patch)];
    assert.deepEqual(call(await planSleep(sample, clock), sample).events, []);
  }
  const bulk = Array.from({ length: 7 }, (_, i) => added("bulk" + i, i + 1));
  assert.equal(call(await planSleep(bulk, clock), bulk).deferred, 6);
  const restricted = [added("todo", 3, { ...expire, kind: "todo" }), added("pref", 3, { ...expire, kind: "preference" })];
  assert.deepEqual(call(await planSleep(restricted, clock), restricted).events, []);

  // Use the production scheduler with virtual time and in-memory sinks only.
  const { executeConsolidation, emptyConsolidationState } =
    await import("../../src/consolidate/execute.js");
  let lease: ConsolidateLease = { date: "2026-10-07", deviceId: "fake", finishedAt: stamp(7) };
  const days: string[] = [], executed: string[] = [];
  let cursor: string | null = null;
  const mock: ConsolidationRuntime = {
    deviceId: "fake", mainDevice: "fake", enabled: true, time: "02:00", timeZone: "UTC", hasDrive: true, hasLlm: true,
    llm: { id: "synthetic", descriptor: { provider: "openai", model: "unused", kind: "openai-compatible",
      baseUrl: "https://example.invalid", jsonMode: "json_schema", requiresApiKey: false },
      async complete() { throw Error("No model calls"); }, async test() { throw Error("No model calls"); } },
    historyDays: 30, activeLimit: 8, clock: { now: () => new Date(clock.now), nowMs: () => clock.now },
    load() { throw Error("No user data"); }, emit: async () => { throw Error("No live writes"); },
    cursors: { get: () => cursor, set: (_k, v) => { cursor = v; } },
    readLease: async () => lease,
    writeLease: async value => { days.push(value.date); lease = value; },
    steps: [{
      id: "sleep", advisory: true, finalDayOnly: true,
      async run(ctx) {
        const view = () => ({ ...clock, day: ctx.day, finishedDay: ctx.cursors.get("sleep:account"), cancelled: !!ctx.signal?.aborted });
        const planned = await planSleep(original, view());
        if (!planned) return;
        const ready = prepareSleep(planned, original, view(), [active]);
        assert.equal(ready.events.length, 2);
        executed.push(ctx.day);
        ctx.cursors.set("sleep:account", ctx.day);
      },
    }],
  };
  const scheduled = (patch: Partial<ConsolidationRuntime> = {}) =>
    executeConsolidation({ ...mock, ...patch }, emptyConsolidationState(), { manual: false, force: false });
  for (const patch of [{ mainDevice: null }, { enabled: false }, { hasDrive: false }, { hasLlm: false },
    { ready: async () => false }, { time: "21:00" }]) assert.equal((await scheduled(patch)).status, "skipped");
  assert.deepEqual(executed, []);
  await scheduled();
  assert.deepEqual(days, ["2026-10-08", "2026-10-09", "2026-10-10"]);
  assert.deepEqual(executed, ["2026-10-10"]);
  assert.deepEqual(await scheduled(), { status: "done", attempted: false, result: { day: clock.day, ok: true, steps: [], warnings: [] } });
  await scheduled({ readLease: async () => { throw Error("Synthetic read failure"); } });
  assert.deepEqual(executed, ["2026-10-10"]);
  const warning = await scheduled({ readLease: async () => null, steps: [
    { id: "sleep", advisory: true, finalDayOnly: true, async run() { throw Error("Synthetic retry"); } },
  ] });
  assert.ok(warning.status === "done" && warning.result.ok && warning.result.warnings.length === 1);
});
