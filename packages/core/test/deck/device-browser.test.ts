import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import type { Server } from "bun";

import { TUNNEL_RESET_FRAME, generateKeyPair, signTunnelTranscript, type CmdFrame } from "@you-brain/protocol";

import { DeviceBrowsers, parseSocksRequest, startSocksProxy, stablePort } from "../../src/deck/device-browser.js";
import { bookmarksFile, importBookmarks, readMainBookmarks, startPageHtml } from "../../src/deck/device-browser-links.js";
import { requestDeviceInfo } from "../../src/deck/device-overview.js";
import { DeckService } from "../../src/deck/service.js";
import { PeerPins, TunnelClient, TunnelHost, formatNetTarget, parseNetTarget, type TunnelHostOptions, type TunnelPermits } from "../../src/dispatch/tunnel.js";

const A = "device-a";
const B = "device-b";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 对端 B 本机上的一个 TCP 服务：echo 回所有字节，前面加上 "B:" 标记，证明连到的是 B 的服务。 */
async function echoServer(): Promise<number> {
  const server = createServer((socket) => {
    socket.write("B:");
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as { port: number }).port;
}

async function pair(permits: TunnelPermits = { view: false, browse: true }, deviceInfo?: TunnelHostOptions["deviceInfo"]) {
  const dir = await mkdtemp(join(tmpdir(), "ub-browser-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const bKey = generateKeyPair();
  let host!: TunnelHost;
  let client!: TunnelClient;
  const current = { permits };
  host = new TunnelHost({
    deviceId: B,
    authorize: async () => ({ ok: true, sender: { deviceId: A, name: "A", publicKey: "unused" } }),
    permits: async () => current.permits,
    signTranscript: async (transcript) => signTunnelTranscript(bKey.privateKey, transcript),
    localUrl: async () => "http://127.0.0.1:9/",
    pairCredential: async () => "test-only",
    ...(deviceInfo ? { deviceInfo } : {}),
    send: async (_to, sid, data) => {
      queueMicrotask(() => {
        const known = client.onFrame(B, sid, data);
        if (!known && data !== TUNNEL_RESET_FRAME) host.onFrame(A, sid, TUNNEL_RESET_FRAME);
      });
    },
  });
  client = new TunnelClient({
    deviceId: A,
    lan: false,
    dispatch: async (to, kind, args) => host.open({ t: "cmd", cmdId: "c", from: A, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
    send: async (_to, sid, data) => {
      queueMicrotask(() => {
        const known = host.onFrame(A, sid, data);
        if (!known && data !== TUNNEL_RESET_FRAME) client.onFrame(B, sid, TUNNEL_RESET_FRAME);
      });
    },
    peerKey: () => bKey.publicKey,
    pins: new PeerPins(dir),
  });
  cleanups.push(() => {
    client.closeAll();
    host.closeAll();
  });
  return { host, client, dir, current };
}

/** 最小 SOCKS5 客户端：按域名 CONNECT，返回已建立的连接（或应答码）。 */
function socksConnect(proxyPort: number, host: string, port: number): Promise<{ socket: Socket; code: number }> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1");
    let stage = 0;
    let buffer = Buffer.alloc(0);
    socket.once("error", reject);
    socket.on("connect", () => socket.write(Buffer.from([5, 1, 0])));
    const onData = (data: Buffer): void => {
      buffer = Buffer.concat([buffer, data]);
      if (stage === 0 && buffer.length >= 2) {
        buffer = buffer.subarray(2);
        stage = 1;
        const name = Buffer.from(host);
        const portBytes = Buffer.alloc(2);
        portBytes.writeUInt16BE(port);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, portBytes]));
      }
      if (stage === 1 && buffer.length >= 10) {
        socket.off("data", onData);
        const code = buffer[1]!;
        const rest = buffer.subarray(10);
        if (rest.length > 0) socket.unshift(rest);
        resolve({ socket, code });
      }
    };
    socket.on("data", onData);
  });
}

