import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseListeners, serviceList, validPreview } from "../../src/deck/device-overview.js";
import type { DeckHttpPort, HttpDeps } from "../../src/http/deps.js";
import { startDaemonHttp } from "../../src/http/server.js";

it("开发服务只展示当前设备可回环访问的开发进程，不返回 PID 或项目完整目录", () => {
  const listeners = parseListeners([
    "p100", "cnode", "n127.0.0.1:5173", "n[::1]:5173", "n192.0.2.1:5174",
    "p101", "cPython3.11", "n[::1]:8000", "n*:80", "n*:70000",
    "p102", "cother", "n*:3400", "p103", "cbun", "n*:3000",
  ].join("\n"));
  const rows = serviceList(listeners, "p101\nn/tmp/dev/server\np100\nn/tmp/dev/frontend");
  expect(rows).toEqual([
    { host: "127.0.0.1", command: "bun", project: "", port: 3000 },
    { host: "127.0.0.1", command: "node", project: "frontend", port: 5173 },
    { host: "[::1]", command: "Python3.11", project: "server", port: 8000 },
  ]);
});

it("预览图仅接受尺寸受限的 PNG 头", () => {
  const preview = Buffer.from("89504e470d0a1a0a0000000d49484452000001e00000010e080600000000000000", "hex");
  expect(validPreview(preview)).toBe(true);
  expect(validPreview(preview.subarray(0, 20))).toBe(false);
  expect(validPreview(Buffer.concat([preview, Buffer.alloc(1024 * 1024)]))).toBe(false);
  preview.writeUInt32BE(481, 20);
  expect(validPreview(preview)).toBe(false);
  preview.writeUInt32BE(0, 20);
  expect(validPreview(preview)).toBe(false);
});

it("设备总览接口要求本机授权，只读允许的资源，出错不回落本机", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yb-overview-"));
  const calls: string[] = [];
  const deck = {
    async deviceInfo(id, resource) {
      calls.push(`${id}:${resource}`);
      if (id === "offline") throw new Error("设备离线");
      return Response.json([{ port: 5173 }]);
    },
  } as Pick<DeckHttpPort, "deviceInfo"> as DeckHttpPort;
  const server = await startDaemonHttp({ dataDir: dir, deps: { deck } as HttpDeps });
  try {
    const base = `${server.baseUrl}/api/deck/devices/`;
    const headers = { authorization: `Bearer ${server.token}` };
    expect((await fetch(`${base}mac/thumbnail`)).status).toBe(401);
    expect((await fetch(`${base}mac/services`, { method: "POST", headers })).status).toBe(405);
    expect((await fetch(`${base}%EF%/services`, { headers })).status).toBe(400);
    expect((await fetch(`${base}mac/unknown`, { headers })).status).toBe(404);
    expect((await fetch(`${base}offline/thumbnail`, { headers })).status).toBe(409);
    expect(await (await fetch(`${base}Mac%20A/services`, { headers })).json()).toEqual([{ port: 5173 }]);
    expect(calls).toEqual(["offline:thumbnail", "Mac A:services"]);
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
