import type { LlmProvider } from "@you-brain/protocol";

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { SearchProvider } from "../auth/search-secrets.js";
import type { SecretStore } from "../auth/secret-store.js";
import type { LlmBackend } from "../llm/types.js";
import type { DshLoginProviderId, DshLoginView } from "./dsh/login.js";
import { DshRuntime, type DshRuntimeOptions } from "./dsh/runtime.js";
import type { DshWebState } from "./dsh/web.js";
import { MuseDeckRuntime } from "./muse/runtime.js";
import {
  SessionNoticeWatcher,
  type SessionNoticeDismissInput,
  type SessionNoticeList,
} from "./session-notices.js";
import type { DeviceIdentity } from "../dispatch/identity.js";
import type { TunnelSession, TunnelSocket } from "../dispatch/tunnel.js";
import { DeviceBrowsers, type DeviceBrowserOpenResult } from "./device-browser.js";
import { requestDeviceInfo, type DeviceResource } from "./device-overview.js";
import { PhoneFiles } from "./phone-files.js";
import { T3AssetCache } from "./t3/asset-cache.js";
import { startT3Proxy, type T3Proxy } from "./t3/proxy.js";
import { TelegramBridge, createLlmRouteJudge, type TelegramDispatchPort, type TelegramFetch } from "./telegram/index.js";
import {
  GrokBotTaskManager,
  type GrokBotTaskManagerOptions,
} from "./grok-bot-tasks.js";
import {
  GUI_APPS,
  accessibilityGranted,
  dispatchToGuiApp,
  guiAppById,
  guiAppStatus,
  recoverGuiAppReplies,
  type GuiAppStatus,
} from "./gui-bridge.js";

/**
 * 指挥台（ADR-0003）：界面、对话、主控、周期任务都由 DeepSeek Harness（dsh）承担，
 * 这里只做 daemon 必须做的事：托管 dsh 进程、订阅登录、给 dsh 的插件提供 GUI App 桥。
 */
