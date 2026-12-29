import { expect, test } from "bun:test";
import type { HerdrNoticeBody } from "@you-brain/core/http/types.js";
import { actOnHerdr, bindHerdrNotices } from "../../src/lib/herdr-notices.js";

test("only forwards owned events and delivers a reply acknowledgement even after a close", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const host = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: host });
  const events: HerdrNoticeBody[] = [];
  const origin = "http://127.0.0.1:41000";
  const ask: HerdrNoticeBody = { eventId: crypto.randomUUID(), status: "ask", sessionId: "a".repeat(64), name: "Test", agent: "codex" };
  const messages: unknown[] = [];
  let unavailable = false;
  const child = {
    postMessage(command: { requestId: string; eventId: string }, target: string) {
      messages.push({ ...command, target });
      receive({ type: "ub:herdr", event: { status: "closed", eventId: command.eventId } });
      receive({ type: "ub:herdr:result", eventId: command.eventId, requestId: command.requestId, ok: true });
    },
  };
  function receive(data: unknown, from = origin, source: unknown = child) {
    host.dispatchEvent(Object.assign(new Event("message"), { data, origin: from, source }));
  }
  const frame = Object.assign(new EventTarget(), { contentWindow: child }) as unknown as HTMLIFrameElement;
  let opened = false;
  const off = bindHerdrNotices(frame, origin, {
    async deckNotices() { return { epoch: "test", latest: 0, notices: [] }; },
    async herdrNotice(event) {
      if (unavailable) throw new Error("offline");
      events.push(event);
      return { ok: true };
    },
  }, () => { opened = true; });
  try {
    const message = { type: "ub:herdr", event: ask };
    receive(message, "https://example.org");
    receive(message, origin, {});
    await Promise.resolve();
    expect(events).toEqual([]);
    receive(message);
    receive(message);
    expect(await actOnHerdr(ask.eventId, "continue")).toBe(true);
    expect(events).toEqual([ask, { status: "closed", eventId: ask.eventId }]);
    expect(messages).toMatchObject([{ target: origin, action: "reply", text: "continue" }]);
    expect(opened).toBe(false);
    const done = { ...ask, eventId: crypto.randomUUID(), status: "done" };
    receive({ type: "ub:herdr", event: done });
    expect(await actOnHerdr(done.eventId)).toBe(true);
    expect(opened).toBe(true);
    expect(messages).toHaveLength(2);
    unavailable = true;
    const failed = { ...ask, eventId: crypto.randomUUID() };
    receive({ type: "ub:herdr", event: failed });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(messages[2]).toMatchObject({ target: origin, action: "fallback", eventId: failed.eventId });
    unavailable = false;
    const last = { ...ask, eventId: crypto.randomUUID() };
    receive({ type: "ub:herdr", event: last });
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.dispatchEvent(new Event("pagehide"));
    expect(events.at(-1)).toEqual({ status: "closed", eventId: last.eventId });
  } finally {
    off();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
