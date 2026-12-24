import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { writeFileAtomic } from "../domain/atomic.js";
import type { TunnelSession, TunnelSocket } from "../dispatch/tunnel.js";
import {
  importBookmarks,
  mainBrowserDataDir,
  parseServices,
  readMainBookmarks,
  startPageHtml,
  type DeviceServiceLink,
  type ServicesResult,
} from "./device-browser-links.js";
import { requestDeviceInfo } from "./device-overview.js";

/**
 * 设备浏览器：在本机拉起一个独立的 Chrome（每台设备一个配置目录），代理指向本机回环上的 SOCKS5 端口，
 * 这个端口把每条连接经加密隧道交给那台设备，由它用自己的网络去连。
 *
 * - `--proxy-bypass-list=<-loopback>` 让 localhost / 127.0.0.1 也走代理，地址栏里的地址原样不变，
 *   origin、Cookie、CORS、OAuth 回调与在那台设备上访问时一致。
 * - SOCKS5 传的是域名，由对端解析，对端的 /etc/hosts、局域网名字、VPN 内网都按对端算。
 * - 本机 daemon 或隧道断了，请求直接失败，不会悄悄退回本机网络。
 */

/** 稳定端口区间：按设备 id 哈希取，daemon 重启后不变，已经开着的 Chrome 继续可用。避开 T3 转发（20000–39999）和系统临时端口。 */
const PORT_BASE = 41_000;
const PORT_SPAN = 8_000;
/** 本机连接还没被中转确认的上行字节超过这个数就暂停读，确认到低水位再继续。 */
const UP_HIGH_WATER = 1024 * 1024;
const UP_LOW_WATER = 256 * 1024;
const OPEN_TIMEOUT_MS = 20_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PORT_FILE = "u-brain-proxy-port";
const DEVICE_ID_FILE = "u-brain-device-id";
const START_PAGE_FILE = "u-brain-start.html";
/** 开始页读对端服务列表最多等这么久，超时就在页面上注明，不耽误打开窗口。 */
const SERVICES_TIMEOUT_MS = 5_000;

/** 每台设备一种主题色（ARGB），按设备 id 哈希挑，便于一眼区分窗口。 */
const THEME_COLORS = [0xff2e7d32, 0xff1565c0, 0xff6a1b9a, 0xffc62828, 0xffef6c00, 0xff00838f, 0xff4e342e, 0xffad1457];

export interface DeviceBrowserOpenResult {
  /** 实际拉起的浏览器名字（Google Chrome、Microsoft Edge…）。 */
  browser: string;
  /** 本机 SOCKS5 端口。 */
  port: number;
  /** 这台设备的浏览器之前已经开着、但代理端口变了：要先关掉那个窗口再打开才会走新端口。 */
  restartRequired: boolean;
}

export interface DeviceBrowserOptions {
  dataDir: string;
  /** 到某台设备的隧道（握手后复用，断了下次自动重连）。 */
  tunnel(deviceId: string): Promise<TunnelSession>;
  platform?: NodeJS.Platform;
  /** 单条 net 连接打开超时（默认 20 秒，测试可调小）。 */
  openTimeoutMs?: number;
  /** 测试注入：找浏览器、拉起进程。 */
  findBrowser?(): BrowserBinary | null;
  launch?(binary: string, args: string[]): void;
  /** 读书签的主浏览器数据目录；不传按拉起的浏览器推断，传 null 不读（测试用）。 */
  bookmarkSource?: string | null;
  /** 测试注入：读对端正在运行的本地服务。 */
  services?(session: TunnelSession): Promise<DeviceServiceLink[]>;
}

export interface BrowserBinary {
  name: string;
  path: string;
}

interface DeviceProxy {
  port: number;
  stop(): Promise<void>;
}

export class DeviceBrowsers {
  readonly #options: DeviceBrowserOptions;
  readonly #proxies = new Map<string, Promise<DeviceProxy>>();
  /** 同一台设备的 open 排队执行：检查“浏览器开没开”和写配置之间不能被另一次 open 插进来。 */
  readonly #opening = new Map<string, Promise<unknown>>();
  #stopped = false;

  constructor(options: DeviceBrowserOptions) {
    this.#options = options;
  }

