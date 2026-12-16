import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";

import { TUNNEL_RESET_FRAME, generateKeyPair, signTunnelTranscript, type CmdFrame } from "@you-brain/protocol";

import { DeviceBrowsers, parseSocksRequest, startPage, startSocksProxy, stablePort } from "../../src/deck/device-browser.js";
import { requestDeviceInfo } from "../../src/deck/device-overview.js";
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
    expect(launches[1]!.args.at(-1)!.startsWith("data:text/html")).toBe(true);
  });

  it("本机没有 Chrome 时给出原因", async () => {
    const { client, dir } = await pair();
    const browsers = new DeviceBrowsers({ dataDir: dir, tunnel: (id) => client.session(id), findBrowser: () => null, launch: () => undefined });
    await expect(browsers.open(B, "Mac B")).rejects.toThrow("没有找到 Chrome");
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
    expect(startPage("<Mac>", 0xff2e7d32)).toStartWith("data:text/html");
    expect(decodeURIComponent(startPage("<Mac>", 0xff2e7d32))).not.toContain("<Mac>");
  });
});
