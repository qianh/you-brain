import { randomUUID } from "node:crypto";
import { appendFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { MuseWakePolicy } from "./sdk/wake.js";
import {
  MAIN_MUSE_SESSION_ID,
  MuseChatStore,
  compactImages,
  previewOf,
  type StoredMuseSession,
} from "./store.js";
import {
  MuseClient,
  MuseError,
  MuseHttpError,
  MuseNetworkError,
  MuseProtocolError,
  MuseTurn,
  MuseVmSuspendedError,
  ReplayScope,
  acknowledgementIds,
  cleanControlChars,
  externalCredentialsDirectory,
  hasPairingFiles,
  importExternalPairing,
  loadCredentials,
  pairMacOS,
  parseCitations,
  parsePresentation,
  saveCredentials,
  transcriptText,
  unpair,
  validateMessage,
  type ChatEvent,
  type ConnectOptions,
  type DeviceCredentials,
  type ImageAttachment,
  type MuseHistoryItem,
  type PairMacOSOptions,
  type TurnEvent,
} from "./sdk/index.js";
import type {
  DeckMuseActionInput,
  DeckMuseActionResult,
  DeckMuseCitation,
  DeckMuseImageView,
  DeckMuseMessage,
  DeckMuseOverview,
  DeckMusePairingView,
  DeckMuseSendInput,
  DeckMuseSendResult,
  DeckMuseSessionDetail,
  DeckMuseSessionSummary,
  DeckMuseStreamEvent,
  DeckMuseVmView,
  MuseConnectionState,
} from "./types.js";

export interface MuseClientLike {
  readonly closed: boolean;
  readonly vm: { id: string; name: string; url: string; isDefault: boolean };
  readonly vms: ReadonlyArray<{ id: string; name: string; url: string; isDefault: boolean }>;
  onDisconnect(listener: (error: Error) => void): () => void;
  sendMessage: MuseClient["sendMessage"];
  subscribe: MuseClient["subscribe"];
  chat: MuseClient["chat"];
  fetchHistory?: ((limit?: number) => Promise<MuseHistoryItem[]>) | undefined;
  close(): void;
}

export interface MuseDeckRuntimeOptions {
  dataDir: string;
  homeDir: string;
  platform?: NodeJS.Platform | undefined;
  now?: (() => Date) | undefined;
  connectClient?: ((options: ConnectOptions) => Promise<MuseClientLike>) | undefined;
  pairImpl?: ((options: PairMacOSOptions) => Promise<DeviceCredentials | undefined>) | undefined;
  externalDir?: string | undefined;
}

interface ActiveTurnState {
  controller: AbortController;
  activityText?: string | undefined;
  error?: string | undefined;
}

const STREAM_THROTTLE_MS = 60;
const FIRST_SIDE_TURN_TIMEOUT_MS = 180_000;

function retryableConnectionError(error: unknown): boolean {
  return error instanceof MuseNetworkError ||
    (error instanceof MuseHttpError && (error.status === 408 || error.status === 429 || error.status >= 500));
}

export class MuseDeckRuntime {
  readonly #museDir: string;
  readonly #externalDir: string;
  readonly #homeDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => Date;
  readonly #store: MuseChatStore;
  readonly #connectImpl: (options: ConnectOptions) => Promise<MuseClientLike>;
  readonly #pairImpl: (options: PairMacOSOptions) => Promise<DeviceCredentials | undefined>;

  #stopped = false;
  #client: MuseClientLike | null = null;
  #connecting: Promise<MuseClientLike> | null = null;
  #generation = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDelayMs = 1_000;
  #connectAbort: AbortController | null = null;
  #wakePolicy = new MuseWakePolicy(() => this.#now().getTime());
  #connectionState: MuseConnectionState = "idle";
  #connectionError: string | null = null;
  #warning: string | null = null;
  #vm: { id: string; name: string } | null = null;
  #vms: DeckMuseVmView[] = [];

  #pairingState: DeckMusePairingView = { state: "idle" };
  #pairingAbort: AbortController | null = null;

  #mainSubAbort: AbortController | null = null;
  #historySyncPromise: Promise<void> | null = null;
  readonly #mainReplayScope = new ReplayScope();
  readonly #localUserIds = new Set<string>();
  #sendingMainCount = 0;
  #pendingRemoteUsers: Array<{ id: string; text: string; createdAt: string }> = [];
  readonly #sideReplayScopes = new Map<string, ReplayScope>();
  readonly #activeTurns = new Map<string, ActiveTurnState>();
  readonly #sessionErrors = new Map<string, string>();

  readonly #listeners = new Set<(event: DeckMuseStreamEvent) => void>();
  readonly #sessionPushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: MuseDeckRuntimeOptions) {
    this.#museDir = join(options.dataDir, "deck", "muse");
    this.#homeDir = options.homeDir;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => new Date());
    this.#externalDir =
      options.externalDir ?? externalCredentialsDirectory(this.#homeDir, this.#platform);
    this.#store = new MuseChatStore(join(this.#museDir, "chats.json"), this.#now);
    this.#connectImpl = options.connectClient ?? ((opts) => MuseClient.connect(opts));
    this.#pairImpl = options.pairImpl ?? ((opts) => pairMacOS(opts));
  }

  stop(): void {
    this.#stopped = true;
    this.#pairingAbort?.abort();
    this.#pairingAbort = null;
    for (const active of this.#activeTurns.values()) active.controller.abort();
    this.#activeTurns.clear();
    for (const timer of this.#sessionPushTimers.values()) clearTimeout(timer);
    this.#sessionPushTimers.clear();
    this.#disconnectClient();
    this.#listeners.clear();
  }

  subscribeStream(listener: (event: DeckMuseStreamEvent) => void): () => void {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1 && !this.#reconnectTimer) {
      void this.#ensureConnected().catch(() => undefined);
    }
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size) this.#cancelReconnect();
    };
  }

  #cancelReconnect(): void {
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#retryDelayMs = 1_000;
  }

  #scheduleReconnect(minDelayMs = 0): void {
    if (this.#stopped || !this.#listeners.size || this.#reconnectTimer) return;
    const delay = Math.min(120_000, Math.max(this.#retryDelayMs, minDelayMs));
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#ensureConnected({ silent: true }).catch(() => undefined);
    }, delay);
    this.#reconnectTimer.unref?.();
    this.#retryDelayMs = Math.min(30_000, Math.max(this.#retryDelayMs, Math.min(delay, 30_000)) * 2);
  }

  #emit(event: DeckMuseStreamEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual consumer failures.
      }
    }
  }

  async #emitOverview(): Promise<DeckMuseOverview> {
    const view = await this.overview({ autoConnect: false });
    this.#emit({ type: "overview", overview: view });
    return view;
  }

  #scheduleSessionEmit(sessionId: string, immediate = false): void {
    const existing = this.#sessionPushTimers.get(sessionId);
    if (immediate) {
      if (existing !== undefined) {
        clearTimeout(existing);
        this.#sessionPushTimers.delete(sessionId);
      }
      void this.#pushSessionNow(sessionId);
      return;
    }
    if (existing !== undefined) return;
    const timer = setTimeout(() => {
      this.#sessionPushTimers.delete(sessionId);
      void this.#pushSessionNow(sessionId);
    }, STREAM_THROTTLE_MS);
    timer.unref?.();
    this.#sessionPushTimers.set(sessionId, timer);
  }

  async #pushSessionNow(sessionId: string): Promise<void> {
    const detail = await this.session(sessionId);
    if (detail) this.#emit({ type: "session", session: detail });
  }

  async overview(options: { autoConnect?: boolean } = {}): Promise<DeckMuseOverview> {
    const paired = await hasPairingFiles(this.#museDir);
    const hasExternal = !paired && (await hasPairingFiles(this.#externalDir));
    let deviceId: string | null = null;
    let sdkTokenHint: string | null = null;
    if (paired) {
      try {
        const creds = await loadCredentials(this.#museDir);
        deviceId = creds.deviceId;
        sdkTokenHint = creds.sdkTokenHint ?? (creds.sdkToken ? creds.sdkToken.slice(0, 12) : null);
      } catch (error) {
        this.#connectionState = "error";
        this.#connectionError = error instanceof Error ? error.message : String(error);
      }
      if (options.autoConnect !== false && !this.#client && !this.#connecting && this.#connectionState === "idle") {
        void this.#ensureConnected().catch(() => undefined);
      }
    } else {
      this.#connectionState = "unpaired";
      this.#connectionError = null;
      this.#vm = null;
      this.#vms = [];
    }

    const selectedVmId = await this.#store.selectedVmId();
    const sessions = await this.#store.listSessions();
    return {
      paired,
      platformSupported: this.#platform === "darwin",
      hasExternalPairing: hasExternal,
      deviceId,
      sdkTokenHint,
      warning: this.#warning,
      connection: paired ? this.#connectionState : "unpaired",
      connectionError: paired ? this.#connectionError : null,
      selectedVmId,
      vm: this.#vm,
      vms: [...this.#vms],
      pairing: { ...this.#pairingState },
      sessions: sessions.map((s) => this.#toSummary(s)),
    };
  }

  async session(id = MAIN_MUSE_SESSION_ID): Promise<DeckMuseSessionDetail | null> {
    const targetId = id.trim() || MAIN_MUSE_SESSION_ID;
    const stored = await this.#store.getSession(targetId);
    if (!stored) return null;
    return this.#toDetail(stored);
  }

  #toSummary(session: StoredMuseSession): DeckMuseSessionSummary {
    const active = this.#activeTurns.get(session.id);
    return {
      id: session.id,
      kind: session.kind,
      title: session.title,
      updatedAt: session.updatedAt,
      preview: previewOf(session.messages),
      messageCount: session.messages.length,
      busy: active !== undefined,
      ...(active?.activityText ? { activityText: active.activityText } : {}),
    };
  }

  #toDetail(session: StoredMuseSession): DeckMuseSessionDetail {
    const active = this.#activeTurns.get(session.id);
    const err = active?.error ?? this.#sessionErrors.get(session.id);
    return {
      id: session.id,
      kind: session.kind,
      title: session.title,
      updatedAt: session.updatedAt,
      busy: active !== undefined,
      ...(active?.activityText ? { activityText: active.activityText } : {}),
      ...(err ? { error: err } : {}),
      messages: session.messages,
    };
  }

  async action(input: DeckMuseActionInput): Promise<DeckMuseActionResult> {
    switch (input.action) {
      case "pair-start": {
        this.#startPairing(input.sdkToken, input.probe === true);
        return { overview: await this.#emitOverview() };
      }
      case "pair-cancel": {
        this.#pairingAbort?.abort();
        this.#pairingAbort = null;
        this.#pairingState = { state: "idle" };
        return { overview: await this.#emitOverview() };
      }
      case "pair-import": {
        if (this.#pairingAbort) throw new MuseError("正在进行蓝牙配对，请先取消");
        if (!(await hasPairingFiles(this.#externalDir))) {
          throw new MuseError("未找到可导入的本机 Muse 配对凭据");
        }
        this.#disconnectClient();
        await importExternalPairing(this.#externalDir, this.#museDir);
        this.#pairingState = { state: "idle" };
        this.#connectionState = "idle";
        this.#connectionError = null;
        this.#wakePolicy = new MuseWakePolicy(() => this.#now().getTime());
        await this.#ensureConnected().catch(() => undefined);
        await this.#historySyncPromise;
        return { overview: await this.#emitOverview() };
      }
      case "unpair": {
        this.#pairingAbort?.abort();
        this.#pairingAbort = null;
        for (const active of this.#activeTurns.values()) active.controller.abort();
        this.#activeTurns.clear();
        this.#disconnectClient();
        await unpair(this.#museDir);
        this.#pairingState = { state: "idle" };
        this.#connectionState = "unpaired";
        this.#connectionError = null;
        this.#wakePolicy = new MuseWakePolicy(() => this.#now().getTime());
        this.#warning = null;
        this.#vm = null;
        this.#vms = [];
        return { overview: await this.#emitOverview() };
      }
      case "reconnect": {
        this.#disconnectClient();
        this.#connectionState = "idle";
        this.#connectionError = null;
        await this.#ensureConnected().catch((error) => {
          if (!(error instanceof MuseVmSuspendedError)) throw error;
        });
        await this.#historySyncPromise;
        return { overview: await this.#emitOverview() };
      }
      case "select-vm": {
        await this.#store.setSelectedVmId(input.vmId);
        this.#disconnectClient();
        this.#connectionState = "idle";
        this.#connectionError = null;
        if (await hasPairingFiles(this.#museDir)) {
          await this.#ensureConnected().catch((error) => {
            if (!(error instanceof MuseVmSuspendedError)) throw error;
          });
        }
        return { overview: await this.#emitOverview() };
      }
      case "session-create": {
        const created = await this.#store.createSideSession(input.title);
        const overview = await this.#emitOverview();
        return {
          overview,
          createdSessionId: created.id,
          session: this.#toDetail(created),
        };
      }
      case "session-rename": {
        const updated = await this.#store.renameSession(input.id, input.title);
        const overview = await this.#emitOverview();
        const detail = this.#toDetail(updated);
        this.#emit({ type: "session", session: detail });
        return { overview, session: detail };
      }
      case "session-delete": {
        this.#activeTurns.get(input.id)?.controller.abort();
        this.#activeTurns.delete(input.id);
        this.#sessionErrors.delete(input.id);
        this.#sideReplayScopes.delete(input.id);
        await this.#store.deleteOrClearSession(input.id);
        const overview = await this.#emitOverview();
        if (input.id === MAIN_MUSE_SESSION_ID) {
          const mainDetail = await this.session(MAIN_MUSE_SESSION_ID);
          if (mainDetail) this.#emit({ type: "session", session: mainDetail });
        }
        return { overview };
      }
      case "turn-cancel": {
        const running = this.#activeTurns.get(input.sessionId);
        if (running) {
          running.controller.abort(new MuseError("已停止等待回复"));
          this.#activeTurns.delete(input.sessionId);
        }
        const overview = await this.#emitOverview();
        const detail = await this.session(input.sessionId);
        if (detail) this.#emit({ type: "session", session: detail });
        return { overview, ...(detail ? { session: detail } : {}) };
      }
    }
  }

  #startPairing(sdkToken: string | undefined, probe: boolean): void {
    if (this.#pairingAbort) return;
    const abort = new AbortController();
    this.#pairingAbort = abort;
    this.#pairingState = {
      state: "compiling",
      message: "正在准备蓝牙配对环境…",
    };
    void (async () => {
      try {
        const creds = await this.#pairImpl({
          directory: this.#museDir,
          sdkToken,
          probe,
          signal: abort.signal,
          homeDir: this.#homeDir,
          onProgress: (ev) => {
            if (this.#pairingAbort !== abort) return;
            this.#pairingState = {
              state: ev.phase,
              ...(ev.deviceName ? { deviceName: ev.deviceName } : {}),
              message: ev.message,
            };
            void this.#emitOverview();
          },
        });
        if (this.#pairingAbort !== abort) return;
        this.#pairingAbort = null;
        if (probe) {
          this.#pairingState = {
            state: "idle",
            message: "蓝牙发现测试成功：手机已可识别本机，可填入 SDK Token 正式配对。",
          };
          await this.#emitOverview();
          return;
        }
        if (creds) {
          this.#disconnectClient();
          this.#wakePolicy = new MuseWakePolicy(() => this.#now().getTime());
          this.#pairingState = { state: "idle" };
          this.#connectionState = "idle";
          this.#connectionError = null;
          await this.#ensureConnected().catch(() => undefined);
          await this.#emitOverview();
        }
      } catch (error) {
        if (this.#pairingAbort !== abort) return;
        this.#pairingAbort = null;
        if (abort.signal.aborted) {
          this.#pairingState = { state: "idle" };
        } else {
          this.#pairingState = {
            state: "error",
            error: error instanceof Error ? error.message : String(error),
          };
        }
        await this.#emitOverview();
      }
    })();
  }

  #disconnectClient(): void {
    this.#generation++;
    this.#cancelReconnect();
    this.#connectAbort?.abort(new MuseError("连接已取消"));
    this.#connectAbort = null;
    this.#mainSubAbort?.abort();
    this.#mainSubAbort = null;
    const current = this.#client;
    this.#client = null;
    this.#historySyncPromise = null;
    this.#connecting = null;
    if (current) {
      try {
        current.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  async #ensureConnected(options: { silent?: boolean } = {}): Promise<MuseClientLike> {
    if (this.#stopped) throw new MuseError("服务已停止");
    if (this.#client && !this.#client.closed) return this.#client;
    if (this.#connecting) return this.#connecting;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    const generation = ++this.#generation;
    const current = () => this.#generation === generation;
    this.#connectAbort?.abort(new MuseError("连接已取消"));
    const connectAbort = new AbortController();
    this.#connectAbort = connectAbort;

    const task = (async (): Promise<MuseClientLike> => {
      const paired = await hasPairingFiles(this.#museDir);
      if (!current()) throw new MuseError("连接已取消");
      if (!paired) {
        this.#connectionState = "unpaired";
        throw new MuseError("尚未配对 Muse，请先完成蓝牙配对。");
      }
      if (!options.silent || (this.#connectionState !== "error" && this.#connectionState !== "waiting")) {
        this.#connectionState = "connecting";
        this.#connectionError = null;
        void this.#emitOverview();
      }
      const credentials = await loadCredentials(this.#museDir);
      const selectedVmId = await this.#store.selectedVmId();
      if (!current()) throw new MuseError("连接已取消");
      this.#warning = null;
      const client = await this.#connectImpl({
        credentials,
        signal: connectAbort.signal,
        wakePolicy: this.#wakePolicy,
        ...(selectedVmId ? { vmId: selectedVmId } : {}),
        onCredentials: async (next) => {
          if (!current()) throw new MuseError("连接已取消");
          await saveCredentials(next, this.#museDir);
        },
        onWarning: (msg) => {
          if (current()) this.#warning = msg;
        },
      });
      if (!current()) {
        client.close();
        throw new MuseError("连接已取消");
      }
      if (client.closed) throw new MuseNetworkError("Muse 连接已关闭");
      this.#cancelReconnect();
      this.#client = client;
      this.#connectionState = "connected";
      this.#connectionError = null;
      this.#vm = { id: client.vm.id, name: client.vm.name };
      this.#vms = client.vms.map((v) => ({ id: v.id, name: v.name, isDefault: v.isDefault }));

      client.onDisconnect((err) => {
        if (this.#client !== client) return;
        this.#client = null;
        this.#mainSubAbort?.abort();
        this.#mainSubAbort = null;
        if (!this.#stopped) {
          this.#connectionState = "error";
          this.#connectionError = err.message;
          if (!(err instanceof MuseProtocolError)) this.#scheduleReconnect();
          void this.#emitOverview();
        }
      });

      this.#startMainSubscription(client);
      const historyTask = this.#syncMainHistory(client).finally(() => {
        if (this.#historySyncPromise === historyTask) this.#historySyncPromise = null;
      });
      this.#historySyncPromise = historyTask;
      void this.#emitOverview();
      return client;
    })();

    this.#connecting = task;
    try {
      return await task;
    } catch (error) {
      if (!current() || this.#connectionState === "unpaired") throw error;
      const nextError = error instanceof Error ? error.message : String(error);
      const state = error instanceof MuseVmSuspendedError ? "waiting" : "error";
      const unchanged = this.#connectionState === state && this.#connectionError === nextError;
      this.#connectionState = state;
      this.#connectionError = nextError;
      if (retryableConnectionError(error)) {
        // Keep discovering the VM while the SDK independently limits POST /vm/wake.
        this.#scheduleReconnect(error instanceof MuseVmSuspendedError ? 10_000 : 0);
      }
      if (!unchanged) void this.#emitOverview();
      throw error;
    } finally {
      if (this.#connectAbort === connectAbort) this.#connectAbort = null;
      if (this.#connecting === task) this.#connecting = null;
    }
  }

  /**
   * Background subscription on the user's Main Muse Chat:
   * captures messages typed on the user's phone/desktop Muse App (`message.user`)
   * as well as assistant replies initiated outside U-Brain!
   */
  #startMainSubscription(client: MuseClientLike): void {
    this.#mainSubAbort?.abort();
    const controller = new AbortController();
    this.#mainSubAbort = controller;

    void (async () => {
      try {
        const sub = await client.subscribe({ signal: controller.signal });
        const streamingText = new Map<string, string>();
        const streamingCitations = new Map<string, DeckMuseCitation[]>();
        for await (const event of sub) {
          if (controller.signal.aborted || this.#stopped) break;
          void this.#captureDebugEvent(event);
          await this.#handleMainBackgroundEvent(event, streamingText, streamingCitations);
        }
      } catch {
        // Reconnection happens automatically on next activity or overview warm.
      }
    })();
  }

  /**
   * 调试抓包：数据目录 `deck/muse/` 下存在 `debug-events` 文件时，把主订阅收到的全部原始事件
   * 追加到 `debug-events.jsonl`（含当前被白名单丢弃的卡片、工具调用等），用于逆向事件结构。
   * 原始 payload 可能含账号等敏感内容，仅落本机、不进 store、超过 8 MB 自动停止；删掉开关文件即关闭。
   */
  async #captureDebugEvent(event: ChatEvent): Promise<void> {
    try {
      await stat(join(this.#museDir, "debug-events"));
      const file = join(this.#museDir, "debug-events.jsonl");
      const size = await stat(file).then((s) => s.size, () => 0);
      if (size > 8 * 1024 * 1024) return;
      await appendFile(file, `${JSON.stringify({ at: this.#now().toISOString(), event: event.event, raw: event.raw })}\n`, {
        mode: 0o600,
      });
    } catch {
      // 开关文件不存在或写入失败：静默忽略，不影响正常对话。
    }
  }

  #rememberLocalUserId(id: string): void {
    this.#localUserIds.add(id);
    if (this.#localUserIds.size > 512) {
      const oldest = this.#localUserIds.values().next().value;
      if (oldest !== undefined) this.#localUserIds.delete(oldest);
    }
  }

  async #flushPendingRemoteUsers(): Promise<void> {
    if (this.#sendingMainCount > 0 || this.#pendingRemoteUsers.length === 0) return;
    const pending = this.#pendingRemoteUsers;
    this.#pendingRemoteUsers = [];
    let added = false;
    for (const item of pending) {
      if (this.#localUserIds.has(item.id)) continue;
      this.#rememberLocalUserId(item.id);
      await this.#store.upsertMessage(MAIN_MUSE_SESSION_ID, {
        id: `msg:${item.id}`,
        role: "user",
        text: item.text,
        createdAt: item.createdAt,
        done: true,
        origin: "app",
      });
      added = true;
    }
    if (added) {
      this.#scheduleSessionEmit(MAIN_MUSE_SESSION_ID, true);
      void this.#emitOverview();
    }
  }

  async #syncMainHistory(client: MuseClientLike): Promise<void> {
    if (!client.fetchHistory) return;
    try {
      const items = await client.fetchHistory(40);
      if (this.#client !== client || items.length === 0) return;
      const mapped: DeckMuseMessage[] = items.map((item) => {
        const isPresentation = (item.presentations?.length ?? 0) > 0;
        const id = isPresentation ? `pres:${item.presentations![0]!.id}` : `msg:${item.messageId}`;
        this.#mainReplayScope.retire([`message:${item.messageId}`]);
        if (item.role === "user") this.#rememberLocalUserId(item.messageId);
        const occurredIso = new Date(item.occurredAtMs).toISOString();
        return {
          id,
          role: item.role,
          text: item.text,
          createdAt: occurredIso,
          ...(isPresentation ? { updatedAt: occurredIso } : {}),
          done: true,
          origin: "app" as const,
          ...(item.presentations ? { presentations: item.presentations } : {}),
          ...(item.citations ? { citations: item.citations } : {}),
        };
      });
      const changed = await this.#store.mergeMainHistory(mapped);
      if (changed && !this.#stopped) {
        this.#scheduleSessionEmit(MAIN_MUSE_SESSION_ID, true);
        await this.#emitOverview();
      }
    } catch {
      // Best-effort history sync; live stream continues regardless.
    }
  }

  #eventTimestampIso(event: ChatEvent): string {
    const rawMs = event.raw.occurred_at_ms;
    if (typeof rawMs === "number" && Number.isFinite(rawMs)) {
      return new Date(rawMs).toISOString();
    }
    return this.#now().toISOString();
  }

  async #handleMainBackgroundEvent(
    event: ChatEvent,
    streamingText: Map<string, string>,
    streamingCitations: Map<string, DeckMuseCitation[]>,
  ): Promise<void> {
    const p = event.payload;
    // Main Chat events carry the user's Main Chat UUID in `session_id` with `is_thread: false`.
    // Only skip side-thread events (`is_thread === true`).
    if (p.is_thread === true) {
      return;
    }
    if (typeof p.visibility === "string" && p.visibility !== "public") {
      return;
    }

    if (event.event === "message.user" && p.role !== "assistant" && p.display_text_ready !== false) {
      const id = typeof p.message_id === "string" ? p.message_id : typeof p.id === "string" ? p.id : "";
      if (!id || this.#localUserIds.has(id)) return;
      this.#mainReplayScope.retire([`message:${id}`]);
      const rawText =
        typeof p.display_text === "string"
          ? p.display_text
          : typeof p.content === "string"
            ? p.content
            : typeof p.text === "string"
              ? p.text
              : "";
      const text = cleanControlChars(rawText).trim();
      if (!text) return;
      if (this.#sendingMainCount > 0) {
        if (this.#pendingRemoteUsers.length < 64) {
          this.#pendingRemoteUsers.push({ id, text, createdAt: this.#now().toISOString() });
        }
        return;
      }
      this.#rememberLocalUserId(id);
      await this.#store.upsertMessage(MAIN_MUSE_SESSION_ID, {
        id: `msg:${id}`,
        role: "user",
        text,
        createdAt: this.#now().toISOString(),
        done: true,
        origin: "app",
      });
      this.#scheduleSessionEmit(MAIN_MUSE_SESSION_ID, true);
      void this.#emitOverview();
      return;
    }

    if (event.event === "delta.presentation") {
      const id =
        typeof p.message_id === "string"
          ? p.message_id
          : typeof event.raw.message_id === "string"
            ? event.raw.message_id
            : typeof p.id === "string"
              ? p.id
              : "";
      const presentation = parsePresentation(p, id);
      if (!presentation) return;
      if (!this.#activeTurns.has(MAIN_MUSE_SESSION_ID) && id) {
        this.#mainReplayScope.retire([`message:${id}`]);
      }
      const occurredIso = this.#eventTimestampIso(event);
      await this.#store.upsertMessage(MAIN_MUSE_SESSION_ID, {
        id: `pres:${presentation.id}`,
        role: "assistant",
        text: "",
        createdAt: occurredIso,
        updatedAt: occurredIso,
        done: true,
        origin: this.#activeTurns.has(MAIN_MUSE_SESSION_ID) ? "local" : "app",
        presentations: [presentation],
      });
      this.#scheduleSessionEmit(MAIN_MUSE_SESSION_ID, true);
      void this.#emitOverview();
      return;
    }

    if (
      event.event === "delta.text_append" ||
      event.event === "delta.message_done" ||
      event.event === "message.assistant"
    ) {
      if (p.role === "user") return;
      const id =
        typeof p.message_id === "string"
          ? p.message_id
          : typeof event.raw.message_id === "string"
            ? event.raw.message_id
            : typeof p.id === "string"
              ? p.id
              : "";
      if (!id) return;
      let text = streamingText.get(id) ?? "";
      let done = false;
      const parsedCitations = parseCitations(event.raw.resources ?? p.resources);
      if (parsedCitations.length > 0) {
        streamingCitations.set(id, parsedCitations);
        if (streamingCitations.size > 64) {
          const first = streamingCitations.keys().next().value;
          if (first !== undefined) streamingCitations.delete(first);
        }
      }
      const citations = parsedCitations.length > 0 ? parsedCitations : (streamingCitations.get(id) ?? []);
      if (event.event === "delta.text_append" && typeof p.text === "string") {
        text += cleanControlChars(p.text);
        streamingText.set(id, text);
      } else {
        let finalText: unknown = p.display_text;
        if (typeof finalText !== "string") {
          finalText = transcriptText(p.transcript, id);
          if (!finalText && typeof p.transcript !== "string") finalText = p.content;
        }
        if (typeof finalText === "string") text = cleanControlChars(finalText);
        if (event.event === "delta.message_done" || p.display_text_ready !== false) {
          done = true;
          streamingText.delete(id);
          streamingCitations.delete(id);
        } else {
          streamingText.set(id, text);
        }
      }
      if (streamingText.size > 64) {
        const first = streamingText.keys().next().value;
        if (first !== undefined) streamingText.delete(first);
      }
      if (!text && citations.length === 0 && !done) return;
      if (!this.#activeTurns.has(MAIN_MUSE_SESSION_ID) && done) {
        this.#mainReplayScope.retire([`message:${id}`]);
      }
      await this.#store.upsertMessage(
        MAIN_MUSE_SESSION_ID,
        {
          id: `msg:${id}`,
          role: "assistant",
          text,
          createdAt: this.#eventTimestampIso(event),
          done,
          ...(this.#activeTurns.has(MAIN_MUSE_SESSION_ID) ? { origin: "local" as const } : { origin: "app" as const }),
          ...(citations.length > 0 ? { citations } : {}),
        },
        { persist: done },
      );
      this.#scheduleSessionEmit(MAIN_MUSE_SESSION_ID, done);
      if (done) void this.#emitOverview();
    }
  }

  async send(input: DeckMuseSendInput): Promise<DeckMuseSendResult> {
    const targetId = input.sessionId.trim() || MAIN_MUSE_SESSION_ID;
    const session = await this.#store.getSession(targetId);
    if (!session) throw new MuseError("找不到该 Muse 会话");
    // A sleeping VM cannot accept this turn. Fail before the optimistic
    // message is persisted so the composer can keep its text and images.
    if (!this.#client || this.#client.closed) {
      await this.#ensureConnected({ silent: true });
    }
    if (this.#activeTurns.has(targetId)) {
      throw new MuseError("当前会话正在等待 Muse 回复，请等待完成或先点击停止");
    }

    const attachments: ImageAttachment[] = (input.images ?? []).map((img) => ({
      filename: img.filename,
      mimeType: img.mimeType,
      data: new Uint8Array(Buffer.from(img.dataBase64, "base64")),
    }));
    validateMessage(input.text, attachments);

    const previewImages: DeckMuseImageView[] | undefined = compactImages(
      (input.images ?? []).map((img) => ({
        filename: img.filename,
        mimeType: img.mimeType,
        dataUrl: `data:${img.mimeType};base64,${img.dataBase64}`,
      })),
    );

    const localMessageId = `local:${randomUUID()}`;
    const userMessage: DeckMuseMessage = {
      id: localMessageId,
      role: "user",
      text: input.text.trim(),
      createdAt: this.#now().toISOString(),
      done: true,
      origin: "local",
      ...(previewImages ? { images: previewImages } : {}),
    };

    this.#sessionErrors.delete(targetId);
    const controller = new AbortController();
    this.#activeTurns.set(targetId, { controller });
    await this.#store.upsertMessage(targetId, userMessage);

    // Kick off the streaming turn asynchronously so the HTTP send returns immediately with optimistic UI state.
    void this.#executeTurn({
      sessionId: targetId,
      isMain: session.kind === "main",
      initializedOnServer: session.initializedOnServer,
      localUserMessageId: localMessageId,
      userMessage,
      text: input.text,
      attachments,
      controller,
    });

    const overview = await this.#emitOverview();
    const detail = (await this.session(targetId))!;
    this.#emit({ type: "session", session: detail });
    return { overview, session: detail };
  }

  async #executeTurn(params: {
    sessionId: string;
    isMain: boolean;
    initializedOnServer: boolean;
    localUserMessageId: string;
    userMessage: DeckMuseMessage;
    text: string;
    attachments: ImageAttachment[];
    controller: AbortController;
  }): Promise<void> {
    const { sessionId, isMain, localUserMessageId, userMessage, text, attachments, controller } = params;
    let failure: string | undefined;
    try {
      const client = await this.#ensureConnected();
      if (isMain) {
        await this.#runMainTurn(client, localUserMessageId, userMessage, text, attachments, controller);
      } else if (!params.initializedOnServer) {
        await this.#runFirstSideTurn(client, sessionId, localUserMessageId, userMessage, text, attachments, controller);
      } else {
        await this.#runOwnedSideTurn(client, sessionId, text, attachments, controller);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!controller.signal.aborted) {
        this.#sessionErrors.set(sessionId, message);
        failure = message;
      } else {
        failure = "已停止";
      }
    } finally {
      // 主对话的 local: 消息会在 ack 后换成服务端 id；一轮结束仍未替换说明没送达，
      // 持久化标出来，免得历史同步时被当成"发送中"一直钉在末尾。
      if (isMain) {
        await this.#store
          .markUndelivered(sessionId, localUserMessageId, `未送达：${failure ?? "未收到 Muse 确认"}`)
          .catch(() => false);
      }
      if (this.#activeTurns.get(sessionId)?.controller === controller) {
        this.#activeTurns.delete(sessionId);
      }
      await this.#store.flush();
      this.#scheduleSessionEmit(sessionId, true);
      await this.#emitOverview();
    }
  }

  async #applyTurnEvent(sessionId: string, event: TurnEvent, controller: AbortController): Promise<void> {
    const active = this.#activeTurns.get(sessionId);
    if (!active || active.controller !== controller) return;
    if (event.type === "agent-status") {
      active.activityText = event.activityText || event.activityCode;
      this.#scheduleSessionEmit(sessionId, false);
      return;
    }
    if (event.type === "task-finished") {
      active.activityText = undefined;
      return;
    }
    if (event.type === "presentation") {
      const occurredIso =
        event.occurredAtMs !== undefined
          ? new Date(event.occurredAtMs).toISOString()
          : this.#now().toISOString();
      await this.#store.upsertMessage(sessionId, {
        id: `pres:${event.presentation.id}`,
        role: "assistant",
        text: "",
        createdAt: occurredIso,
        updatedAt: occurredIso,
        done: true,
        origin: "local",
        presentations: [event.presentation],
      });
      this.#scheduleSessionEmit(sessionId, true);
      return;
    }
    if (event.type === "reply") {
      if (event.text || (event.citations && event.citations.length > 0) || event.done) {
        await this.#store.upsertMessage(
          sessionId,
          {
            id: `msg:${event.messageId}`,
            role: "assistant",
            text: event.text,
            createdAt: this.#now().toISOString(),
            done: event.done,
            origin: "local",
            ...(event.citations && event.citations.length > 0 ? { citations: [...event.citations] } : {}),
          },
          { persist: event.done },
        );
        this.#scheduleSessionEmit(sessionId, event.done);
      }
    }
  }

  async #runMainTurn(
    client: MuseClientLike,
    localUserMessageId: string,
    userMessage: DeckMuseMessage,
    text: string,
    attachments: ImageAttachment[],
    controller: AbortController,
  ): Promise<void> {
    const turn = new MuseTurn({ replayScope: this.#mainReplayScope });
    const timer = setTimeout(() => controller.abort(new MuseError("等待 Muse 回复超时")), FIRST_SIDE_TURN_TIMEOUT_MS);
    let sub: Awaited<ReturnType<MuseClientLike["subscribe"]>> | undefined;
    let iterator: AsyncIterator<ChatEvent> | undefined;
    this.#sendingMainCount++;
    let sendDecided = false;
    try {
      sub = await client.subscribe({ signal: controller.signal });
      iterator = sub[Symbol.asyncIterator]();
      let next = iterator.next().then((value) => ({ kind: "event" as const, value }));
      void next.catch(() => {});
      const ackPromise = client
        .sendMessage(text, { ...(attachments.length ? { images: attachments } : {}), signal: controller.signal })
        .then(async (ack) => {
          for (const id of acknowledgementIds(ack)) this.#rememberLocalUserId(id);
          await this.#store.upsertMessage(
            MAIN_MUSE_SESSION_ID,
            { ...userMessage, id: `msg:${ack.messageId}`, error: undefined },
            { replaceId: localUserMessageId },
          );
          if (!sendDecided) {
            sendDecided = true;
            this.#sendingMainCount = Math.max(0, this.#sendingMainCount - 1);
            await this.#flushPendingRemoteUsers();
          }
          return { kind: "ack" as const, value: ack };
        });
      void ackPromise.catch(() => {});

      for (;;) {
        const pending = turn.acknowledged ? next : Promise.race([next, ackPromise]);
        const result = await raceDelay(pending, turn.completionDelay(), controller.signal);
        if (result === undefined) return;
        let updates: TurnEvent[];
        if (result.kind === "ack") {
          updates = turn.acknowledge(result.value);
        } else {
          if (result.value.done) {
            if (turn.complete()) return;
            throw new MuseError("Muse 订阅流在回复完成前关闭");
          }
          updates = turn.feed(result.value.value);
          next = iterator.next().then((value) => ({ kind: "event" as const, value }));
          void next.catch(() => {});
        }
        for (const u of updates) {
          await this.#applyTurnEvent(MAIN_MUSE_SESSION_ID, u, controller);
        }
        if (turn.complete()) return;
      }
    } finally {
      clearTimeout(timer);
      if (!sendDecided) {
        this.#sendingMainCount = Math.max(0, this.#sendingMainCount - 1);
        await this.#flushPendingRemoteUsers();
      }
      sub?.close();
      try {
        await iterator?.return?.();
      } finally {
        turn.retire();
      }
    }
  }

  /**
   * First message in a brand-new Side Chat:
   * Muse returns HTTP 404 on `/chat/subscribe` if the `sessionId` does not exist yet,
   * so we MUST create the thread with `sendMessage` first, then subscribe and track replies.
   */
  async #runFirstSideTurn(
    client: MuseClientLike,
    sessionId: string,
    localUserMessageId: string,
    userMessage: DeckMuseMessage,
    text: string,
    attachments: ImageAttachment[],
    controller: AbortController,
  ): Promise<void> {
    const scope = this.#replayScopeFor(sessionId);
    const turn = new MuseTurn({ sessionId, ownsChat: true, replayScope: scope });
    const timer = setTimeout(() => controller.abort(new MuseError("等待 Muse 回复超时")), FIRST_SIDE_TURN_TIMEOUT_MS);
    let sub: Awaited<ReturnType<MuseClientLike["subscribe"]>> | undefined;
    let iterator: AsyncIterator<ChatEvent> | undefined;
    try {
      const ack = await client.sendMessage(text, {
        sessionId,
        ...(attachments.length ? { images: attachments } : {}),
        signal: controller.signal,
      });
      await this.#store.markInitializedOnServer(sessionId);
      await this.#store.upsertMessage(
        sessionId,
        { ...userMessage, id: `msg:${ack.messageId}`, error: undefined },
        { replaceId: localUserMessageId },
      );

      for (const u of turn.acknowledge(ack)) {
        await this.#applyTurnEvent(sessionId, u, controller);
      }
      sub = await client.subscribe({ sessionId, signal: controller.signal });
      iterator = sub[Symbol.asyncIterator]();
      let next = iterator.next();
      void next.catch(() => {});
      for (;;) {
        const item = await raceDelay(next, turn.completionDelay(), controller.signal);
        if (item === undefined) return;
        if (item.done) {
          if (turn.complete()) return;
          throw new MuseError("Muse 子会话订阅在回复完成前关闭");
        }
        for (const u of turn.feed(item.value)) {
          await this.#applyTurnEvent(sessionId, u, controller);
        }
        if (turn.complete()) return;
        next = iterator.next();
        void next.catch(() => {});
      }
    } finally {
      clearTimeout(timer);
      sub?.close();
      try {
        await iterator?.return?.();
      } finally {
        turn.retire();
      }
    }
  }

  async #runOwnedSideTurn(
    client: MuseClientLike,
    sessionId: string,
    text: string,
    attachments: ImageAttachment[],
    controller: AbortController,
  ): Promise<void> {
    const scope = this.#replayScopeFor(sessionId);
    for await (const event of client.chat(text, {
      sessionId,
      ownsChat: true,
      replayScope: scope,
      ...(attachments.length ? { images: attachments } : {}),
      signal: controller.signal,
    })) {
      await this.#applyTurnEvent(sessionId, event, controller);
    }
  }

  #replayScopeFor(sessionId: string): ReplayScope {
    let scope = this.#sideReplayScopes.get(sessionId);
    if (!scope) {
      scope = new ReplayScope();
      this.#sideReplayScopes.set(sessionId, scope);
    }
    return scope;
  }
}

async function raceDelay<T>(pending: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve, reject) => {
        if (Number.isFinite(ms)) timer = setTimeout(() => resolve(undefined), ms);
        onAbort = () => reject(signal.reason ?? new MuseError("已取消"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