function readExactly(socket: Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let total = 0;
    const onData = (data: Buffer): void => {
      parts.push(data);
      total += data.length;
      if (total >= size) {
        socket.off("data", onData);
        resolve(Buffer.concat(parts).subarray(0, size));
      }
    };
    socket.on("data", onData);
    socket.once("close", () => (total < size ? reject(new Error(`连接提前关闭，只收到 ${total} 字节`)) : undefined));
  });
}

describe("设备浏览器：隧道 net 连接", () => {
  it("经 SOCKS5 以域名 localhost 连到对端本机的服务，双向原样传字节（含 2 MB 大块）", async () => {
    const port = await echoServer();
    const { client } = await pair();
    const proxy = await startSocksProxy({ port: 0, connect: async (host, target) => {
      const session = await client.session(B);
      const socket = session.net(host, target);
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", (() => resolve()) as (event: never) => void);
        socket.addEventListener("error", ((event: { message?: string }) => reject(new Error(event.message ?? "失败"))) as (event: never) => void);
      });
      return socket;
    } });
    cleanups.push(() => proxy.stop());

    const { socket, code } = await socksConnect(proxy.port, "localhost", port);
    cleanups.push(() => socket.destroy());
    expect(code).toBe(0);
    expect((await readExactly(socket, 2)).toString()).toBe("B:");
    socket.write("hello");
    expect((await readExactly(socket, 5)).toString()).toBe("hello");

    const big = Buffer.alloc(2 * 1024 * 1024);
    for (let index = 0; index < big.length; index += 1) big[index] = (index * 31) & 0xff;
    const received = readExactly(socket, big.length);
    socket.write(big);
    expect((await received).equals(big)).toBe(true);
  });

  it("对端没开放设备浏览器时拒绝 net 连接，SOCKS 回非 0 应答", async () => {
    const port = await echoServer();
    const { client } = await pair({ view: true, browse: false });
    const session = await client.session(B);
    const socket = session.net("127.0.0.1", port);
    const error = await new Promise<string>((resolve) => {
      socket.addEventListener("error", ((event: { message?: string }) => resolve(event.message ?? "")) as (event: never) => void);
      socket.addEventListener("open", (() => resolve("opened")) as (event: never) => void);
    });
    expect(error).toBe("本机没有开放设备浏览器");
  });

  it("只开放设备浏览器时，T3 请求被拒", async () => {
    const { client } = await pair({ view: false, browse: true });
    const session = await client.session(B);
    await expect(session.fetch("/", { method: "GET", headers: [] })).rejects.toThrow("本机没有开放 T3 查看");
    expect(await session.pair()).toBeNull();
    await expect(requestDeviceInfo(session, "services")).rejects.toThrow("请先更新");
  });

  it("设备总览只允许两种读取，复用隧道但不授权 T3 或配对", async () => {
    const calls: string[] = [];
    const { client } = await pair({ view: false, browse: false }, async (sender, resource) => {
      calls.push(`${sender.deviceId}:${resource}`);
      return resource === "services" ? Response.json([{ port: 5173 }]) : new Response("bad-png");
    });
    const session = await client.session(B);
    await expect(session.fetch("/", { method: "GET", headers: [] })).rejects.toThrow("本机没有开放 T3 查看");
    expect(await session.pair()).toBeNull();
    await expect(session.fetch("/services", { method: "POST", target: "device", headers: [] })).rejects.toThrow("无效");
    await expect(session.fetch("/unknown", { method: "GET", target: "device", headers: [] })).rejects.toThrow("无效");
    const result = await requestDeviceInfo(session, "services");
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual([{ port: 5173 }]);
    await expect(requestDeviceInfo(session, "thumbnail")).rejects.toThrow("预览图无效");
    expect(calls).toEqual([`${A}:services`, `${A}:thumbnail`]);
  });

  it("目标端口没有服务时回错误，不挂住", async () => {
    const { client } = await pair();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const freePort = (holder.address() as { port: number }).port;
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    const session = await client.session(B);
    const socket = session.net("127.0.0.1", freePort);
    const result = await new Promise<string>((resolve) => {
      socket.addEventListener("error", ((event: { message?: string }) => resolve(event.message ?? "")) as (event: never) => void);
      socket.addEventListener("open", (() => resolve("opened")) as (event: never) => void);
    });
    expect(result).toContain("连不上");
  });

  it("策略收回设备浏览器后，已有会话被关掉", async () => {
    const { client, host } = await pair();
    const session = await client.session(B);
    expect(host.size()).toBe(1);
    host.restrict({ view: false, browse: false });
    expect(host.size()).toBe(0);
    await Bun.sleep(10);
    expect(session.closed).toBe(true);
  });
});