export interface DeckServiceOptions {
  dataDir: string;
  homeDir: string;
  /** dsh 与 CLI 子进程的查找与运行环境（daemon 传它的 #env；缺省用 process.env）。 */
  env?: NodeJS.ProcessEnv;
  /** T3 转发自动登录用：返回某个上游的一次性配对凭据；不是本机 T3 或拿不到时返回 null。 */
  t3PairCredential?: (upstream: string) => Promise<string | null>;
  /** 到另一台设备的 T3 隧道（指挥台设备栏）；不给则不支持。 */
  t3Tunnel?: (deviceId: string) => Promise<TunnelSession>;
  /** 当前已知的设备 ID 列表（用于恢复历史设备浏览器目录的代理监听）。 */
  knownDeviceIds?: () => string[];
  /** 手机能不能连回本机取文件；能时返回 null。不给则不支持发文件到手机。 */
  phonePullBlocked?: (deviceId: string) => Promise<string | null>;
  /** 设置里的各供应商 Key 经这里交给 dsh 做环境层凭据（daemon 传钥匙串读取）。 */
  getApiKey?: (provider: LlmProvider) => string | null | undefined | Promise<string | null | undefined>;
  /** 设置里的 LLM 选择（provider + 地址）；选了 magpie 时指挥台照它挂网关路由。 */
  getLlmConfig?: () => { provider: LlmProvider; baseUrl: string } | Promise<{ provider: LlmProvider; baseUrl: string }>;
  /** 统一模型池里的全部启用 API 路由。 */
  getDshProviders?: () => Promise<import("../llm/registry-types.js").DshProviderRoute[]>;
  /** 第三方搜索服务（Exa）的 Key，有才给 dsh 挂搜索 MCP。 */
  getSearchKey?: (provider: SearchProvider) => string | null | undefined | Promise<string | null | undefined>;
  /** false 时不在启动后预热 dsh（测试用）。 */
  warmDsh?: boolean;
  /** GUI App 桥的实现（缺省用 macOS 辅助功能 + 采集适配器）；测试注入。 */
  guiBridge?: {
    status(appId: string): Promise<GuiAppStatus>;
    dispatch(appId: string, prompt: string): Promise<{ sentAtMs: number }>;
    replies(appId: string, sinceMs: number): Promise<string[]>;
  };
  /** 产生了新的会话提醒（daemon 借此通知订阅者）。 */
  onNotices?: () => void;
  /** 供 Grok Bot 任务提醒和消息路由使用的模型。 */
  noticeLlm?: () => Promise<Pick<LlmBackend, "complete"> | null>;
  /** Telegram 桥的 Bot Token 存储（daemon 传钥匙串）；不传就不启用 Telegram 桥。 */
  telegramToken?: SecretStore;
  /** Telegram 中转的设备密钥存储；不传就不能用中转。 */
  telegramRelayKey?: SecretStore;
  /** Telegram 中转入网后的设备专属令牌存储；优先于 telegramRelayKey。 */
  telegramRelayToken?: SecretStore;
  /** 跨设备派活中枢（由 daemon 创建后注入）。 */
  dispatch?: TelegramDispatchPort;
  /** 跨设备派活本机身份（Ed25519 密钥对）。 */
  dispatchIdentity?: DeviceIdentity;
  /** 跨设备派活与中转共用的稳定设备 ID。 */
  deviceId?: string;
  /** Telegram 桥状态变了（连接、绑定）。 */
  onTelegram?: () => void;
  telegramFetch?: TelegramFetch;
  /** 派发给 Grok Bot 时展开 U-Brain 引用 URI；未提供时跳过上下文内联。 */
  resolveContextRef?: GrokBotTaskManagerOptions["resolveContextRef"];
  /** 可选 P2 远程任务桥（VPS Remote MCP 双向队列）。 */
  grokBotRemoteBridge?: GrokBotTaskManagerOptions["remoteBridge"];
  /** 测试注入：覆盖 GrokBotTaskManager 底层依赖。 */
  grokBotDeps?: GrokBotTaskManagerOptions["deps"];
  dsh?: {
    runtime?: Pick<DshRuntime, "close" | "webState" | "loginView" | "loginAction"> & Partial<Pick<DshRuntime, "refresh">>;
    sidecarDir?: string;
    nodePath?: string;
    mcpLaunch?: DshRuntimeOptions["mcpLaunch"];
  };
}

/** 启动后等这么久再拉起 dsh，避开启动高峰。 */
const DSH_WARM_DELAY_MS = 3_000;
/** 同一时刻最多保留 8 个 T3 转发，超出时淘汰最久未使用的。 */
const MAX_T3_PROXIES = 8;
const MAX_T3_DEVICE_PROXIES = 6;
/** 走隧道的上游只是个虚拟源，本身不会被连接。 */
const T3_TUNNEL_UPSTREAM = "http://t3.tunnel/";
const T3_SOCKET_OPEN_TIMEOUT_MS = 20_000;
const T3_DEVICE_PROXIES_FILE = "t3-device-proxies.json";

async function openTunnelSocketOnce(session: TunnelSession, path: string, headers: Array<[string, string]>): Promise<TunnelSocket> {
  if (session.closed) throw new Error("隧道已关闭");
  const sentAt = Date.now();
  const socket = session.socket(path, headers);
  return new Promise<TunnelSocket>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      session.closeIfSilentSince(sentAt);
      reject(new Error("对端 T3 WebSocket 连接超时"));
    }, T3_SOCKET_OPEN_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    socket.addEventListener("open", (() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    }) as (event: never) => void);
    const fail = (event: { message?: string; reason?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(event.message ?? (event.reason !== "" ? event.reason : undefined) ?? "对端 T3 连接中断"));
    };
    socket.addEventListener("error", fail as (event: never) => void);
    socket.addEventListener("close", fail as (event: never) => void);
  });
}

function t3ProxyKey(upstream: string): string {
  try {
    return `${new URL(upstream).origin}/`;
  } catch {
    return upstream;
  }
}

