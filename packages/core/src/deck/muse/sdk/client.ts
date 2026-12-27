// Adapted from Meta's muse-gadget-sdk and wong2/muse-client (Apache-2.0).
import type { DeckMuseCitation, DeckMusePresentation } from "../types.js";
import { MuseAccount, object, requiredString, type AccountOptions, type MuseVM } from "./api.js";
import { NoiseConnection, NoiseUpgradeError, type MuseSocketFactory } from "./connection.js";
import { MuseError, MuseHttpError, MuseProtocolError, MuseVmSuspendedError } from "./errors.js";
import { decodeChatEvents, type ChatEvent } from "./events.js";
import { chatRequest, validateMessage, type MessageOptions } from "./message.js";
import { isActiveBrowserPresentation, parseCitations, parsePresentation } from "./presentation.js";
import {
  MuseTurn,
  ReplayScope,
  cleanControlChars,
  transcriptText,
  type ChatAcknowledgement,
  type TurnEvent,
  type TurnOptions,
} from "./turn.js";

export interface MuseHistoryItem {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  occurredAtMs: number;
  presentations?: DeckMusePresentation[] | undefined;
  citations?: DeckMuseCitation[] | undefined;
}

export interface ConnectOptions extends AccountOptions {
  vmId?: string | undefined;
  createSocket?: MuseSocketFactory | undefined;
  /** Skip POST /vm/wake when the selected VM matches this ID (after an earlier 401/403 refusal). */
  skipWakeForVmId?: string | undefined;
  /** Cancels in-flight discovery, wake polling, and connection setup. */
  signal?: AbortSignal | undefined;
  /** Test hook for wake polling delay. */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

const SUSPENDED_VM_STATES = new Set(["SUSPENDED", "STOPPED"]);
const WAKING_VM_STATES = new Set(["STARTING", "WAKING", "RESUMING", "PROVISIONING"]);
const WAKE_POLL_MAX = 6;
const WAKE_POLL_INTERVAL_MS = 1_500;
const MAX_RETRY_AFTER_MS = 120_000;

function selectVm(vms: readonly MuseVM[], vmId: string | undefined): MuseVM {
  const vm = vmId ? vms.find((v) => v.id === vmId) : vms.find((v) => v.isDefault) ?? vms[0];
  if (!vm) {
    throw new MuseError(vmId ? "找不到所选的 Muse VM" : "当前账号没有可用的 Muse VM");
  }
  return vm;
}

function normalizedVmState(vm: MuseVM): string | undefined {
  const trimmed = vm.state?.trim().toUpperCase();
  return trimmed || undefined;
}

function parseRetryAfterMs(headers?: Headers): number | undefined {
  const raw = headers?.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000));
  }
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) {
    const delta = at - Date.now();
    if (delta > 0) return Math.min(MAX_RETRY_AFTER_MS, delta);
  }
  return undefined;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new MuseError("连接已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new MuseError("连接已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SendOptions extends MessageOptions {
  signal?: AbortSignal | undefined;
}

export interface SubscribeOptions {
  sessionId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ChatOptions extends TurnOptions, SendOptions {
  timeoutMs?: number | undefined;
}

async function until<T>(pending: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve, reject) => {
        if (Number.isFinite(ms)) timer = setTimeout(() => resolve(undefined), ms);
        aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (aborted) signal.removeEventListener("abort", aborted);
  }
}

export async function* followTurn(
  client: Pick<MuseClient, "subscribe" | "sendMessage">,
  message: string,
  options: ChatOptions = {},
): AsyncGenerator<TurnEvent> {
  validateMessage(message, options.images);
  const timeoutMs = options.timeoutMs ?? 180_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new MuseError("超时时间不合法");
  }
  const turn = new MuseTurn(options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new MuseError("等待 Muse 回复超时")), timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let events: Awaited<ReturnType<MuseClient["subscribe"]>> | undefined;
  let iterator: AsyncIterator<ChatEvent> | undefined;
  try {
    signal.throwIfAborted();
    events = await client.subscribe({ sessionId: options.sessionId, signal });
    iterator = events[Symbol.asyncIterator]();
    let next = iterator.next().then((value) => ({ kind: "event" as const, value }));
    void next.catch(() => {});
    const ack = client
      .sendMessage(message, { sessionId: options.sessionId, images: options.images, signal })
      .then((value) => ({ kind: "ack" as const, value }));
    void ack.catch(() => {});
    for (;;) {
      const pending = turn.acknowledged ? next : Promise.race([next, ack]);
      const result = await until(pending, turn.completionDelay(), signal);
      if (result === undefined) return;
      let updates: TurnEvent[];
      if (result.kind === "ack") {
        updates = turn.acknowledge(result.value);
      } else {
        if (result.value.done) {
          if (turn.complete()) return;
          throw new MuseError("Muse 订阅流在回复完成前中断");
        }
        updates = turn.feed(result.value.value);
        next = iterator.next().then((value) => ({ kind: "event" as const, value }));
        void next.catch(() => {});
      }
      for (const update of updates) {
        yield update;
        signal.throwIfAborted();
      }
      if (turn.complete()) return;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    events?.close();
    try {
      await iterator?.return?.();
    } finally {
      turn.retire();
    }
  }
}

export function parseHistoryEvents(events: unknown): MuseHistoryItem[] {
  if (!Array.isArray(events)) return [];
  const byId = new Map<string, MuseHistoryItem>();
  for (const rawEntry of events) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const eventName = typeof entry.event_name === "string" ? entry.event_name : "";
    if (eventName !== "message.user" && eventName !== "message.assistant" && eventName !== "delta.presentation") {
      continue;
    }
    const payload =
      entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
        ? (entry.payload as Record<string, unknown>)
        : {};
    if (payload.is_thread === true) continue;
    const visibility = payload.visibility ?? entry.visibility;
    if (typeof visibility === "string" && visibility !== "public") continue;
    const messageId =
      typeof entry.message_id === "string" && entry.message_id
        ? entry.message_id
        : typeof payload.message_id === "string" && payload.message_id
          ? payload.message_id
          : "";
    const occurredAtMs =
      typeof entry.occurred_at_ms === "number" && Number.isFinite(entry.occurred_at_ms)
        ? entry.occurred_at_ms
        : typeof payload.display_text_updated_at_ms === "number"
          ? payload.display_text_updated_at_ms
          : Date.now();
    if (eventName === "delta.presentation") {
      const presentation = parsePresentation(payload, messageId || undefined);
      if (!presentation) continue;
      const key = `pres:${presentation.id}`;
      const prev = byId.get(key);
      const prevCard = prev?.presentations?.[0];
      const wouldRegress =
        prev !== undefined &&
        occurredAtMs === prev.occurredAtMs &&
        prevCard !== undefined &&
        !isActiveBrowserPresentation(prevCard) &&
        isActiveBrowserPresentation(presentation);
      if (!prev || (occurredAtMs >= prev.occurredAtMs && !wouldRegress)) {
        byId.set(key, {
          messageId: presentation.id,
          role: "assistant",
          text: "",
          occurredAtMs,
          presentations: [presentation],
        });
      }
      continue;
    }
    if (payload.display_text_ready === false || entry.display_text_ready === false) continue;
    if (!messageId) continue;
    const role: "user" | "assistant" = eventName === "message.user" ? "user" : "assistant";
    let rawText: unknown = entry.display_text ?? payload.display_text;
    if (typeof rawText !== "string" && role === "assistant") {
      rawText = transcriptText(payload.transcript, messageId);
    }
    if (typeof rawText !== "string") {
      rawText = payload.content ?? payload.text;
    }
    const text = typeof rawText === "string" ? cleanControlChars(rawText).trim() : "";
    const citations = role === "assistant" ? parseCitations(entry.resources ?? payload.resources) : [];
    if (!text && citations.length === 0) continue;
    const key = `msg:${messageId}`;
    const prev = byId.get(key);
    if (prev && occurredAtMs < prev.occurredAtMs) {
      const mergedText = prev.text || text;
      const mergedCitations = prev.citations ?? (citations.length > 0 ? citations : undefined);
      if (mergedText !== prev.text || mergedCitations !== prev.citations) {
        byId.set(key, {
          ...prev,
          text: mergedText,
          ...(mergedCitations ? { citations: mergedCitations } : {}),
        });
      }
      continue;
    }
    const mergedText = text || prev?.text || "";
    const mergedCitations = citations.length > 0 ? citations : prev?.citations;
    byId.set(key, {
      messageId,
      role,
      text: mergedText,
      occurredAtMs,
      ...(mergedCitations && mergedCitations.length > 0 ? { citations: mergedCitations } : {}),
    });
  }
  return [...byId.values()].sort((a, b) => a.occurredAtMs - b.occurredAtMs);
}