describe("设备浏览器：拉起 Chrome", () => {
  it("带上 SOCKS 代理与 <-loopback>，配置目录按设备独立并写入设备名和主题色", async () => {
    const { client, dir } = await pair();
    const launches: Array<{ binary: string; args: string[] }> = [];
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (deviceId) => client.session(deviceId),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      bookmarkSource: null,
      launch: (binary, args) => launches.push({ binary, args }),
    });
    cleanups.push(() => browsers.stop());

    const result = await browsers.open(B, "Mac B", "localhost:3000");
    expect(result.browser).toBe("Google Chrome");
    expect(result.restartRequired).toBe(false);
    const args = launches[0]!.args;
    expect(args).toContain(`--proxy-server=socks5://127.0.0.1:${result.port}`);
    expect(args).toContain("--proxy-bypass-list=<-loopback>");
    expect(args.at(-1)).toBe("http://localhost:3000/");
    const profileArg = args.find((arg) => arg.startsWith("--user-data-dir="))!;
    const profile = profileArg.slice("--user-data-dir=".length);
    const prefs = JSON.parse(await readFile(join(profile, "Default", "Preferences"), "utf8"));
    expect(prefs.profile.name).toBe("Mac B");
    expect(typeof prefs.browser.theme.user_color2).toBe("number");
    const state = JSON.parse(await readFile(join(profile, "Local State"), "utf8"));
    expect(state.profile.info_cache.Default.name).toBe("Mac B");

    // 再开一次：复用同一个代理端口。
    const again = await browsers.open(B, "Mac B");
    expect(again.port).toBe(result.port);
    const startUrl = launches[1]!.args.at(-1)!;
    expect(startUrl).toBe(pathToFileURL(join(profile, "u-brain-start.html")).href);
    // 对端没提供设备总览时，开始页注明原因而不是打不开。
    expect(await readFile(join(profile, "u-brain-start.html"), "utf8")).toContain("读取失败");
  });

  it("本机没有 Chrome 时给出原因", async () => {
    const { client, dir } = await pair();
    const browsers = new DeviceBrowsers({ dataDir: dir, tunnel: (id) => client.session(id), findBrowser: () => null, launch: () => undefined });
    await expect(browsers.open(B, "Mac B")).rejects.toThrow("没有找到 Chrome");
  });

  it("本机重启后无需重开浏览器：restore 自动恢复原 SOCKS5 监听（含历史目录按 peers.json 迁移）", async () => {
    const echoPort = await echoServer();
    const { client, dir } = await pair();
    const launches: Array<{ binary: string; args: string[] }> = [];
    const first = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (deviceId) => client.session(deviceId),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      bookmarkSource: null,
      launch: (binary, args) => launches.push({ binary, args }),
    });
    const opened = await first.open(B, "Mac B");
    const profile = launches[0]!.args.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    expect((await readFile(join(profile, "u-brain-device-id"), "utf8")).trim()).toBe(B);

    // 1. 模拟本机 daemon 重启：停止旧代理，新建实例仅调用 restore()，不调 open()
    await first.stop();
    const restarted = new DeviceBrowsers({ dataDir: dir, tunnel: (deviceId) => client.session(deviceId) });
    cleanups.push(() => restarted.stop());
    expect(await restarted.restore()).toBe(1);
    // 幂等：再调一次不重复起代理
    expect(await restarted.restore()).toBe(0);

    const conn1 = await socksConnect(opened.port, "localhost", echoPort);
    cleanups.push(() => conn1.socket.destroy());
    expect(conn1.code).toBe(0);
    expect((await readExactly(conn1.socket, 2)).toString()).toBe("B:");

    // 2. 模拟旧版历史目录（没有 u-brain-device-id，仅留 u-brain-proxy-port 与 dispatch/peers.json）
    await restarted.stop();
    await rm(join(profile, "u-brain-device-id"));
    const legacyRestored = new DeviceBrowsers({ dataDir: dir, tunnel: (deviceId) => client.session(deviceId) });
    cleanups.push(() => legacyRestored.stop());
    expect(await legacyRestored.restore()).toBe(1);
    expect((await readFile(join(profile, "u-brain-device-id"), "utf8")).trim()).toBe(B);

    const conn2 = await socksConnect(opened.port, "localhost", echoPort);
    cleanups.push(() => conn2.socket.destroy());
    expect(conn2.code).toBe(0);
    expect((await readExactly(conn2.socket, 2)).toString()).toBe("B:");
  });

  it("对端重启（收到 reset）后，同一设备浏览器代理端口自动重新握手并无缝恢复", async () => {
    const echoPort = await echoServer();
    const { host, client, dir } = await pair();
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (deviceId) => client.session(deviceId),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      bookmarkSource: null,
      launch: () => undefined,
    });
    cleanups.push(() => browsers.stop());
    const opened = await browsers.open(B, "Mac B");

    const before = await socksConnect(opened.port, "localhost", echoPort);
    cleanups.push(() => before.socket.destroy());
    expect(before.code).toBe(0);
    expect((await readExactly(before.socket, 2)).toString()).toBe("B:");

    // 模拟对端重启：清空对端会话表，旧会话收到 reset 后自动重连，单次请求直接成功
    host.closeAll();
    const after = await socksConnect(opened.port, "localhost", echoPort);
    cleanups.push(() => after.socket.destroy());
    expect(after.code).toBe(0);
    expect((await readExactly(after.socket, 2)).toString()).toBe("B:");
    after.socket.write("ok");
    expect((await readExactly(after.socket, 2)).toString()).toBe("ok");
  });

  it("对端静默无响应（不回 reset）超时后自动关掉僵死会话并切新会话恢复", async () => {
    const echoPort = await echoServer();
    const dir = await mkdtemp(join(tmpdir(), "ub-browser-silent-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const bKey = generateKeyPair();
    let silent = false;
    let host!: TunnelHost;
    let client!: TunnelClient;
    host = new TunnelHost({
      deviceId: B,
      authorize: async () => ({ ok: true, sender: { deviceId: A, name: "A", publicKey: "unused" } }),
      permits: async () => ({ view: false, browse: true }),
      signTranscript: async (transcript) => signTunnelTranscript(bKey.privateKey, transcript),
      localUrl: async () => "http://127.0.0.1:9/",
      pairCredential: async () => null,
      send: async (_to, sid, data) => {
        if (silent) return;
        queueMicrotask(() => client.onFrame(B, sid, data));
      },
    });
    client = new TunnelClient({
      deviceId: A,
      lan: false,
      dispatch: async (to, kind, args) => host.open({ t: "cmd", cmdId: "c", from: A, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
      send: async (_to, sid, data) => {
        if (silent) return;
        queueMicrotask(() => host.onFrame(A, sid, data));
      },
      peerKey: () => bKey.publicKey,
      pins: new PeerPins(dir),
    });
    cleanups.push(() => {
      client.closeAll();
      host.closeAll();
    });
    let calls = 0;
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      openTimeoutMs: 80,
      tunnel: async (deviceId) => {
        calls += 1;
        if (calls >= 3) silent = false;
        return client.session(deviceId);
      },
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      bookmarkSource: null,
      launch: () => undefined,
    });
    cleanups.push(() => browsers.stop());
    const opened = await browsers.open(B, "Mac B");
    // 模拟旧会话静默死链，超 80ms 后关掉旧会话并在重试握手时恢复网络
    silent = true;
    const conn = await socksConnect(opened.port, "localhost", echoPort);
    cleanups.push(() => conn.socket.destroy());
    expect(conn.code).toBe(0);
    expect((await readExactly(conn.socket, 2)).toString()).toBe("B:");
  });
});