export class DeckService {
  readonly #options: DeckServiceOptions;
  readonly #dsh: Pick<DshRuntime, "close" | "webState" | "loginView" | "loginAction"> &
    Partial<Pick<DshRuntime, "refresh">>;
  #stopped = false;
  /** T3 转发池（ADR-0004 / M6）：按上游地址复用，最多保留 8 个，用于多端点独立转发与 Cookie 隔离。 */
  readonly #t3Proxies = new Map<string, { proxy: T3Proxy; lastUsed: number }>();
  readonly #t3DeviceProxies = new Map<string, { proxy: T3Proxy; lastUsed: number }>();
  #deviceBrowsers: DeviceBrowsers | null = null;
  readonly #t3AssetCache: T3AssetCache;
  #localT3Origin: string = "http://127.0.0.1:3773";
  #t3UseSeq = 0;
  readonly notices: SessionNoticeWatcher;
  /** Muse SDK 会话桥：配对、主对话同步与独立子会话。 */
  readonly muse: MuseDeckRuntime;
  /** Grok Bot 专岗任务账本与异步回复监听（接入置顶弹框与 MCP / 跨设备派活）。 */
  readonly grokBot: GrokBotTaskManager;
  /** Telegram 桥：把「等你回复」推到手机，回复提醒即输入到会话；没配 Token 存储时为 null。 */
  readonly telegram: TelegramBridge | null;
  /** 发到手机的文件：本机留快照，手机经加密隧道来取。 */
  readonly phoneFiles: PhoneFiles;

