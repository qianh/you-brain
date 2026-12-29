import type { HerdrNoticeBody } from "@you-brain/core/http/types.js";
import type { BrowserDaemon } from "../api/client.js";

const channelName = (id: string) => "u-brain:herdr:" + id;
const timeout = 9_000;

// The popup and deck are separate same-origin WebViews. Only the owning
// Alma frame can resolve a one-time event handle to a live pane.
export function actOnHerdr(eventId: string, text?: string): Promise<boolean> {
  if (typeof BroadcastChannel !== "function") return Promise.resolve(false);
  return new Promise((resolve) => {
    const channel = new BroadcastChannel(channelName(eventId));
    const requestId = crypto.randomUUID();
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      channel.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    channel.onmessage = ({ data }) => {
      if (data?.type === "ub:herdr:result" && data.requestId === requestId) finish(data.ok === true);
    };
    channel.postMessage({
      type: "ub:herdr:action", eventId, requestId, action: text === undefined ? "open" : "reply", text,
      expires: Date.now() + timeout,
    });
  });
}

export function bindHerdrNotices(
  frame: HTMLIFrameElement, origin: string, client: Pick<BrowserDaemon, "herdrNotice" | "deckNotices">, show: () => void,
): () => void {
  const active = new Map<string, BroadcastChannel>();
  const requests = new Map<string, (result?: { requestId: string; ok: boolean }) => void>();
  // Serialize each transition with its close, even if the HTTP response is slow.
  // Only the desktop Missions view owns these handles. Sweep orphaned handles
  // after a reload/crash before publishing anything from the new document.
  let queue = client.deckNotices().then(async ({ notices }) => {
    await Promise.allSettled(notices.filter(n => n.source === "herdr" && n.status === "open")
      .map(n => client.herdrNotice({ status: "closed", eventId: n.externalTarget.agentId })));
  }).catch(() => undefined);
  function publish(event: HerdrNoticeBody) {
    queue = queue.then(async () => {
      if (event.status !== "closed" && !active.has(event.eventId)) return;
      try {
        await client.herdrNotice(event);
      } catch {
        if (active.has(event.eventId)) {
          frame.contentWindow?.postMessage({ type: "ub:herdr:action", action: "fallback", eventId: event.eventId }, origin);
        }
      }
    });
  }
  function close(eventId: string, unloading = false) {
    const channel = active.get(eventId);
    if (!channel) return;
    active.delete(eventId);
    // The agent may resume before agent.prompt returns. Keep the acknowledgement path alive.
    if (!requests.has(eventId)) channel.close();
    const event = { status: "closed", eventId } as const;
    if (unloading) void client.herdrNotice(event).catch(() => undefined);
    else publish(event);
  }
  function reset(event?: Event) {
    for (const id of active.keys()) close(id, event?.type === "pagehide");
    for (const finish of requests.values()) finish();
  }
  function receive(e: MessageEvent) {
    if (e.origin !== origin || !frame.contentWindow || e.source !== frame.contentWindow) return;
    const data = e.data;
    if (data?.type === "ub:herdr:result") {
      requests.get(data.eventId)?.(data);
      return;
    }
    const event: HerdrNoticeBody = data?.event;
    if (data?.type !== "ub:herdr" || !event || typeof event.eventId !== "string") return;
    const id = event.eventId;
    if (event.status === "closed") return close(id);
    if (active.has(id)) return;
    if (typeof BroadcastChannel !== "function") {
      frame.contentWindow.postMessage({ type: "ub:herdr:action", action: "fallback", eventId: id }, origin);
      return;
    }
    const channel = new BroadcastChannel(channelName(id));
    active.set(id, channel);
    channel.onmessage = ({ data: command }) => {
      if (command?.type !== "ub:herdr:action" || command.eventId !== id ||
          typeof command.requestId !== "string" || !Number.isFinite(command.expires) ||
          !active.has(id) || requests.has(id) || !(command.expires > Date.now())) return;
      if (command.action !== "open" && command.action !== "reply") return;
      const timer = setTimeout(() => finish(), timeout);
      function finish(result?: { requestId: string; ok: boolean }) {
        if (result && result.requestId !== command.requestId) return;
        clearTimeout(timer);
        requests.delete(id);
        if (result?.ok && command.action === "open") show();
        channel.postMessage({ type: "ub:herdr:result", requestId: command.requestId, ok: result?.ok === true });
        if (!active.has(id)) channel.close();
      }
      requests.set(id, finish);
      if (!frame.contentWindow) return finish();
      frame.contentWindow.postMessage({
        type: "ub:herdr:action", action: command.action, eventId: id, requestId: command.requestId,
        text: command.text, expires: command.expires,
      }, origin);
    };
    publish(event);
  }
  window.addEventListener("message", receive);
  window.addEventListener("pagehide", reset);
  frame.addEventListener("load", reset);
  return () => {
    window.removeEventListener("message", receive);
    window.removeEventListener("pagehide", reset);
    frame.removeEventListener("load", reset);
    reset();
  };
}