describe("远程 T3 与设备总览：本机与对端重启恢复", () => {
  it("本机重启后 restoreT3DeviceProxies 恢复远端 T3 本地端口；对端重启后 HTTP / WS / 配对 / 设备总览自动重连", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ub-deck-remote-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const t3: Server<undefined> = Bun.serve<undefined, never>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        const url = new URL(request.url);
        if (url.pathname === "/ws") return server.upgrade(request) ? undefined : new Response("bad", { status: 400 });
        if (url.pathname === "/api/auth/session") return Response.json({ authenticated: true });
        return new Response(`ok:${url.pathname}`);
      },
      websocket: {
        message(socket, message) {
          socket.send(`ws:${String(message)}`);
        },
      },
    });
    cleanups.push(() => t3.stop(true));

    const bKey = generateKeyPair();
    let host!: TunnelHost;
    let client!: TunnelClient;
    host = new TunnelHost({
      deviceId: B,
      authorize: async () => ({ ok: true, sender: { deviceId: A, name: "A", publicKey: "unused" } }),
      permits: async () => ({ view: true, browse: true }),
      deviceInfo: async (_sender, resource) => Response.json([{ resource }]),
      signTranscript: async (transcript) => signTunnelTranscript(bKey.privateKey, transcript),
      localUrl: async () => `http://127.0.0.1:${t3.port}/`,
      pairCredential: async () => "fresh-cred",
      send: async (_to, sid, data) => {
        queueMicrotask(() => {
          const known = client.onFrame(B, sid, data);
          if (!known && data !== TUNNEL_RESET_FRAME) host.onFrame(A, sid, TUNNEL_RESET_FRAME);
        });
      },
    });
    client = new TunnelClient({
      deviceId: A,
      lan: false,
      dispatch: async (to, kind, args) => host.open({ t: "cmd", cmdId: "c", from: A, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
      send: async (_to, sid, data) => {
        queueMicrotask(() => {
          const known = host.onFrame(A, sid, data);
          if (!known && data !== TUNNEL_RESET_FRAME) client.onFrame(B, sid, TUNNEL_RESET_FRAME);
        });
      },
      peerKey: () => bKey.publicKey,
      pins: new PeerPins(dir),
    });
    cleanups.push(() => {
      client.closeAll();
      host.closeAll();
    });

    const makeDeck = () =>
      new DeckService({
        dataDir: dir,
        homeDir: dir,
        warmDsh: false,
        t3Tunnel: (deviceId) => client.session(deviceId),
      });

    const first = makeDeck();
    const frameUrl = await first.t3DeviceFrame(B);
    expect(await (await fetch(`${frameUrl}hello`)).text()).toBe("ok:/hello");
    // 等待记录文件落盘
    await Bun.sleep(20);
    first.stop();

    // 1. 模拟本机重启：未再调 t3DeviceFrame，restoreT3DeviceProxies 后原 frameUrl 立即可用
    const restarted = makeDeck();
    cleanups.push(() => restarted.stop());
    expect(await restarted.restoreT3DeviceProxies()).toBe(1);
    expect(await (await fetch(`${frameUrl}after-local-restart`)).text()).toBe("ok:/after-local-restart");

    // 2. 模拟对端重启：旧会话被清空，HTTP、WebSocket、deviceInfo 均一次自动重连成功
    host.closeAll();
    expect(await (await fetch(`${frameUrl}after-peer-restart`)).text()).toBe("ok:/after-peer-restart");

    host.closeAll();
    const info = await restarted.deviceInfo(B, "services");
    expect(await info.json()).toEqual([{ resource: "services" }]);

    host.closeAll();
    const wsUrl = frameUrl.replace(/^http/u, "ws") + "ws";
    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error("ws timeout")), 3_000);
      ws.addEventListener("open", () => ws.send("ping"));
      ws.addEventListener("message", (event) => {
        clearTimeout(timer);
        ws.close();
        resolve(String(event.data));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("ws error"));
      });
    });
    expect(reply).toBe("ws:ping");
  });
});