export class MuseClient {
  readonly #replayScope = new ReplayScope();
  readonly #ownedChats = new Set<string>();

  private constructor(
    private readonly connection: NoiseConnection,
    public readonly vm: Omit<MuseVM, "authToken">,
    public readonly vms: ReadonlyArray<Omit<MuseVM, "authToken">>,
  ) {}

  get closed(): boolean {
    return this.connection.closed;
  }

  onDisconnect(listener: (error: Error) => void): () => void {
    return this.connection.onDisconnect(listener);
  }

  static async connect(options: ConnectOptions): Promise<MuseClient> {
    const account = new MuseAccount(options);
    const sleep = options.sleep ?? defaultSleep;
    const signal = options.signal;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let vms = await account.listVMs(signal);
      let vm = selectVm(vms, options.vmId);
      const state = normalizedVmState(vm);
      if (state && WAKING_VM_STATES.has(state)) {
        throw new MuseVmSuspendedError("Muse 虚拟机正在启动中，请稍候自动重连…", state, { vmId: vm.id });
      }
      if (state && SUSPENDED_VM_STATES.has(state)) {
        if (options.skipWakeForVmId === vm.id) {
          throw new MuseVmSuspendedError(
            "Muse 虚拟机已休眠，请打开手机或桌面 Muse App 唤醒，唤醒后将自动重连",
            state,
            { vmId: vm.id, wakeRefused: true },
          );
        }
        let wake: { ok: boolean; status: number; headers?: Headers };
        try {
          wake = await account.wakeVM(vm.id, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          wake = { ok: false, status: 0 };
        }
        if (!wake.ok) {
          if (wake.status === 401 || wake.status === 403) {
            throw new MuseVmSuspendedError(
              "Muse 虚拟机已休眠，请打开手机或桌面 Muse App 唤醒，唤醒后将自动重连",
              state,
              { vmId: vm.id, wakeRefused: true },
            );
          }
          if (wake.status === 429) {
            throw new MuseVmSuspendedError(
              "Muse 唤醒请求过于频繁，请稍候自动重试或打开 Muse App 唤醒",
              state,
              { vmId: vm.id, retryAfterMs: parseRetryAfterMs(wake.headers) },
            );
          }
          if (wake.status >= 400 && wake.status < 500 && wake.status !== 408) {
            throw new MuseHttpError(wake.status, "/vm/wake");
          }
          throw new MuseVmSuspendedError(
            "Muse 虚拟机已休眠，自动唤醒暂时失败，请稍候自动重试或打开 Muse App 唤醒",
            state,
            { vmId: vm.id },
          );
        }
        const targetVmId = vm.id;
        let currentState: string | undefined = state;
        for (let poll = 0; poll < WAKE_POLL_MAX; poll++) {
          await sleep(WAKE_POLL_INTERVAL_MS, signal);
          signal?.throwIfAborted();
          vms = await account.listVMs(signal);
          const locked = vms.find((entry) => entry.id === targetVmId);
          if (!locked) {
            currentState = state;
            continue;
          }
          vm = locked;
          currentState = normalizedVmState(vm);
          if (!currentState || (!SUSPENDED_VM_STATES.has(currentState) && !WAKING_VM_STATES.has(currentState))) {
            break;
          }
        }
        if (currentState && (SUSPENDED_VM_STATES.has(currentState) || WAKING_VM_STATES.has(currentState))) {
          throw new MuseVmSuspendedError("Muse 虚拟机正在唤醒中，请稍候自动重连…", currentState, { vmId: targetVmId });
        }
      }
      signal?.throwIfAborted();
      const host = account.credentials.noiseHost || "hatch.metaaivm.com";
      if (/[\s/@?#\\]/u.test(host)) throw new MuseError("无效的 Noise 主机地址");
      const url = `wss://${host}/v1/noise?vm_id=${encodeURIComponent(vm.id)}`;
      try {
        const connection = await NoiseConnection.connect(url, vm.authToken, options.createSocket);
        if (signal?.aborted) {
          connection.close();
          signal.throwIfAborted();
        }
        const { authToken: _ignored, ...publicVM } = vm;
        const publicVMs = vms.map(({ authToken: _t, ...rest }) => rest);
        return new MuseClient(connection, publicVM, publicVMs);
      } catch (error) {
        if (attempt === 0 && error instanceof NoiseUpgradeError && !signal?.aborted) {
          // Edge credentials may have rotated independently; refresh device token and retry once.
          if (account.credentials.refreshToken) {
            await account.refresh(signal).catch(() => undefined);
          }
          continue;
        }
        throw error;
      }
    }
  }

  async sendMessage(message: string, options: SendOptions = {}): Promise<ChatAcknowledgement> {
    const timeout = AbortSignal.timeout(60_000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    signal.throwIfAborted();
    const body = chatRequest(message, options);
    signal.throwIfAborted();
    const response = await this.connection.open("/chat/stream", body, { method: "POST", signal });
    try {
      if (response.status < 200 || response.status >= 300) {
        throw new MuseHttpError(response.status, "/chat/stream");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new MuseProtocolError("发送确认响应超出大小上限");
        chunks.push(chunk);
      }
      const raw = object(JSON.parse(Buffer.concat(chunks).toString()));
      const result = object(raw.result ?? raw);
      return {
        messageId: requiredString(result.message_id, "message acknowledgement ID"),
        replyToMessageId: typeof result.reply_to_message_id === "string" ? result.reply_to_message_id : undefined,
        raw,
      };
    } finally {
      response.close();
    }
  }

  async *chat(message: string, options: ChatOptions = {}): AsyncGenerator<TurnEvent> {
    const owned = options.ownsChat ? options.sessionId : undefined;
    if (owned && this.#ownedChats.has(owned)) {
      throw new MuseError("当前会话已有进行中的对话，请等待回复完成或先停止");
    }
    if (owned) this.#ownedChats.add(owned);
    try {
      yield* followTurn(this, message, { ...options, replayScope: options.replayScope ?? this.#replayScope });
    } finally {
      if (owned) this.#ownedChats.delete(owned);
    }
  }

  async subscribe(options: SubscribeOptions = {}): Promise<AsyncIterable<ChatEvent> & { close(): void }> {
    const response = await this.connection.open(
      "/chat/subscribe",
      options.sessionId ? { session_id: options.sessionId } : {},
      { method: "POST", ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (response.status < 200 || response.status >= 300) {
      response.close();
      throw new MuseHttpError(response.status, "/chat/subscribe");
    }
    let consumed = false;
    return {
      close: response.close,
      [Symbol.asyncIterator]: async function* () {
        if (consumed) throw new MuseError("同一个订阅流只能消费一次");
        consumed = true;
        try {
          yield* decodeChatEvents(response.body);
        } finally {
          response.close();
        }
      },
    };
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Best-effort fetch of recent Main Chat history from the Muse VM (`GET /chat/history`).
   * Returns `[]` if the VM disables history or returns a non-2xx status.
   */
  async fetchHistory(limit = 40): Promise<MuseHistoryItem[]> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
    let response;
    try {
      response = await this.connection.open(`/chat/history?limit=${safeLimit}`, undefined, {
        method: "GET",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return [];
    }
    try {
      if (response.status < 200 || response.status >= 300) return [];
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) return [];
        chunks.push(chunk);
      }
      const parsed = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const result = object(parsed.result ?? parsed);
      return parseHistoryEvents(result.chat_events);
    } catch {
      return [];
    } finally {
      response.close();
    }
  }
}
