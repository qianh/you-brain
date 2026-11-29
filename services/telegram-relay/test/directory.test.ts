import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

import { directoryPeers, mergeEnrolled, parseRelayDirectory } from "../src/directory.js";
import type { EnrolledMap } from "../src/enroll.js";
import { startRelayServer, type RelayServer } from "../src/server.js";

const KEY = "relay-key-0123456789abcdef";
const PEER_SECRET = "peer-secret-0123456789abcdef";
const DIRECTORY = "cn|国内|https://cn.example.com:8443;us|海外|https://us.example.com";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function device(tokenHash: string, createdAt: number, revokedAt?: number) {
  return { name: "Mac", tokenHash, publicKey: "pk", createdAt, ...(revokedAt !== undefined ? { revokedAt } : {}) };
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > 5_000) throw new Error(`超时：${label}`);
    await Bun.sleep(10);
  }
}

describe("中转目录", () => {
  it("解析目录：推荐、本机识别、格式错误报错", () => {
    const parsed = parseRelayDirectory(DIRECTORY, "us", "https://cn.example.com:8443/");
    expect(parsed).toEqual({
      relays: [
        { id: "cn", label: "国内", url: "https://cn.example.com:8443" },
        { id: "us", label: "海外", url: "https://us.example.com" },
      ],
      default: "us",
      self: "cn",
    });
    expect(directoryPeers(parsed).map((peer) => peer.id)).toEqual(["us"]);
    expect(parseRelayDirectory(DIRECTORY, "", "")?.default).toBe("cn");
    expect(parseRelayDirectory(DIRECTORY, "", "")?.self).toBeNull();
    expect(directoryPeers(parseRelayDirectory(DIRECTORY, "", ""))).toEqual([]);
    expect(parseRelayDirectory("  ", "", "")).toBeNull();
    expect(() => parseRelayDirectory("cn|国内|http://cn.example.com", "", "")).toThrow("格式不对");
    expect(() => parseRelayDirectory("CN|国内|https://cn.example.com", "", "")).toThrow("格式不对");
    expect(() => parseRelayDirectory("cn|国内|https://a.com;cn|又一个|https://b.com", "", "")).toThrow("重复");
    expect(() => parseRelayDirectory(DIRECTORY, "jp", "")).toThrow("不在目录里");
  });

  it("合并入网记录：补缺、吊销不可复活、重新入网以新者为准", () => {
    const local: EnrolledMap = { a: device(HASH_A, 100), c: device(HASH_A, 100, 500), d: device(HASH_A, 300) };
    const remote: EnrolledMap = {
      a: device(HASH_A, 100, 200), // 对端吊销了
      b: device(HASH_B, 150), // 只在对端入网
      c: device(HASH_A, 100), // 对端还没吊销：不能复活
      d: device(HASH_B, 200), // 对端是更早的旧令牌：保留本机较新的
      bad: { name: "x" } as never,
    };
    const { merged, changed } = mergeEnrolled(local, remote);
    expect(changed).toBe(true);
    expect(merged.a?.revokedAt).toBe(200);
    expect(merged.b?.tokenHash).toBe(HASH_B);
    expect(merged.c?.revokedAt).toBe(500);
    expect(merged.d?.tokenHash).toBe(HASH_A);
    expect(merged.bad).toBeUndefined();
    expect(mergeEnrolled(merged, merged).changed).toBe(false);
    // 对端重新入网（更晚）：换成新令牌。
    expect(mergeEnrolled({ d: device(HASH_A, 300) }, { d: device(HASH_B, 400) }).merged.d?.tokenHash).toBe(HASH_B);
  });

  it("两台中转互相同步入网记录：在一台入网，凭同一令牌能连另一台；state 带目录", async () => {
    const dirs = [await mkdtemp(join(tmpdir(), "ub-relay-cn-")), await mkdtemp(join(tmpdir(), "ub-relay-us-"))];
    const ports = new Map<string, number>();
    // 目录里是 https 公网地址，测试里映射到本机端口。
    const peerFetch = (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      const port = ports.get(parsed.origin);
      return fetch(`http://127.0.0.1:${port}${parsed.pathname}`, init);
    };
    const start = (dataDir: string, origin: string): Promise<RelayServer> =>
      startRelayServer({
        port: 0,
        host: "127.0.0.1",
        relayKey: KEY,
        dataDir,
        publicOrigin: origin,
        directory: parseRelayDirectory(DIRECTORY, "cn", origin),
        peerSecret: PEER_SECRET,
        peerSyncMs: 50,
        peerFetch,
      });
    const cn = await start(dirs[0]!, "https://cn.example.com:8443");
    ports.set("https://cn.example.com:8443", cn.port);
    const us = await start(dirs[1]!, "https://us.example.com");
    ports.set("https://us.example.com", us.port);
    try {
      // /peer 只认共享密钥。
      expect((await fetch(`http://127.0.0.1:${us.port}/peer/enrolled`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${us.port}/peer/enrolled`, { headers: { Authorization: `Bearer ${KEY}` } })).status).toBe(401);

      const invite = (await (await fetch(`http://127.0.0.1:${us.port}/admin/invite`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` } })).json()) as {
        code: string;
      };
      const publicKey = Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" })).toString("base64url");
      const enrolled = await fetch(`http://127.0.0.1:${us.port}/enroll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: invite.code, deviceId: "device-sync-0001", name: "Mac", publicKey }),
      });
      const { token } = (await enrolled.json()) as { token: string };

      const check = () => fetch(`http://127.0.0.1:${cn.port}/check`, { headers: { Authorization: `Bearer ${token}` } });
      await waitFor(async () => (await check()).status === 200, "国内中转同步到入网记录");

      const frames: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${cn.port}/connect?device=device-sync-0001&name=Mac`, { headers: { Authorization: `Bearer ${token}` } });
      ws.addEventListener("message", (event) => {
        if (typeof event.data === "string" && event.data !== "pong") frames.push(JSON.parse(event.data) as Record<string, unknown>);
      });
      await waitFor(() => frames.some((frame) => frame.t === "state"), "收到 state");
      expect(frames.find((frame) => frame.t === "state")?.directory).toEqual({
        relays: [
          { id: "cn", label: "国内", url: "https://cn.example.com:8443" },
          { id: "us", label: "海外", url: "https://us.example.com" },
        ],
        default: "cn",
        self: "cn",
      });
      ws.close();
    } finally {
      await cn.stop();
      await us.stop();
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    }
  });
});