describe("设备浏览器：解析", () => {
  it("net 目标地址", () => {
    expect(parseNetTarget("localhost:3000")).toEqual({ host: "localhost", port: 3000 });
    expect(parseNetTarget("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
    expect(parseNetTarget(formatNetTarget("0:0:0:0:0:0:0:1", 443))).toEqual({ host: "0:0:0:0:0:0:0:1", port: 443 });
    expect(parseNetTarget("/etc/passwd")).toBeNull();
    expect(parseNetTarget("a:0")).toBeNull();
    expect(parseNetTarget("a:70000")).toBeNull();
  });

  it("SOCKS5 CONNECT 请求（IPv4 / 域名 / IPv6 / 不支持的命令）", () => {
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x0b, 0xb8]))).toEqual({ host: "127.0.0.1", port: 3000, length: 10 });
    const name = Buffer.from("localhost");
    expect(parseSocksRequest(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, 80])]))).toEqual({ host: "localhost", port: 80, length: 16 });
    const v6 = Buffer.alloc(22);
    v6.set([5, 1, 0, 4]);
    v6[19] = 1;
    v6.writeUInt16BE(8080, 20);
    expect(parseSocksRequest(v6)).toEqual({ host: "0:0:0:0:0:0:0:1", port: 8080, length: 22 });
    expect(parseSocksRequest(Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 80]))).toEqual({ error: 7 });
    expect(parseSocksRequest(Buffer.from([5, 1, 0, 3]))).toBeNull();
  });

  it("端口按设备稳定、说明页不走网络", () => {
    expect(stablePort("x")).toBe(stablePort("x"));
    expect(stablePort("x")).toBeGreaterThanOrEqual(41_000);
    expect(stablePort("x")).toBeLessThan(49_000);
    const html = startPageHtml({ deviceName: "<Mac>", color: 0xff2e7d32, services: { items: [] }, bookmarks: null });
    expect(html).not.toContain("<Mac>");
    expect(html).not.toMatch(/(?:src|href)="https?:/u);
  });
});

