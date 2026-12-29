import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";

import { SessionNoticeWatcher } from "../../src/deck/session-notices.js";
import type { DeckHttpPort, HttpDeps } from "../../src/http/deps.js";
import type { DeckNoticeDismissBody } from "../../src/http/types.js";
import { startDaemonHttp, type DaemonHttpServer } from "../../src/http/server.js";

async function withServer(
  run: (server: DaemonHttpServer, dismissed: DeckNoticeDismissBody[]) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "yb-deck-notices-"));
  const dismissed: DeckNoticeDismissBody[] = [];
  const notices = new SessionNoticeWatcher({ onNotice: () => {} });
  const deck = {
    async herdrNotice(event: Parameters<SessionNoticeWatcher["herdr"]>[0]) {
      notices.herdr(event);
      return { ok: true as const };
    },
    async notices() {
      if (notices.list().latest) return notices.list();
      return {
        epoch: "e1",
        latest: 2,
        notices: [
          {
            seq: 2,
            source: "grok-bot",
            externalTarget: { appId: "grok-bot", agentId: "agent", taskId: "task" },
            kind: "done" as const,
            status: "open" as const,
            sessionName: "账本",
            agent: "Claude",
            title: "账本 已完成",
            body: "",
            at: "2026-11-16T00:00:00.000Z",
          },
        ],
      };
    },
    async noticeDismiss(body: DeckNoticeDismissBody) {
      dismissed.push(body);
      notices.dismiss(body);
      return { ok: true as const };
    },
  } as Pick<DeckHttpPort, "notices" | "noticeDismiss" | "herdrNotice"> as DeckHttpPort;
  const server = await startDaemonHttp({ dataDir: dir, deps: { deck } as HttpDeps });
  try {
    await run(server, dismissed);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

it("returns the notice list with epoch, latest and entries", async () => {
  await withServer(async (server) => {
    const response = await fetch(server.baseUrl + "/api/deck/notices", { headers: { authorization: `Bearer ${server.token}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      epoch: "e1",
      latest: 2,
      notices: [
        {
          seq: 2,
          source: "grok-bot",
          externalTarget: { appId: "grok-bot", agentId: "agent", taskId: "task" },
          kind: "done",
          status: "open",
          sessionName: "账本",
          agent: "Claude",
          title: "账本 已完成",
          body: "",
          at: "2026-11-16T00:00:00.000Z",
        },
      ],
    });
  });
});

it("dismisses notices by seq and rejects invalid bodies", async () => {
  await withServer(async (server, dismissed) => {
    const unauth = await fetch(server.baseUrl + "/api/deck/notices/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seq: 2 }),
    });
    expect(unauth.status).toBe(401);

    for (const body of [{ seq: 2 }, { seq: 2, mute: true }]) {
      const response = await fetch(server.baseUrl + "/api/deck/notices/dismiss", {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(dismissed).toEqual([{ seq: 2 }, { seq: 2, mute: true }]);

    for (const bad of [{}, { seq: 0 }, { seq: -1 }, { pane: 1 }, { seq: 2, extra: true }]) {
      const response = await fetch(server.baseUrl + "/api/deck/notices/dismiss", {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(response.status).toBe(400);
    }
  });
});

it("requires authentication for the list", async () => {
  await withServer(async (server) => {
    expect((await fetch(server.baseUrl + "/api/deck/notices")).status).toBe(401);
  });
});

it("routes authenticated Herdr transitions, deduplicates and scopes close and ignore", async () => {
  await withServer(async (server) => {
    const url = server.baseUrl + "/api/deck/notices";
    const headers = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };
    const send = async (body: unknown, path = "/herdr") =>
      (await fetch(url + path, { headers, method: "POST", body: JSON.stringify(body) })).status;
    const list = async () => (await fetch(url, { headers })).json() as Promise<ReturnType<SessionNoticeWatcher["list"]>>;
    const ask = { sessionId: "a".repeat(64), eventId: crypto.randomUUID(), status: "ask", agent: "codex", name: "Test" };
    expect((await fetch(url + "/herdr", { method: "POST", body: JSON.stringify(ask) })).status).toBe(401);
    for (const bad of [{ ...ask, text: "raw" }, { ...ask, status: "idle" }, { ...ask, eventId: "" }]) {
      expect(await send(bad)).toBe(400);
    }
    expect(await send(ask)).toBe(200);
    await send(ask);
    await send({ ...ask, eventId: crypto.randomUUID() });
    expect(await list()).toMatchObject({ latest: 1, notices: [{ source: "herdr", kind: "waiting", canReply: true }] });
    const next = { ...ask, eventId: crypto.randomUUID(), status: "done" };
    await send(next);
    await send({ status: "closed", eventId: ask.eventId });
    expect((await list()).notices.map(n => n.status)).toEqual(["closed", "open"]);
    expect((await list()).notices[1]?.kind).toBe("done");
    await send({ status: "closed", eventId: next.eventId });
    expect((await list()).notices[1]?.status).toBe("closed");
    await send({ ...ask, eventId: crypto.randomUUID(), status: "approve" });
    expect((await list()).notices[2]?.canReply).toBe(false);
    await send({ seq: 3, mute: true }, "/dismiss");
    await send({ ...ask, eventId: crypto.randomUUID() });
    expect((await list()).latest).toBe(3);
    await send({ ...ask, eventId: crypto.randomUUID(), sessionId: "b".repeat(64) });
    expect((await list()).latest).toBe(4);
  });
});