  /** 打开（或聚焦）这台设备的浏览器；url 为空时打开说明页。对端没开放、不在线时在握手处抛带原因的错误。 */
  async open(deviceId: string, deviceName: string, url?: string): Promise<DeviceBrowserOpenResult> {
    const previous = this.#opening.get(deviceId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.#open(deviceId, deviceName, url));
    this.#opening.set(deviceId, current);
    try {
      return await current;
    } finally {
      if (this.#opening.get(deviceId) === current) this.#opening.delete(deviceId);
    }
  }

  async #open(deviceId: string, deviceName: string, url?: string): Promise<DeviceBrowserOpenResult> {
    if (this.#stopped) throw new Error("设备浏览器已停止");
    const binary = (this.#options.findBrowser ?? (() => findChromium(this.#options.platform ?? process.platform)))();
    if (!binary) throw new Error("本机没有找到 Chrome（也支持 Chromium、Edge、Brave），请先安装");
    // 先握手：对端不在线、没开放、身份不对都在这里给出原因，不用等到页面里才报错。
    const session = await this.#options.tunnel(deviceId);
    const profile = join(this.#options.dataDir, "deck", "browser", profileKey(deviceId));
    const running = chromeRunning(profile);
    const portFile = join(profile, PORT_FILE);
    const previousPort = parsePort(await readFile(portFile, "utf8").catch(() => ""));
    const proxy = await this.#proxy(deviceId, running && previousPort !== null ? previousPort : undefined);
    const restartRequired = running && previousPort !== null && previousPort !== proxy.port;
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await writeFile(join(profile, DEVICE_ID_FILE), `${deviceId}\n`);
    const startFile = join(profile, START_PAGE_FILE);
    const source = this.#options.bookmarkSource === undefined ? mainBrowserDataDir(binary.name, this.#options.platform ?? process.platform) : this.#options.bookmarkSource;
    if (!running) {
      // 书签只在首次启动时导入；浏览器开着时不能写，否则退出时会被它自己的内存状态覆盖。
      const imported = await importBookmarks(profile, source ? await readMainBookmarks(source).catch(() => null) : null, {
        name: "设备首页",
        url: pathToFileURL(startFile).href,
      }).catch(() => false);
      await seedProfile(profile, deviceName, themeColor(deviceId), { showBookmarkBar: imported });
      await writeFile(portFile, `${proxy.port}\n`);
    }
    let target = normalizeUrl(url);
    // 不带地址时刷新开始页；带地址但开始页还没生成过时也生成一份，书签栏的「设备首页」才不会是空链接。
    if (target === null || !existsSync(startFile)) {
      const [services, bookmarks] = await Promise.all([
        this.#services(deviceId, session),
        source ? readMainBookmarks(source).catch(() => null) : Promise.resolve(null),
      ]);
      await writeFileAtomic(startFile, startPageHtml({ deviceName, color: themeColor(deviceId), services, bookmarks }));
      target ??= pathToFileURL(startFile).href;
    }
    const args = [
      `--user-data-dir=${profile}`,
      `--proxy-server=socks5://127.0.0.1:${proxy.port}`,
      "--proxy-bypass-list=<-loopback>",
      // WebRTC 的 UDP 不经过 SOCKS，禁掉直连，免得页面里的实时连接悄悄用了本机网络。
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--no-first-run",
      "--no-default-browser-check",
      "--new-window",
      target,
    ];
    (this.#options.launch ?? launchDetached)(binary.path, args);
    return { browser: binary.name, port: proxy.port, restartRequired };
  }

  /**
   * 恢复历史上打开过的设备浏览器对应的本地 SOCKS5 代理监听（不主动建立隧道、不拉起 Chrome）。
   * 本机 daemon 重启后，已开着的设备浏览器窗口绑定的回环代理端口立即恢复可用，避免 ERR_PROXY_CONNECTION_FAILED。
   */
  async restore(knownDeviceIds: Iterable<string> = []): Promise<number> {
    if (this.#stopped) return 0;
    const root = join(this.#options.dataDir, "deck", "browser");
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    if (entries.length === 0) return 0;
    const knownByProfile = new Map<string, string>();
    for (const id of await readPinnedDeviceIds(this.#options.dataDir)) {
      knownByProfile.set(profileKey(id), id);
    }
    for (const id of knownDeviceIds) {
      if (id !== "") knownByProfile.set(profileKey(id), id);
    }
    let restored = 0;
    for (const entry of entries) {
      if (this.#stopped) break;
      if (!entry.isDirectory()) continue;
      const profile = join(root, entry.name);
      const idFile = join(profile, DEVICE_ID_FILE);
      let deviceId = (await readFile(idFile, "utf8").catch(() => "")).trim();
      if (deviceId === "") {
        const matched = knownByProfile.get(entry.name);
        if (!matched) continue;
        deviceId = matched;
        await writeFile(idFile, `${deviceId}\n`).catch(() => undefined);
      }
      if (this.#proxies.has(deviceId)) continue;
      const portFile = join(profile, PORT_FILE);
      const previousPort = parsePort(await readFile(portFile, "utf8").catch(() => ""));
      try {
        const proxy = await this.#proxy(deviceId, previousPort ?? undefined);
        if (!chromeRunning(profile) && proxy.port !== previousPort) {
          await writeFile(portFile, `${proxy.port}\n`).catch(() => undefined);
        }
        restored += 1;
      } catch {
        // 单个目录恢复失败不影响其他设备。
      }
    }
    return restored;
  }

  /** 对端正在运行的本地服务；会话刚断时重新握手再试一次；失败或超时返回原因，不抛错。 */
  async #services(deviceId: string, session: TunnelSession): Promise<ServicesResult> {
    const read = this.#options.services ?? (async (current: TunnelSession) => parseServices(await (await requestDeviceInfo(current, "services")).json()));
    const attempt = async (): Promise<DeviceServiceLink[]> => {
      try {
        return await read(session);
      } catch (error) {
        if (!session.closed) throw error;
        return read(await this.#options.tunnel(deviceId));
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const items = await Promise.race([
        attempt(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("对端响应超时")), SERVICES_TIMEOUT_MS);
        }),
      ]);
      return { items };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    const proxies = [...this.#proxies.values()];
    this.#proxies.clear();
    await Promise.all(proxies.map(async (pending) => (await pending.catch(() => null))?.stop()));
  }

  #proxy(deviceId: string, preferredPort?: number): Promise<DeviceProxy> {
    const existing = this.#proxies.get(deviceId);
    if (existing) return existing;
    const stable = stablePort(deviceId);
    const port = preferredPort ?? stable;
    const fallbackPorts = preferredPort !== undefined && preferredPort !== stable ? [stable] : undefined;
    const created = startSocksProxy({
      port,
      ...(fallbackPorts ? { fallbackPorts } : {}),
      connect: async (host, targetPort) => {
        const session = await this.#options.tunnel(deviceId);
        try {
          return await openNet(session, host, targetPort, this.#options.openTimeoutMs);
        } catch (error) {
          // 会话刚好断了（对端重启、收到 reset、静默超时被关闭）：重新握手再试一次。
          if (!session.closed) throw error;
          return openNet(await this.#options.tunnel(deviceId), host, targetPort, this.#options.openTimeoutMs);
        }
      },
    });
    this.#proxies.set(deviceId, created);
    created.catch(() => this.#proxies.delete(deviceId));
    return created;
  }
}

function parsePort(raw: string): number | null {
  const value = Number(raw.trim());
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : null;
}

async function readPinnedDeviceIds(dataDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dataDir, "dispatch", "peers.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    return Object.keys(parsed).filter((key) => key !== "");
  } catch {
    return [];
  }
}

function openNet(session: TunnelSession, host: string, port: number, timeoutMs = OPEN_TIMEOUT_MS): Promise<TunnelSocket> {
  if (session.closed) return Promise.reject(new Error("隧道已关闭"));
  const sentAt = Date.now();
  const socket = session.net(host, port);
  return new Promise<TunnelSocket>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      session.closeIfSilentSince(sentAt);
      reject(new Error("对端连接超时"));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    const fail = (event: { message?: string; reason?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(event.message ?? (event.reason !== "" ? event.reason : undefined) ?? "对端连不上"));
    };
    socket.addEventListener("error", fail as (event: never) => void);
    socket.addEventListener("close", fail as (event: never) => void);
  });
}

// ───────────────────────────── SOCKS5 ─────────────────────────────

export interface SocksProxyOptions {
  /** 首选端口；被占用时按 fallbackPorts 顺次尝试，最后退回系统分配。 */
  port: number;
  fallbackPorts?: number[];
  connect(host: string, port: number): Promise<TunnelSocket>;
}

/** 只监听 127.0.0.1 的 SOCKS5（无认证、只支持 CONNECT）。 */
export async function startSocksProxy(options: SocksProxyOptions): Promise<DeviceProxy> {
  const clients = new Set<Socket>();
  const server = createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    handleSocksClient(client, options.connect);
  });
  const candidates = [...new Set([options.port, ...(options.fallbackPorts ?? []), 0])];
  let port: number | null = null;
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      port = await listen(server, candidate);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (port === null) throw lastError instanceof Error ? lastError : new Error("无法监听本地代理端口");
  return {
    port,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.destroy();
        server.close(() => resolve());
      }),
  };
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/** SOCKS5 应答码。 */
const REP_OK = 0x00;
const REP_FAILURE = 0x01;
const REP_HOST_UNREACHABLE = 0x04;
const REP_REFUSED = 0x05;
const REP_COMMAND_UNSUPPORTED = 0x07;
const REP_ADDRESS_UNSUPPORTED = 0x08;

export function handleSocksClient(client: Socket, connect: (host: string, port: number) => Promise<TunnelSocket>): void {
  client.setNoDelay(true);
  let buffer: Buffer = Buffer.alloc(0);
  let stage: "greeting" | "request" | "connecting" | "done" = "greeting";
  const timer = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  const reply = (code: number): void => {
    client.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  };
  const onData = (data: Buffer): void => {
    buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
    if (stage === "greeting") {
      if (buffer.length < 2) return;
      if (buffer[0] !== 0x05) return void client.destroy();
      const count = buffer[1]!;
      if (buffer.length < 2 + count) return;
      const methods = buffer.subarray(2, 2 + count);
      buffer = buffer.subarray(2 + count);
      if (!methods.includes(0x00)) {
        client.end(Buffer.from([0x05, 0xff]));
        return;
      }
      client.write(Buffer.from([0x05, 0x00]));
      stage = "request";
    }
    if (stage === "request") {
      const parsed = parseSocksRequest(buffer);
      if (parsed === null) return;
      if ("error" in parsed) {
        reply(parsed.error);
        client.end();
        return;
      }
      buffer = buffer.subarray(parsed.length);
      stage = "connecting";
      client.off("data", onData);
      client.pause();
      clearTimeout(timer);
      const early = buffer;
      buffer = Buffer.alloc(0);
      void connect(parsed.host, parsed.port).then(
        (remote) => {
          if (client.destroyed) {
            remote.close();
            return;
          }
          stage = "done";
          reply(REP_OK);
          bridge(client, remote, early);
        },
        (error: unknown) => {
          if (client.destroyed) return;
          const message = error instanceof Error ? error.message : "";
          reply(/拒绝|refused|ECONNREFUSED|连不上/iu.test(message) ? REP_REFUSED : /超时|timeout|不在线/iu.test(message) ? REP_HOST_UNREACHABLE : REP_FAILURE);
          client.end();
        },
      );
    }
  };
  client.on("data", onData);
  client.on("error", () => undefined);
  client.once("close", () => clearTimeout(timer));
}

/** 解析 CONNECT 请求；数据不够返回 null。 */
export function parseSocksRequest(buffer: Buffer): { host: string; port: number; length: number } | { error: number } | null {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0x05) return { error: REP_FAILURE };
  if (buffer[1] !== 0x01) return { error: REP_COMMAND_UNSUPPORTED };
  const type = buffer[3];
  let host: string;
  let offset: number;
  if (type === 0x01) {
    if (buffer.length < 10) return null;
    host = [...buffer.subarray(4, 8)].join(".");
    offset = 8;
  } else if (type === 0x03) {
    if (buffer.length < 5) return null;
    const size = buffer[4]!;
    if (buffer.length < 5 + size + 2) return null;
    host = buffer.subarray(5, 5 + size).toString("utf8");
    offset = 5 + size;
  } else if (type === 0x04) {
    if (buffer.length < 22) return null;
    const parts: string[] = [];
    for (let index = 0; index < 8; index += 1) parts.push(buffer.readUInt16BE(4 + index * 2).toString(16));
    host = parts.join(":");
    offset = 20;
  } else {
    return { error: REP_ADDRESS_UNSUPPORTED };
  }
  if (host === "") return { error: REP_ADDRESS_UNSUPPORTED };
  return { host, port: buffer.readUInt16BE(offset), length: offset + 2 };
}

function bridge(client: Socket, remote: TunnelSocket, early: Buffer): void {
  let pending = 0;
  let closed = false;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    remote.close();
    client.destroy();
  };
  const up = (data: Buffer): void => {
    if (closed) return;
    pending += data.length;
    void remote.sendRaw(data).then(
      () => {
        pending -= data.length;
        if (!closed && client.isPaused() && pending <= UP_LOW_WATER) client.resume();
      },
      finish,
    );
    if (pending >= UP_HIGH_WATER) client.pause();
  };
  remote.addEventListener("message", ((event: { data: ArrayBuffer | string }) => {
    if (closed) return;
    client.write(typeof event.data === "string" ? Buffer.from(event.data, "utf8") : Buffer.from(event.data));
  }) as (event: never) => void);
  remote.addEventListener("close", (() => {
    if (closed) return;
    closed = true;
    client.end();
  }) as (event: never) => void);
  if (remote.readyState >= 2) {
    closed = true;
    client.end();
    return;
  }
  client.on("data", up);
  client.once("end", finish);
  client.once("close", finish);
  if (early.length > 0) up(early);
  client.resume();
}

// ───────────────────────────── Chrome ─────────────────────────────

function profileKey(deviceId: string): string {
  return createHash("sha256").update(deviceId).digest("hex").slice(0, 16);
}

export function stablePort(deviceId: string): number {
  return PORT_BASE + (createHash("sha256").update(`browser:${deviceId}`).digest().readUInt16BE(0) % PORT_SPAN);
}

export function themeColor(deviceId: string): number {
  const index = createHash("sha256").update(deviceId).digest().readUInt8(0) % THEME_COLORS.length;
  return THEME_COLORS[index]!;
}

/** Chrome 偏好里颜色存成有符号 32 位整数。 */
function signedArgb(color: number): number {
  return color > 0x7fffffff ? color - 0x1_0000_0000 : color;
}

/** Chrome 运行时会在配置目录放 SingletonLock（符号链接）；有就说明这台设备的浏览器开着。 */
function chromeRunning(profile: string): boolean {
  try {
    lstatSync(join(profile, "SingletonLock"));
    return true;
  } catch {
    return false;
  }
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function child(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  const created: Record<string, unknown> = {};
  record[key] = created;
  return created;
}

/** 只在浏览器没开着时改：配置名用设备名、主题色按设备区分；刚导入书签时打开书签栏；其余偏好保留。 */
export async function seedProfile(profile: string, deviceName: string, color: number, options: { showBookmarkBar?: boolean } = {}): Promise<void> {
  const argb = signedArgb(color);
  await mkdir(join(profile, "Default"), { recursive: true });
  const prefsFile = join(profile, "Default", "Preferences");
  const prefs = await readJson(prefsFile);
  const theme = child(child(prefs, "browser"), "theme");
  theme.user_color2 = argb;
  theme.color_variant2 = 1;
  child(prefs, "profile").name = deviceName;
  if (options.showBookmarkBar) child(prefs, "bookmark_bar").show_on_all_tabs = true;
  await writeFile(prefsFile, JSON.stringify(prefs));
  const stateFile = join(profile, "Local State");
  const state = await readJson(stateFile);
  const info = child(child(child(state, "profile"), "info_cache"), "Default");
  info.name = deviceName;
  info.is_using_default_name = false;
  info.profile_color_seed = argb;
  await writeFile(stateFile, JSON.stringify(state));
}

function normalizeUrl(url: string | undefined): string | null {
  const value = url?.trim() ?? "";
  if (value === "") return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/iu.test(value) && !/^(?:localhost|[\d.]+|\[[^\]]+\]):\d/iu.test(value) ? value : `http://${value}`;
  try {
    const parsed = new URL(withScheme);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function findChromium(platform: NodeJS.Platform = process.platform): BrowserBinary | null {
  const candidates: BrowserBinary[] =
    platform === "darwin"
      ? [
          ["Google Chrome", "Google Chrome.app/Contents/MacOS/Google Chrome"],
          ["Chromium", "Chromium.app/Contents/MacOS/Chromium"],
          ["Microsoft Edge", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
          ["Brave Browser", "Brave Browser.app/Contents/MacOS/Brave Browser"],
        ].flatMap(([name, rel]) => [
          { name: name!, path: join("/Applications", rel!) },
          { name: name!, path: join(homedir(), "Applications", rel!) },
        ])
      : platform === "linux"
        ? [
            { name: "Google Chrome", path: "/usr/bin/google-chrome" },
            { name: "Chromium", path: "/usr/bin/chromium" },
            { name: "Chromium", path: "/usr/bin/chromium-browser" },
            { name: "Microsoft Edge", path: "/usr/bin/microsoft-edge" },
            { name: "Brave Browser", path: "/usr/bin/brave-browser" },
          ]
        : [];
  return candidates.find((candidate) => existsSync(candidate.path)) ?? null;
}

function launchDetached(binary: string, args: string[]): void {
  const child = spawn(binary, args, { detached: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
}
