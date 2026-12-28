import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";

import type { DeckHttpPort, HttpDeps } from "../../src/http/deps.js";
import type { DeckNoticeDismissBody } from "../../src/http/types.js";
import { startDaemonHttp, type DaemonHttpServer } from "../../src/http/server.js";

async function withServer(
  run: (server: DaemonHttpServer, dismissed: DeckNoticeDismissBody[]) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "yb-deck-notices-"));
  const dismissed: DeckNoticeDismissBody[] = [];
  const deck = {
    async notices() {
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
      return { ok: true as const };
    },
  } as Pick<DeckHttpPort, "notices" | "noticeDismiss"> as DeckHttpPort;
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