describe("设备浏览器：书签与开始页", () => {
  const url = (name: string, href: string) => ({ type: "url", name, url: href });
  const folder = (name: string, children: unknown[]) => ({ type: "folder", name, children });
  const bookmarkJson = (bar: unknown[], other: unknown[] = []) =>
    JSON.stringify({ checksum: "x", roots: { bookmark_bar: folder("书签栏", bar), other: folder("其他书签", other), synced: folder("移动设备书签", []) }, version: 1 });

  async function mainChrome() {
    const root = await mkdtemp(join(tmpdir(), "ub-main-chrome-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "Local State"), JSON.stringify({ profile: { last_used: "Profile 1" } }));
    await mkdir(join(root, "Default"), { recursive: true });
    await writeFile(join(root, "Default", "Bookmarks"), bookmarkJson([url("别的配置", "https://not-me.example.com/")]));
    await mkdir(join(root, "Profile 1"), { recursive: true });
    await writeFile(join(root, "Profile 1", "Bookmarks"), bookmarkJson([url("本地", "http://localhost:5173/")]));
    await writeFile(
      join(root, "Profile 1", "AccountBookmarks"),
      bookmarkJson(
        [url("GitHub", "https://github.com/"), url("坏", "javascript:alert(1)"), folder("工作", [url("Jira", "https://jira.example.com/browse"), folder("空", [])])],
        [url("文档", "https://docs.example.com/")],
      ),
    );
    return root;
  }

  it("首次启动导入最近使用配置的书签（本地 + 账号），打开书签栏；开始页列出对端服务和最新书签；之后不覆盖用户的修改", async () => {
    const source = await mainChrome();
    const { client, dir } = await pair({ view: false, browse: true }, async () =>
      Response.json([{ pid: 1, port: 3000, host: "127.0.0.1", command: "node", project: "<app>" }]),
    );
    const launches: string[][] = [];
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (id) => client.session(id),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      launch: (_binary, args) => launches.push(args),
      bookmarkSource: source,
    });
    cleanups.push(() => browsers.stop());

    await browsers.open(B, "Mac B");
    const profile = launches[0]!.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    const startFile = join(profile, "u-brain-start.html");
    expect(launches[0]!.at(-1)).toBe(pathToFileURL(startFile).href);

    const written = JSON.parse(await readFile(join(profile, "Default", "Bookmarks"), "utf8"));
    const bar = written.roots.bookmark_bar.children;
    expect(bar.map((node: { name: string }) => node.name)).toEqual(["设备首页", "本地", "GitHub", "工作"]);
    expect(bar[0].url).toBe(pathToFileURL(startFile).href);
    expect(bar[3].children.map((node: { name: string }) => node.name)).toEqual(["Jira"]);
    expect(written.roots.other.children.map((node: { name: string }) => node.name)).toEqual(["文档"]);
    expect(written.roots.bookmark_bar.guid).toBe("0bc5d13f-2cba-5d74-951f-3f233fe6c908");
    expect(JSON.stringify(written)).not.toContain("javascript:");
    expect(JSON.stringify(written)).not.toContain("not-me");
    const ids = JSON.stringify(written).match(/"id":"\d+"/gu)!;
    expect(ids.length).toBe(9);
    expect(new Set(ids).size).toBe(ids.length);
    const prefs = JSON.parse(await readFile(join(profile, "Default", "Preferences"), "utf8"));
    expect(prefs.bookmark_bar.show_on_all_tabs).toBe(true);

    const html = await readFile(startFile, "utf8");
    expect(html).toContain('href="http://localhost:3000/"');
    expect(html).toContain("&#60;app&#62; · node");
    expect(html).toContain('href="https://jira.example.com/browse"');
    expect(html).toContain("工作");
    expect(html).toContain("其他书签");
    expect(html).not.toContain("javascript:");

    // 用户在设备浏览器里改过书签、主浏览器又加了新书签：设备书签不覆盖，开始页显示最新的。
    const mine = bookmarkJson([url("我自己加的", "https://mine.example.com/")]);
    await writeFile(join(profile, "Default", "Bookmarks"), mine);
    await writeFile(join(source, "Profile 1", "Bookmarks"), bookmarkJson([url("新书签", "https://new.example.com/")]));
    await browsers.open(B, "Mac B");
    expect(await readFile(join(profile, "Default", "Bookmarks"), "utf8")).toBe(mine);
    expect(await readFile(startFile, "utf8")).toContain("https://new.example.com/");
  });

  it("设备配置里原本就有书签时不导入，也不改书签栏开关", async () => {
    const source = await mainChrome();
    const { client, dir } = await pair();
    const launches: string[][] = [];
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (id) => client.session(id),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      launch: (_binary, args) => launches.push(args),
      bookmarkSource: null,
      services: async () => [],
    });
    cleanups.push(() => browsers.stop());
    // 先用旧版本的方式开过一次：没有导入标记，但用户已经存了书签。
    await browsers.open(B, "Mac B", "localhost:1");
    const profile = launches[0]!.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    await rm(join(profile, "u-brain-bookmarks-imported"), { force: true });
    const mine = bookmarkJson([], [url("老书签", "https://old.example.com/")]);
    await writeFile(join(profile, "Default", "Bookmarks"), mine);
    const prefsFile = join(profile, "Default", "Preferences");
    const prefs = JSON.parse(await readFile(prefsFile, "utf8"));
    delete prefs.bookmark_bar;
    await writeFile(prefsFile, JSON.stringify(prefs));

    const withSource = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (id) => client.session(id),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      launch: (_binary, args) => launches.push(args),
      bookmarkSource: source,
      services: async () => {
        throw new Error("目标设备未开放此功能");
      },
    });
    cleanups.push(() => withSource.stop());
    await withSource.open(B, "Mac B");
    expect(await readFile(join(profile, "Default", "Bookmarks"), "utf8")).toBe(mine);
    expect(JSON.parse(await readFile(prefsFile, "utf8")).bookmark_bar).toBeUndefined();
    expect(await readFile(join(profile, "u-brain-start.html"), "utf8")).toContain("读取失败：目标设备未开放此功能");
  });

  it("首次带地址打开也生成开始页（权限 0600）；主浏览器书签读不了时只写设备首页、下次补齐", async () => {
    const source = await mainChrome();
    await writeFile(join(source, "Profile 1", "AccountBookmarks"), "{坏的");
    const { client, dir } = await pair();
    const launches: string[][] = [];
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (id) => client.session(id),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      launch: (_binary, args) => launches.push(args),
      bookmarkSource: source,
      services: async () => [],
    });
    cleanups.push(() => browsers.stop());

    await browsers.open(B, "Mac B", "localhost:3000");
    expect(launches[0]!.at(-1)).toBe("http://localhost:3000/");
    const profile = launches[0]!.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    const startFile = join(profile, "u-brain-start.html");
    expect((await stat(startFile)).mode & 0o777).toBe(0o600);
    const bookmarksPath = join(profile, "Default", "Bookmarks");
    expect((await stat(bookmarksPath)).mode & 0o777).toBe(0o600);
    let written = JSON.parse(await readFile(bookmarksPath, "utf8"));
    expect(written.roots.bookmark_bar.children.map((node: { name: string }) => node.name)).toEqual(["设备首页"]);
    expect(await stat(join(profile, "u-brain-bookmarks-imported")).catch(() => null)).toBeNull();

    // 主浏览器恢复正常：下次启动补齐。
    await writeFile(join(source, "Profile 1", "AccountBookmarks"), bookmarkJson([url("GitHub", "https://github.com/")]));
    await browsers.open(B, "Mac B");
    written = JSON.parse(await readFile(bookmarksPath, "utf8"));
    expect(written.roots.bookmark_bar.children.map((node: { name: string }) => node.name)).toEqual(["设备首页", "本地", "GitHub"]);

  });

  it("同一台设备并发打开时排队执行，书签只导入一次且文件完整", async () => {
    const source = await mainChrome();
    const { client, dir } = await pair();
    const launches: string[][] = [];
    const browsers = new DeviceBrowsers({
      dataDir: dir,
      tunnel: (id) => client.session(id),
      findBrowser: () => ({ name: "Google Chrome", path: "/fake/chrome" }),
      launch: (_binary, args) => launches.push(args),
      bookmarkSource: source,
      services: async () => [],
    });
    cleanups.push(() => browsers.stop());
    const results = await Promise.all([browsers.open(B, "Mac B"), browsers.open(B, "Mac B"), browsers.open(B, "Mac B")]);
    expect(new Set(results.map((result) => result.port)).size).toBe(1);
    expect(launches).toHaveLength(3);
    const profile = launches[0]!.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    const written = JSON.parse(await readFile(join(profile, "Default", "Bookmarks"), "utf8"));
    expect(written.roots.bookmark_bar.children.filter((node: { name: string }) => node.name === "设备首页")).toHaveLength(1);
  });

  it("设备书签文件损坏时不导入也不覆盖", async () => {
    const profile = await mkdtemp(join(tmpdir(), "ub-dev-profile-"));
    cleanups.push(() => rm(profile, { recursive: true, force: true }));
    await mkdir(join(profile, "Default"), { recursive: true });
    await writeFile(join(profile, "Default", "Bookmarks"), "{半截");
    const imported = await importBookmarks(profile, { bar: [{ type: "url", name: "x", url: "https://x.example.com/" }], other: [] }, { name: "设备首页", url: "file:///x" });
    expect(imported).toBe(false);
    expect(await readFile(join(profile, "Default", "Bookmarks"), "utf8")).toBe("{半截");
  });

  it("读不到主浏览器时返回 null；Bookmarks 文件没有 checksum、根节点固定", async () => {
    expect(await readMainBookmarks(join(tmpdir(), "ub-no-such-chrome"))).toBeNull();
    const file = JSON.parse(bookmarksFile({ bar: [], other: [] }, null));
    expect(file.checksum).toBeUndefined();
    expect(Object.keys(file.roots)).toEqual(["bookmark_bar", "other", "synced"]);
    expect([file.roots.bookmark_bar.id, file.roots.other.id, file.roots.synced.id]).toEqual(["1", "2", "3"]);
  });
});
