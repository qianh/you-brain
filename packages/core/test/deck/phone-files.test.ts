import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeyPair, signTunnelTranscript, type CmdFrame } from "@you-brain/protocol";

import { PHONE_FILE_CHUNK_BYTES, PHONE_FILE_TTL_MS, PhoneFiles, phoneFileLink } from "../../src/deck/phone-files.js";
import { PeerPins, TunnelClient, TunnelHost } from "../../src/dispatch/tunnel.js";
import type { DeckHttpPort, HttpDeps } from "../../src/http/deps.js";
import { startDaemonHttp } from "../../src/http/server.js";

const PHONE = "android-1";

describe("发文件到手机", () => {
  let dir = "";
  let now = 1_000_000;
  let blocked: string | null = null;
  let notifyError: Error | null = null;
  let notified: Array<{ id: string; deviceId: string; name: string; size: number }> = [];
  let files!: PhoneFiles;
  const box = () => join(dir, "box");
  const source = async (name: string, data: string | Uint8Array) => {
    await writeFile(join(dir, name), data);
    return join(dir, name);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ub-phone-files-"));
    now = Date.now();
    blocked = null;
    notifyError = null;
    notified = [];
    files = new PhoneFiles({
      dir: box(),
      now: () => now,
      blocked: async () => blocked,
      notify: async (offer) => {
        if (notifyError) throw notifyError;
        notified.push(offer);
      },
    });
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("经真实加密隧道分块取回，内容一致，回报后删除副本", async () => {
    const data = new Uint8Array(PHONE_FILE_CHUNK_BYTES + 4321).map((_, i) => (i * 31) % 256);
    const path = await source("报告 1.apk", data);
    const offer = await files.send(PHONE, path);
    expect(notified).toEqual([{ id: offer.id, deviceId: PHONE, name: "报告 1.apk", size: data.length }]);
    // 发送后改原文件，不影响手机收到的内容。
    await writeFile(path, "changed");

    const key = generateKeyPair();
    let client!: TunnelClient;
    const host = new TunnelHost({
      deviceId: "mac",
      authorize: async () => ({ ok: true, sender: { deviceId: PHONE, name: "手机", publicKey: "k" } }),
      signTranscript: async (text) => signTunnelTranscript(key.privateKey, text),
      localUrl: async () => "http://127.0.0.1:1/",
      pairCredential: async () => null,
      deviceFile: (sender, target) => files.serve(sender.deviceId, target),
      send: async (_to, sid, frame) => void queueMicrotask(() => client.onFrame("mac", sid, frame)),
    });
    client = new TunnelClient({
      deviceId: PHONE,
      dispatch: async (to, kind, args) =>
        host.open({ t: "cmd", cmdId: "c", from: PHONE, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
      send: async (_to, sid, frame) => void queueMicrotask(() => host.onFrame(PHONE, sid, frame)),
      peerKey: () => key.publicKey,
      pins: new PeerPins(dir),
    });
    try {
      const session = await client.session("mac");
      const get = (query: string, method = "GET") =>
        session.fetch(`/files/${offer.id}?${query}`, { method, headers: [], target: "device" });
      const parts: Buffer[] = [];
      let size = 0;
      for (let offset = 0; offset < data.length; offset += parts.at(-1)!.length) {
        const response = await get(`offset=${offset}`);
        expect(response.status).toBe(200);
        expect(decodeURIComponent(response.headers.get("x-file-name")!)).toBe("报告 1.apk");
        size = Number(response.headers.get("x-file-size"));
        parts.push(Buffer.from(await response.arrayBuffer()));
      }
      expect(parts.length).toBe(2);
      expect(size).toBe(data.length);
      expect(Buffer.concat(parts).equals(Buffer.from(data))).toBe(true);
      expect((await files.get(offer.id))?.state).toBe("receiving");
      await expect(get("offset=0", "POST")).rejects.toThrow();

      expect((await get("done=1")).status).toBe(204);
      expect(await files.get(offer.id)).toMatchObject({ state: "received", sent: data.length });
      expect((await readdir(box())).filter((name) => name.endsWith(".bin"))).toEqual([]);
      expect((await get("offset=0")).status).toBe(410);
    } finally {
      client.closeAll();
      host.closeAll();
    }
  });

  it("只有收件的手机能取，编号和位置不合法一律拒绝", async () => {
    const offer = await files.send(PHONE, await source("a.txt", "hello"));
    expect((await files.serve("android-2", `/files/${offer.id}?offset=0`)).status).toBe(404);
    expect((await files.serve("android-2", `/files/${offer.id}?done=1`)).status).toBe(404);
    expect((await files.serve(PHONE, "/files/../../a.txt?offset=0")).status).toBe(404);
    expect((await files.serve(PHONE, `/files/${offer.id}?offset=6`)).status).toBe(416);
    expect((await files.serve(PHONE, `/files/${offer.id}?offset=-1`)).status).toBe(416);
    expect((await files.get(offer.id))?.state).toBe("waiting");
  });

  it("不能发送时说明原因，且不留下副本", async () => {
    const path = await source("a.txt", "hello");
    await expect(files.send("mac-1", path)).rejects.toThrow("只能发送到手机");
    await expect(files.send(PHONE, "a.txt")).rejects.toThrow("绝对路径");
    await expect(files.send(PHONE, join(dir, "none"))).rejects.toThrow("找不到");
    await expect(files.send(PHONE, dir)).rejects.toThrow("普通文件");
    blocked = "本机还没信任这台手机";
    await expect(files.send(PHONE, path)).rejects.toThrow("还没信任");
    blocked = null;
    notifyError = new Error("没连上中转");
    await expect(files.send(PHONE, path)).rejects.toThrow("没连上中转");
    expect(await readdir(box())).toEqual([]);
  });

  it("重启后仍能继续取，过期的不用等下次发送也会清理", async () => {
    const path = await source("a.txt", "hello");
    const old = await files.send(PHONE, path);
    files = new PhoneFiles({ dir: box(), now: () => now, blocked: async () => null, notify: async () => undefined });
    expect(await (await files.serve(PHONE, `/files/${old.id}?offset=1`)).text()).toBe("ello");
    now += PHONE_FILE_TTL_MS + 1;
    expect((await files.serve(PHONE, `/files/${old.id}?offset=0`)).status).toBe(404);
    files.start();
    try {
      for (let i = 0; i < 100 && (await readdir(box())).length > 0; i += 1) await Bun.sleep(10);
      expect(await readdir(box())).toEqual([]);
    } finally {
      files.stop();
    }
  });

  it("通知链接与安卓端解析格式一致", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(phoneFileLink({ id, deviceId: PHONE, size: 42 })).toBe(`ubrain://file/${id}?to=android-1&size=42`);
  });

  it("本机接口要求授权，失败原因原样返回", async () => {
    const deck = {
      sendPhoneFile: (deviceId: string, path: string) => files.send(deviceId, path),
      phoneFile: (id: string) => files.get(id),
    } as DeckHttpPort;
    const server = await startDaemonHttp({ dataDir: dir, deps: { deck } as HttpDeps });
    try {
      const url = `${server.baseUrl}/api/deck/devices/${PHONE}/files`;
      const headers = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };
      const body = JSON.stringify({ path: await source("a.txt", "hello") });
      expect((await fetch(url, { method: "POST", body })).status).toBe(401);
      const sent = (await (await fetch(url, { method: "POST", headers, body })).json()) as { id: string };
      expect(await (await fetch(`${server.baseUrl}/api/deck/phone-files/${sent.id}`, { headers })).json()).toMatchObject({ state: "waiting", size: 5 });
      blocked = "本机还没信任这台手机";
      const refused = await fetch(url, { method: "POST", headers, body });
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("还没信任");
    } finally {
      await server.stop();
    }
  });
});