  constructor(options: DeckServiceOptions) {
    this.#options = options;
    this.#t3AssetCache = new T3AssetCache({
      cacheDir: join(options.dataDir, "cache", "t3-assets"),
      localOrigin: () => this.#localT3Origin,
    });
    this.muse = new MuseDeckRuntime({
      dataDir: options.dataDir,
      homeDir: options.homeDir,
    });
    this.notices = new SessionNoticeWatcher({
      onNotice: () => options.onNotices?.(),
    });
    this.telegram =
      options.telegramToken === undefined
        ? null
        : new TelegramBridge({
            configPath: join(options.dataDir, "deck", "telegram.json"),
            token: options.telegramToken,
            ...(options.telegramRelayKey ? { relayKey: options.telegramRelayKey } : {}),
            ...(options.telegramRelayToken ? { relayToken: options.telegramRelayToken } : {}),
            ...(options.dispatch ? { dispatch: options.dispatch } : {}),
            ...(options.dispatchIdentity ? { dispatchIdentity: options.dispatchIdentity } : {}),
            ...(options.deviceId ? { deviceId: options.deviceId } : {}),
            routeJudge: createLlmRouteJudge(async () => (options.noticeLlm ? await options.noticeLlm() : null)),
            onChange: () => {
              void this.restoreDeviceBrowsers().catch(() => undefined);
              options.onTelegram?.();
            },
            ...(options.telegramFetch ? { fetch: options.telegramFetch } : {}),
          });
    this.phoneFiles = new PhoneFiles({
      dir: join(options.dataDir, "deck", "phone-files"),
      blocked: async (deviceId) =>
        options.phonePullBlocked ? await options.phonePullBlocked(deviceId) : "本机还没加入设备网络，不能发送文件",
      notify: async (offer) => {
        if (!this.telegram) throw new Error("本机没连上中转，暂时通知不了手机");
        await this.telegram.pushFile(offer);
      },
    });
    this.phoneFiles.start();
    this.grokBot = new GrokBotTaskManager({
      dataDir: options.dataDir,
      homeDir: options.homeDir,
      ...(options.resolveContextRef ? { resolveContextRef: options.resolveContextRef } : {}),
      ...(options.grokBotRemoteBridge ? { remoteBridge: options.grokBotRemoteBridge } : {}),
      ...(options.noticeLlm ? { noticeLlm: options.noticeLlm } : {}),
      ...(options.grokBotDeps ? { deps: options.grokBotDeps } : {}),
      onNotice: ({ task, kind, title, body }) => {
        this.notices.pushExternal({
          source: "grok-bot",
          externalTarget: { appId: "grok-bot", agentId: task.agentId, taskId: task.id },
          kind,
          sessionName: task.agentName,
          task: task.title,
          agent: "grok-bot",
          title,
          body,
        });
      },
      onTaskReopened: (taskId) => {
        this.notices.closeExternal(taskId);
      },
    });
    this.#dsh =
      options.dsh?.runtime ??
      new DshRuntime({
        dataDir: options.dataDir,
        homeDir: options.homeDir,
        env: options.env,
        getApiKey: options.getApiKey,
        getLlmConfig: options.getLlmConfig,
        getDshProviders: options.getDshProviders,
        getSearchKey: options.getSearchKey,
        sidecarDir: options.dsh?.sidecarDir,
        nodePath: options.dsh?.nodePath ?? options.env?.YOU_BRAIN_NODE24,
        mcpLaunch: options.dsh?.mcpLaunch,
      });
  }

  /** 返回 T3 iframe 该加载的转发地址；按上游地址复用，超出上限时淘汰最久未使用的。起不来返回 null，网页退回直连。 */
  t3Frame(upstream: string): string | null {
    if (this.#stopped) return null;
    const key = t3ProxyKey(upstream);
    try {
      const parsed = new URL(upstream);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        this.#localT3Origin = parsed.origin;
      }
    } catch {
      // 非标准 URL 忽略。
    }
    const existing = this.#t3Proxies.get(key);
    if (existing) {
      existing.lastUsed = ++this.#t3UseSeq;
      return existing.proxy.url;
    }
    let proxy: T3Proxy;
    try {
      const pair = this.#options.t3PairCredential;
      proxy = startT3Proxy(upstream, pair ? { pairCredential: () => pair(upstream) } : {});
    } catch {
      return null;
    }
    if (this.#t3Proxies.size >= MAX_T3_PROXIES) {
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [entryKey, entry] of this.#t3Proxies) {
        if (entry.lastUsed < oldestUsed) {
          oldestUsed = entry.lastUsed;
          oldestKey = entryKey;
        }
      }
      if (oldestKey !== null) {
        this.#t3Proxies.get(oldestKey)?.proxy.stop();
        this.#t3Proxies.delete(oldestKey);
      }
    }
    this.#t3Proxies.set(key, { proxy, lastUsed: ++this.#t3UseSeq });
    return proxy.url;
  }

  /**
   * 另一台设备的 T3：先经隧道握手（对端没开放、不在线、身份不对会在这里抛错并带原因），再起一个走隧道的本地转发。
   * 转发按设备复用；会话断了下次请求会自动重新握手。
   */
  async t3DeviceFrame(deviceId: string): Promise<string> {
    const tunnel = this.#options.t3Tunnel;
    if (this.#stopped || !tunnel) throw new Error("本机不支持查看其他设备的 T3");
    await tunnel(deviceId);
    const proxy = this.#ensureT3DeviceProxy(deviceId, tunnel);
    proxy.warm?.();
    void this.#saveT3DeviceProxyIds().catch(() => undefined);
    return proxy.url;
  }

  #ensureT3DeviceProxy(deviceId: string, tunnel: (id: string) => Promise<TunnelSession>): T3Proxy {
    const existing = this.#t3DeviceProxies.get(deviceId);
    if (existing) {
      existing.lastUsed = ++this.#t3UseSeq;
      return existing.proxy;
    }
    const hash = createHash("sha256").update(deviceId).digest();
    const stablePort = 20_000 + (hash.readUInt16BE(0) % 20_000);
    const session = (): Promise<TunnelSession> => tunnel(deviceId);
    const proxy = startT3Proxy(T3_TUNNEL_UPSTREAM, {
      cookiePrefix: `ubd${hash.toString("hex").slice(0, 8)}_`,
      port: stablePort,
      assetCache: this.#t3AssetCache,
      pairCredential: async () => {
        const current = await session();
        const credential = await current.pair();
        if (credential !== null || !current.closed) return credential;
        return (await session()).pair();
      },
      transport: {
        fetch: async (path, init) => {
          const current = await session();
          try {
            return await current.fetch(path, init);
          } catch (error) {
            if (!current.closed || (init.method !== "GET" && init.method !== "HEAD" && !current.resetByPeer)) throw error;
            return (await session()).fetch(path, init);
          }
        },
        openSocket: async (path, headers) => {
          const current = await session();
          try {
            return await openTunnelSocketOnce(current, path, headers);
          } catch (error) {
            if (!current.closed) throw error;
            return openTunnelSocketOnce(await session(), path, headers);
          }
        },
      },
    });
    if (this.#t3DeviceProxies.size >= MAX_T3_DEVICE_PROXIES) {
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [key, entry] of this.#t3DeviceProxies) {
        if (entry.lastUsed < oldestUsed) {
          oldestUsed = entry.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) {
        this.#t3DeviceProxies.get(oldestKey)?.proxy.stop();
        this.#t3DeviceProxies.delete(oldestKey);
      }
    }
    this.#t3DeviceProxies.set(deviceId, { proxy, lastUsed: ++this.#t3UseSeq });
    return proxy;
  }

  #t3DeviceProxiesFile(): string {
    return join(this.#options.dataDir, "deck", T3_DEVICE_PROXIES_FILE);
  }

  async #saveT3DeviceProxyIds(): Promise<void> {
    const file = this.#t3DeviceProxiesFile();
    const ids = [...this.#t3DeviceProxies.entries()]
      .sort((a, b) => b[1].lastUsed - a[1].lastUsed)
      .slice(0, MAX_T3_DEVICE_PROXIES)
      .map(([id]) => id);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(ids)}\n`, "utf8");
  }

  /** 本机 daemon 重启后恢复之前开过的远端 T3 本地转发监听（不主动握手，页面刷新时直接按需连隧道）。 */
  async restoreT3DeviceProxies(): Promise<number> {
    const tunnel = this.#options.t3Tunnel;
    if (this.#stopped || !tunnel) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.#t3DeviceProxiesFile(), "utf8"));
    } catch {
      return 0;
    }
    if (!Array.isArray(parsed)) return 0;
    let restored = 0;
    for (const item of parsed.slice(0, MAX_T3_DEVICE_PROXIES)) {
      if (this.#stopped) break;
      if (typeof item !== "string" || item === "" || this.#t3DeviceProxies.has(item)) continue;
      try {
        this.#ensureT3DeviceProxy(item, tunnel);
        restored += 1;
      } catch {
        // 单个端口恢复失败不影响其他设备。
      }
    }
    return restored;
  }

  /** 恢复历史上打开过的设备浏览器本地 SOCKS5 代理监听（幂等，不主动建立隧道、不拉起 Chrome）。 */
  async restoreDeviceBrowsers(knownDeviceIds?: Iterable<string>): Promise<number> {
    const tunnel = this.#options.t3Tunnel;
    if (this.#stopped || !tunnel) return 0;
    this.#deviceBrowsers ??= new DeviceBrowsers({ dataDir: this.#options.dataDir, tunnel });
    return this.#deviceBrowsers.restore(knownDeviceIds ?? this.#options.knownDeviceIds?.() ?? []);
  }

  /** 只保留 keep 里的上游转发，其余全部停掉。 */
  t3Retain(keep: string[]): void {
    const keepSet = new Set(keep.map(t3ProxyKey));
    for (const [key, entry] of this.#t3Proxies) {
      if (keepSet.has(key)) continue;
      entry.proxy.stop();
      this.#t3Proxies.delete(key);
    }
  }

  /**
   * 设备浏览器：在本机拉起一个走那台设备网络的 Chrome（见 device-browser.ts）。
   * 对端没开放、不在线、本机没装 Chrome 时抛带原因的错误。
   */
  async openDeviceBrowser(deviceId: string, deviceName: string, url?: string): Promise<DeviceBrowserOpenResult> {
    const tunnel = this.#options.t3Tunnel;
    if (this.#stopped || !tunnel) throw new Error("本机不支持设备浏览器（还没加入设备网络）");
    this.#deviceBrowsers ??= new DeviceBrowsers({ dataDir: this.#options.dataDir, tunnel });
    return this.#deviceBrowsers.open(deviceId, deviceName, url);
  }

  async deviceInfo(deviceId: string, resource: DeviceResource): Promise<Response> {
    const tunnel = this.#options.t3Tunnel;
    if (this.#stopped || !tunnel) throw new Error("本机未加入设备网络");
    const current = await tunnel(deviceId);
    try {
      return await requestDeviceInfo(current, resource);
    } catch (error) {
      if (!current.closed) throw error;
      return requestDeviceInfo(await tunnel(deviceId), resource);
    }
  }

  stop(): void {
    this.#stopped = true;
    void this.#deviceBrowsers?.stop();
    this.#deviceBrowsers = null;
    for (const entry of this.#t3Proxies.values()) entry.proxy.stop();
    this.#t3Proxies.clear();
    for (const entry of this.#t3DeviceProxies.values()) entry.proxy.stop();
    this.#t3DeviceProxies.clear();
    this.telegram?.stop();
    this.phoneFiles.stop();
    this.grokBot.stop();
    this.muse.stop();
    void this.#dsh.close().catch(() => undefined);
  }

  /**
   * 启动后在后台拉起 dsh（不等用户点开指挥台）：它的定时任务只在运行时才会触发。
   * 前置条件不满足（没有 Node、没装依赖）时静默跳过，页面里仍会显示原因。
   */
  warmDsh(): void {
    if (this.#options.warmDsh === false) return;
    const timer = setTimeout(() => {
      if (this.#stopped) return;
      void this.#dsh.webState().catch(() => undefined);
    }, DSH_WARM_DELAY_MS);
    timer.unref?.();
  }

  startNotices(): void {
    this.grokBot.start();
    void this.telegram?.start().catch(() => undefined);
    void this.restoreDeviceBrowsers().catch(() => undefined);
    void this.restoreT3DeviceProxies().catch(() => undefined);
  }

  noticeList(): SessionNoticeList {
    return this.notices.list();
  }

  dismissNotice(input: SessionNoticeDismissInput): boolean {
    return this.notices.dismiss(input);
  }

  /** 嵌入指挥台页面的 dsh Web 界面：启动（若未运行）并返回状态；retry 才会重启出错的进程。 */
  async dshWeb(retry = false): Promise<DshWebState> {
    return this.#dsh.webState(retry);
  }

  /** 搜索或模型设置变了：让 dsh 重载补丁。 */
  refresh(): void {
    this.#dsh.refresh?.();
  }

  async dshLogin(): Promise<DshLoginView[]> {
    return this.#dsh.loginView();
  }

  async dshLoginAction(action: "start" | "cancel" | "logout", provider: DshLoginProviderId): Promise<DshLoginView[]> {
    return this.#dsh.loginAction(action, provider);
  }

  /**
   * GUI App 桥（ADR-0002）：给 dsh 里的 u-brain-bridge 插件回调。投递和回收仍在 daemon 里做——
   * 辅助功能权限是授给 U-Brain 的，不能让 dsh 子进程直接去操作别的 App。
   */
  async bridgeApps(): Promise<Array<GuiAppStatus & { recoverable: boolean }>> {
    let accessibility: Promise<boolean> | undefined;
    const shared = (): Promise<boolean> => (accessibility ??= accessibilityGranted());
    return Promise.all(
      GUI_APPS.map(async (app) => ({
        ...(this.#options.guiBridge ? await this.#options.guiBridge.status(app.id) : await guiAppStatus(app, shared)),
        recoverable: app.recoverable,
      })),
    );
  }

  async bridgeSend(appId: string, prompt: string): Promise<{ sentAtMs: number; recoverable: boolean }> {
    const app = guiAppById(appId);
    if (!app) throw new Error(`未知 GUI App：${appId}`);
    if (prompt.trim() === "") throw new Error("投递的内容不能为空");
    const sent = this.#options.guiBridge ? await this.#options.guiBridge.dispatch(app.id, prompt) : await dispatchToGuiApp(app, prompt);
    return { sentAtMs: sent.sentAtMs, recoverable: app.recoverable };
  }

  async bridgeReplies(appId: string, sinceMs: number): Promise<string[]> {
    const app = guiAppById(appId);
    if (!app) throw new Error(`未知 GUI App：${appId}`);
    if (this.#options.guiBridge) return this.#options.guiBridge.replies(app.id, sinceMs);
    return recoverGuiAppReplies(app, sinceMs, this.#options.homeDir);
  }
}
