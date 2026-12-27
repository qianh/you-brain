import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { connect as connectTcp, type Socket as TcpSocket } from "node:net";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import {
  TUNNEL_CHUNK_BYTES,
  TUNNEL_HEARTBEAT_CAP,
  TUNNEL_RELAY_FRAME_MAX,
  TUNNEL_OPEN_KIND,
  TUNNEL_RESET_FRAME,
  TUNNEL_WS_GZIP_CAP,
  decodeTunnelMessage,
  deriveTunnelCipher,
  encodeTunnelMessage,
  newTunnelEphemeral,
  tunnelTranscript,
  verifyTunnelTranscript,
  type CmdFrame,
  type TunnelCipher,
  type TunnelMessage,
  type TunnelTarget,
} from "@you-brain/protocol";

import { validTerminalSize, type TerminalConnection, type TerminalSize, type TerminalOpenOptions, type Tty7TerminalEvents } from "../deck/tty7-terminal.js";
import { writeFileAtomic } from "../domain/atomic.js";
import { connectLan, LanLink, lanHello, parseLanOffer, TUNNEL_LAN_CAP, type LanOffer, type LanTiming } from "./lan.js";
import type { CommandOutcome } from "./ledger.js";
import type { DispatchSender } from "./policy.js";

/**
 * 设备间 T3 隧道（协议文档 §9）：把一台设备的指挥台里「另一台设备的 T3 与终端会话」经中转安全地搬过来。
 * 这里是传输层：通道（加密 + 保序）、目标端（把请求转给本机 T3 或 tty7）、发起端（HTTP / WebSocket 经隧道发出去）。
 * 本地转发（deck/t3/proxy.ts）与远端 tty7 桥（deck/tty7-tunnel.ts）通过 TunnelSession 的 fetch / socket / pair 使用它。
 */
export const TUNNEL_VIRTUAL_ORIGIN = "http://t3.tunnel";
/** 对端新版本处理 target="tty7" 时在响应头里带上此标记；旧版本转发给 T3 时不会带，用于识别旧版本。 */
export const TUNNEL_TTY7_HEADER = "x-ubrain-tty7";
/** 经隧道传输的实时终端二进制帧单块上限（小于 TUNNEL_CHUNK_BYTES，保证加密和 base64url 后远低于中转帧上限）。 */
export const TUNNEL_TTY7_CHUNK_BYTES = 48 * 1024;
/** 启用 ws-gzip 时单次尝试压缩的终端输出原始块大小（典型 ANSI/UTF-8 压缩率 8～15 倍，192 KB 压缩后约 15 KB）。 */
const TTY7_GZIP_RAW_BLOCK_BYTES = 192 * 1024;
/**
 * 终端输出两次发出之间的最短间隔（毫秒）：距上次发出已超过该间隔时立即发出（交互回显不加延迟），
 * 否则攒到间隔届满再合并成一帧发出；碰到控制事件时同步立即刷出。每个终端每秒最多约 30 帧数据，
 * 远低于中转的单设备限流（每分钟 12000 帧），长时间刷屏也不会被限流丢帧。
 */
const TERMINAL_COALESCE_MS = 33;
const WS_GZIP_MIN_BYTES = 512;
const MAX_WS_MESSAGE_BYTES = 32 * 1024 * 1024;
const TTY7_TERMINAL_PATH = "/api/deck/tty7/terminal";
const DEVICE_INFO_CAP = "device-info-v1";
/** 手机看邮箱走 `device` 通道的这个前缀（见 `mail/phone.ts`）。 */
const PHONE_MAIL_PATH = "/mailbox/";
const PHONE_MISSION_PATH = "/missions/";

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const IDLE_MS = 10 * 60_000;
const HEAD_TIMEOUT_MS = 60_000;
const OPEN_TIMEOUT_MS = 20_000;
const LAN_RETRY_MS = 60_000;
const MAX_AHEAD = 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_SESSIONS_PER_PEER = 4;
const MAX_SESSIONS = 16;

type Send = (to: string, sid: string, data: string) => Promise<void>;
type Headers2 = Array<[string, string]>;

/** 心跳间隔：距上次发帧满这么久就发一个 ping。 */
const HEARTBEAT_MS = 15_000;
/** 缺帧等待上限：后面的帧已到、前面某一帧这么久还没到，就认定它丢了。中转按连接保序转发，正常情况下不会乱序。 */
const GAP_MS = 10_000;

/** 通道的计时参数；缺省值用于线上，测试可调小。 */
export interface TunnelTiming {
  /** 心跳间隔；连续 3 个间隔收不到对端任何帧即判定隧道已死。 */
  heartbeatMs?: number;
  gapMs?: number;
}

/**
 * 一条隧道的一端：负责加密、按计数器保序、重放与篡改一律丢弃并关闭。
 *
 * 帧在封装时就占用了计数器，对端严格按计数器顺序处理，所以任何一帧没送到，后面的帧都会永远排队。
 * 因此以下情况一律判定通道已坏（关闭、给对端发明文 reset、交上层重新握手），不再静默卡住：
 * - 发送失败（中转限流、对端不在线、中转无响应）；
 * - 后面的帧已到、缺的那一帧超过 `gapMs` 仍未到；
 * - 协商了心跳时，连续 3 个心跳间隔收不到对端任何帧。
 */
export class TunnelChannel {
  readonly #cipher: TunnelCipher;
  readonly #send: (data: string) => Promise<void>;
  readonly #onMessage: (message: TunnelMessage) => void;
  readonly #onBroken: () => void;
  readonly #gapMs: number;
  readonly #heartbeatMs: number;
  /** 是否与对端协商了心跳。 */
  readonly heartbeat: boolean;
  #expected = 0;
  readonly #ahead = new Map<number, Buffer>();
  #closed = false;
  #gapTimer: ReturnType<typeof setTimeout> | null = null;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #lastSent = Date.now();
  #lastHeard = Date.now();
  /** 最近一次收发业务帧的时间（心跳不算），用于空闲回收。 */
  lastUsed = Date.now();
  /** 最近一次收到对端合法帧的时间（0 表示还没收到过）；请求超时时据此判断对端是否已经不认这条会话。 */
  lastReceived = 0;

  constructor(
    cipher: TunnelCipher,
    send: (data: string) => Promise<void>,
    onMessage: (message: TunnelMessage) => void,
    onBroken: () => void,
    options: { heartbeat?: boolean; timing?: TunnelTiming } = {},
  ) {
    this.#cipher = cipher;
    this.#send = send;
    this.#onMessage = onMessage;
    this.#onBroken = onBroken;
    this.#gapMs = options.timing?.gapMs ?? GAP_MS;
    this.#heartbeatMs = options.timing?.heartbeatMs ?? HEARTBEAT_MS;
    this.heartbeat = options.heartbeat === true;
    if (this.heartbeat) {
      this.#heartbeatTimer = setInterval(() => this.#tick(), Math.max(1, Math.floor(this.#heartbeatMs / 3)));
      (this.#heartbeatTimer as { unref?: () => void }).unref?.();
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  receive(data: string): void {
    this.#ingest(data, false);
  }

  /**
   * 认领一条新的局域网直连时用：只有解密成功、且计数器没见过（不是重放）才收下这一帧并返回 true；
   * 否则什么都不做，也不判坏通道（来路不明的连接不该能把会话搞断）。
   */
  receiveFresh(data: string): boolean {
    return this.#ingest(data, true);
  }

  /** 封装一帧但不经通道自己的发送函数发出：切换到直连时，由调用方立刻同步写到新连接上。 */
  sealNow(message: TunnelMessage): string {
    if (this.#closed) throw new Error("隧道已关闭");
    this.#lastSent = Date.now();
    return this.#cipher.seal(encodeTunnelMessage(message));
  }

  /** 传输层坏了（比如局域网直连断开）：按通道已坏处理。 */
  abort(): void {
    this.#break();
  }

  #ingest(data: string, strict: boolean): boolean {
    if (this.#closed) return false;
    let opened: { counter: number; plaintext: Buffer };
    try {
      opened = this.#cipher.open(data);
    } catch {
      if (!strict) this.#break();
      return false;
    }
    if (opened.counter < this.#expected || this.#ahead.has(opened.counter)) return false;
    const now = Date.now();
    this.#lastHeard = now;
    this.lastReceived = now;
    this.#ahead.set(opened.counter, opened.plaintext);
    if (this.#ahead.size > MAX_AHEAD) {
      this.#break();
      return false;
    }
    const before = this.#expected;
    for (let next = this.#ahead.get(this.#expected); next !== undefined; next = this.#ahead.get(this.#expected)) {
      this.#ahead.delete(this.#expected);
      this.#expected += 1;
      let message: TunnelMessage;
      try {
        message = decodeTunnelMessage(next);
      } catch {
        this.#break();
        return false;
      }
      if (message.k === "ping") continue;
      this.lastUsed = now;
      try {
        this.#onMessage(message);
      } catch {
        this.#break();
        return false;
      }
      if (this.#closed) return true;
    }
    if (this.#expected !== before) this.#clearGap();
    this.#armGap();
    return true;
  }

  post(message: TunnelMessage): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("隧道已关闭"));
    const now = Date.now();
    if (message.k !== "ping") this.lastUsed = now;
    const plain = encodeTunnelMessage(message);
    // 先估算再封装：封装会消耗计数器，超限的帧被中转丢掉后，对端按计数器保序会永远等它。
    if (Math.ceil((plain.length + 24) / 3) * 4 > TUNNEL_RELAY_FRAME_MAX) return Promise.reject(new Error("隧道帧超过中转上限"));
    this.#lastSent = now;
    const sealed = this.#cipher.seal(plain);
    // 计数器已经用掉：这一帧没送到，对端会永远等它，只能关掉重建。
    const broken = (error: unknown): never => {
      this.#break();
      throw error;
    };
    try {
      return this.#send(sealed).catch(broken);
    } catch (error) {
      return Promise.reject(error).catch(broken);
    }
  }

  /** 正常关闭：只停计时器，不通知对端（由上层决定发 bye 还是什么都不发）。 */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearGap();
    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    this.#ahead.clear();
  }

  /** 通道已坏：关闭、尽力给对端发明文 reset（让它也立刻关掉而不是干等），再交上层清理。 */
  #break(): void {
    if (this.#closed) return;
    this.close();
    try {
      void this.#send(TUNNEL_RESET_FRAME).catch(() => undefined);
    } catch {
      // 发不出去就算了，对端靠缺帧检测或心跳自己发现。
    }
    this.#onBroken();
  }

  #armGap(): void {
    if (this.#ahead.size === 0 || this.#gapTimer !== null || this.#closed) return;
    const waiting = this.#expected;
    this.#gapTimer = setTimeout(() => {
      this.#gapTimer = null;
      if (this.#closed) return;
      if (this.#expected === waiting && this.#ahead.size > 0) this.#break();
      else this.#armGap();
    }, this.#gapMs);
    (this.#gapTimer as { unref?: () => void }).unref?.();
  }

  #clearGap(): void {
    if (this.#gapTimer === null) return;
    clearTimeout(this.#gapTimer);
    this.#gapTimer = null;
  }

  #tick(): void {
    if (this.#closed) return;
    const now = Date.now();
    if (now - this.#lastHeard > this.#heartbeatMs * 3) {
      this.#break();
      return;
    }
    if (now - this.#lastSent >= this.#heartbeatMs) void this.post({ k: "ping" }).catch(() => undefined);
  }
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function* chunks(bytes: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += TUNNEL_CHUNK_BYTES) yield bytes.subarray(offset, offset + TUNNEL_CHUNK_BYTES);
}

/**
 * 编码单条 WebSocket 消息：
 * - 旧版对端（`!wsGzip`）原样发单帧；
 * - 新版对端（`wsGzip`）对 >= 512B 的文本/二进制消息尝试 gzip（level 1），并对超大消息按 48 KB 自动分片（`more: true`），
 *   避免 T3 大体积快照 JSON 超过中转单帧 160 KB 上限被丢弃。
 */
function encodeWsFrames(id: string, data: string | Uint8Array, wsGzip: boolean): Array<Extract<TunnelMessage, { k: "ws-msg" }>> {
  const isText = typeof data === "string";
  if (!wsGzip) {
    return [isText ? { k: "ws-msg", id, text: data } : { k: "ws-msg", id, body: b64(data) }];
  }
  const raw = isText ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (raw.length < WS_GZIP_MIN_BYTES && raw.length <= TUNNEL_TTY7_CHUNK_BYTES) {
    return [isText ? { k: "ws-msg", id, text: data } : { k: "ws-msg", id, body: b64(raw) }];
  }
  const gz = raw.length >= WS_GZIP_MIN_BYTES ? gzipSync(raw, { level: 1 }) : null;
  const useGzip = gz !== null && (gz.length + 16 < raw.length || (isText && raw.length > TUNNEL_TTY7_CHUNK_BYTES));
  if (!useGzip && raw.length <= TUNNEL_TTY7_CHUNK_BYTES) {
    return [isText ? { k: "ws-msg", id, text: data } : { k: "ws-msg", id, body: b64(raw) }];
  }
  const payload = useGzip ? gz! : raw;
  const out: Array<Extract<TunnelMessage, { k: "ws-msg" }>> = [];
  const total = Math.max(1, Math.ceil(payload.length / TUNNEL_TTY7_CHUNK_BYTES));
  for (let index = 0; index < total; index += 1) {
    const part = payload.subarray(index * TUNNEL_TTY7_CHUNK_BYTES, Math.min(payload.length, (index + 1) * TUNNEL_TTY7_CHUNK_BYTES));
    const encoded = b64(part);
    const more = index < total - 1;
    out.push({
      k: "ws-msg",
      id,
      ...(isText ? { text: encoded } : { body: encoded }),
      ...(useGzip ? { enc: "gzip" as const } : {}),
      ...(more ? { more: true } : {}),
    });
  }
  return out;
}

class WsReassembler {
  #parts: Buffer[] = [];
  #bytes = 0;

  push(message: Extract<TunnelMessage, { k: "ws-msg" }>): { kind: "text"; text: string } | { kind: "binary"; bytes: Buffer } | null {
    const isGzip = message.enc === "gzip";
    const isMultipart = message.more !== undefined || this.#parts.length > 0;
    if (!isGzip && !isMultipart) {
      if (message.text !== undefined) return { kind: "text", text: message.text };
      if (message.body !== undefined) return { kind: "binary", bytes: Buffer.from(message.body, "base64") };
      return { kind: "text", text: "" };
    }
    const isText = message.text !== undefined;
    const chunk = Buffer.from((isText ? message.text : message.body) ?? "", "base64");
    this.#bytes += chunk.length;
    if (this.#bytes > MAX_WS_MESSAGE_BYTES) {
      this.#parts = [];
      this.#bytes = 0;
      throw new Error("WebSocket 消息过大");
    }
    this.#parts.push(chunk);
    if (message.more === true) return null;
    const joined = this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts);
    this.#parts = [];
    this.#bytes = 0;
    const decoded = isGzip ? gunzipSync(joined, { maxOutputLength: MAX_WS_MESSAGE_BYTES }) : joined;
    return isText ? { kind: "text", text: decoded.toString("utf8") } : { kind: "binary", bytes: decoded };
  }
}

/** 同时在途的帧数。每帧都要等中转应答，逐帧串行时吞吐 = 帧大小 / 往返延迟，提高窗口可充分利用带宽延迟积。 */
const SEND_WINDOW = 16;

/**
 * 滑动窗口发送：帧的计数器在 `post` 调用时就按顺序定下了，接收端本来就按计数器重排，
 * 所以可以并发在途；任何一帧失败，后面的 `post` 与 `flush` 都抛出同一个错误。
 */
class Pipeline {
  readonly #inflight = new Set<Promise<void>>();
  #failure: { error: unknown } | null = null;

  #check(): void {
    if (this.#failure) throw this.#failure.error;
  }

  async post(send: () => Promise<void>): Promise<void> {
    this.#check();
    const task: Promise<void> = send()
      .catch((error: unknown) => {
        this.#failure ??= { error };
      })
      .finally(() => this.#inflight.delete(task));
    this.#inflight.add(task);
    while (this.#inflight.size >= SEND_WINDOW) await Promise.race(this.#inflight);
    this.#check();
  }

  async flush(): Promise<void> {
    await Promise.all([...this.#inflight]);
    this.#check();
  }
}

const SKIP_REQUEST_HEADERS = new Set(["host", "connection", "keep-alive", "upgrade", "content-length", "accept-encoding", "transfer-encoding", "te", "trailer"]);
/** 文本类响应值得压缩；图片、字体、压缩包本身已压缩，不再处理。 */
function isCompressible(contentType: string | null): boolean {
  if (contentType === null) return false;
  return /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml|wasm)|image\/svg\+xml)/iu.test(contentType);
}

const SKIP_RESPONSE_HEADERS =new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "te", "trailer", "upgrade"]);

function swapOrigin(value: string, from: string, to: string): string {
  return value.startsWith(from) ? to + value.slice(from.length) : value;
}

// ───────────────────────────── 目标端 ─────────────────────────────

export interface TunnelTty7Handler {
  /** 处理来自远端的 tty7 HTTP 请求（仅允许 /api/deck/tty7/*）。 */
  fetch(method: string, path: string, headers: Headers, body: Uint8Array): Promise<Response>;
  /** 打开到本机 tty7 某 pane 的实时终端连接。 */
  openTerminal(
    pane: number,
    size: TerminalSize,
    events: Tty7TerminalEvents,
    options?: TerminalOpenOptions,
  ): TerminalConnection;
}

export interface TunnelHostOptions {
  deviceId: string;
  authorize(frame: CmdFrame): Promise<{ ok: true; sender: DispatchSender } | { ok: false; error: string }>;
  signTranscript(transcript: string): Promise<string>;
  /** 本机 T3 的地址（http://127.0.0.1:3773/）。 */
  localUrl(): Promise<string>;
  /** 为对端浏览器签发一次性配对凭据；拿不到返回 null。 */
  pairCredential(): Promise<string | null>;
  /** 本机 tty7 终端会话桥；提供后远端可通过同一条加密隧道操作本机终端会话。 */
  tty7?: TunnelTty7Handler;
  deviceInfo?(sender: DispatchSender, resource: "thumbnail" | "services"): Promise<Response>;
  /** 手机来取发给它的文件（`/files/<id>`）；能不能取由实现方按发件记录判断。 */
  deviceFile?(sender: DispatchSender, path: string): Promise<Response>;
  /** 同账号的电脑或服务器来要邮箱授权码（`/mail/<邮箱 id>`）；给不给由实现方判断。 */
  deviceMail?(sender: DispatchSender, path: string): Promise<Response>;
  /** 手机看邮箱（`/mailbox/...`，可带请求体）；给不给由实现方判断。 */
  phoneMission?(sender: DispatchSender, method: string, path: string, body: Uint8Array): Promise<Response>;
  phoneAlma?(sender: DispatchSender): Promise<{origin:string; authorized():boolean; trusted?():Promise<boolean>}>;
  phoneMail?(sender: DispatchSender, method: string, path: string, body: Uint8Array): Promise<Response>;
  send: Send;
  fetch?: typeof fetch;
  /** 通道计时参数（测试用）。 */
  timing?: TunnelTiming;
  /** 本机的局域网直连监听；提供且对端支持时，握手应答里给出地址，对端连上后这条会话改走直连。 */
  lan?: { offer(): LanOffer | null };
  /**
   * 握手时取一次本机放行的能力：握手只要开了任一项就过，T3/终端（view）与设备浏览器（browse）在每条流上各自把关。
   * 不提供时只放行 T3 与终端。策略变了由 `restrict` 收紧已有会话。
   */
  permits?(): Promise<TunnelPermits>;
  /** 设备浏览器：替对端连本机网络上的 host:port（测试可替换）。 */
  connectNet?(host: string, port: number): TcpSocket;
}

export interface TunnelPermits {
  /** T3 与终端会话（viewT3）。 */
  view: boolean;
  /** 设备浏览器（browse）。 */
  browse: boolean;
}

/** 设备浏览器单条连接在途（已发出、中转还没确认）的字节数上限，超过就暂停读本机连接，避免对端慢时内存无限涨。 */
const NET_HIGH_WATER = 1024 * 1024;
const NET_LOW_WATER = 256 * 1024;
const NET_CONNECT_TIMEOUT_MS = 15_000;

/** 解析 `host:port` / `[v6]:port`；不合法返回 null。 */
export function parseNetTarget(value: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9A-Fa-f:.%a-zA-Z]+)\]|([^\s:/\[\]]+)):(\d{1,5})$/u.exec(value);
  if (!match) return null;
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const host = match[1] ?? match[2] ?? "";
  if (host === "" || host.length > 253) return null;
  return { host, port };
}

export function formatNetTarget(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

interface HostNet {
  socket: TcpSocket;
  inFlight: number;
  closed: boolean;
}

interface HostTerminal {
  connection?: TerminalConnection;
  inFlight: number;
  peerPaused: boolean;
  activeSends: number;
  outQueue: Array<{ message: TunnelMessage; rawBytes: number }>;
  pendingOut: Buffer[];
  pendingOutBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** 上一次把终端输出发出去的时间，用于限制发帧频率。 */
  lastFlushAt: number;
  inbound: WsReassembler;
  closed: boolean;
}

interface HostSocket {
  authorized?: () => boolean;
  socket: WebSocket;
  inbound: WsReassembler;
}

interface HostSession {
  sender: DispatchSender;
  from: string;
  sid: string;
  wsGzip: boolean;
  channel: TunnelChannel;
  /** 已认领的局域网直连；有就走它，没有走中转。 */
  lan: LanLink | null;
  requests: Map<string, { method: string; path: string; headers: Headers2; parts: Buffer[]; bytes: number; target: TunnelTarget }>;
  sockets: Map<string, HostSocket>;
  terminals: Map<string, HostTerminal>;
  nets: Map<string, HostNet>;
  permits: TunnelPermits;
  closed: boolean;
}

export class TunnelHost {
  readonly #options: TunnelHostOptions;
  readonly #sessions = new Map<string, HostSession>();
  readonly #fetch: typeof fetch;
  #sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(options: TunnelHostOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  /** 处理对端发来的签名指令 t3.tunnel.open；通过授权才建会话并回握手应答。 */
  async open(frame: CmdFrame): Promise<CommandOutcome> {
    const auth = await this.#options.authorize(frame);
    if (!auth.ok) return { ok: false, error: auth.error };
    const args = frame.cmd.args as { sid?: unknown; epk?: unknown; caps?: unknown } | null;
    const sid = typeof args?.sid === "string" ? args.sid : "";
    const epk = typeof args?.epk === "string" ? args.epk : "";
    if (!SID_RE.test(sid) || epk === "") return { ok: false, error: "参数不对：隧道握手" };
    const peerCaps = Array.isArray(args?.caps) ? args.caps.filter((cap): cap is string => typeof cap === "string") : [];
    const wsGzip = peerCaps.includes(TUNNEL_WS_GZIP_CAP);
    const heartbeat = peerCaps.includes(TUNNEL_HEARTBEAT_CAP);
    const lanOffer = peerCaps.includes(TUNNEL_LAN_CAP) ? (this.#options.lan?.offer() ?? null) : null;
    const caps = [
      ...(this.#options.deviceInfo && peerCaps.includes(DEVICE_INFO_CAP) ? [DEVICE_INFO_CAP] : []),
      ...(wsGzip ? [TUNNEL_WS_GZIP_CAP] : []),
      ...(heartbeat ? [TUNNEL_HEARTBEAT_CAP] : []),
      ...(lanOffer ? [TUNNEL_LAN_CAP] : []),
    ];
    const key = `${frame.from}\0${sid}`;
    if (this.#sessions.has(key)) return { ok: false, error: "隧道会话已存在" };
    const mine = [...this.#sessions.values()].filter((session) => session.from === frame.from);
    if (mine.length >= MAX_SESSIONS_PER_PEER) this.#closeOldest(mine);
    if (this.#sessions.size >= MAX_SESSIONS) return { ok: false, error: "本机的隧道数量已达上限" };

    let permits: TunnelPermits = { view: true, browse: false };
    if (this.#options.permits) {
      try {
        permits = await this.#options.permits();
      } catch {
        return { ok: false, error: "读不到本机策略" };
      }
    }
    const ephemeral = newTunnelEphemeral();
    let cipher: TunnelCipher;
    try {
      cipher = deriveTunnelCipher({ privateKey: ephemeral.privateKey, peerPublicKey: epk, sid, role: "responder" });
    } catch {
      return { ok: false, error: "参数不对：隧道握手" };
    }
    const sig = await this.#options.signTranscript(
      tunnelTranscript({ sid, initiator: frame.from, responder: this.#options.deviceId, initiatorKey: epk, responderKey: ephemeral.publicKey }),
    );
    const session: HostSession = {
      from: frame.from,
      sender: auth.sender,
      sid,
      wsGzip,
      channel: undefined as unknown as TunnelChannel,
      lan: null,
      requests: new Map(),
      sockets: new Map(),
      terminals: new Map(),
      nets: new Map(),
      permits,
      closed: false,
    };
    session.channel = new TunnelChannel(
      cipher,
      (data) => (session.lan ? session.lan.send(data) : this.#options.send(frame.from, sid, data)),
      (message) => void this.#handle(session, message).catch(() => undefined),
      () => this.#close(session),
      { heartbeat, ...(this.#options.timing ? { timing: this.#options.timing } : {}) },
    );
    this.#sessions.set(key, session);
    this.#startSweeper();
    return {
      ok: true,
      result: { epk: ephemeral.publicKey, sig, ...(caps.length > 0 ? { caps } : {}), ...(lanOffer ? { lan: lanOffer } : {}) },
    };
  }

  /**
   * 局域网直连的握手：`sealed` 必须能用这条会话的密钥解开、且计数器是新的，才认下这条连接，之后这条会话双向都走它。
   * 一条会话只认一条直连；直连断开就把会话判坏，对端经中转重新握手。
   */
  acceptLan(hello: { from: string; sid: string; sealed: string }, link: LanLink): boolean {
    const session = this.#sessions.get(`${hello.from}\0${hello.sid}`);
    if (!session || session.closed || session.lan) return false;
    if (!session.channel.receiveFresh(hello.sealed)) return false;
    if (session.closed) return false;
    session.lan = link;
    link.onFrame = (text) => session.channel.receive(text);
    link.onClose = () => {
      if (session.lan !== link) return;
      session.lan = null;
      session.channel.abort();
    };
    return true;
  }

  /** 中转转来的加密帧；返回本机是否有这条会话（没有的由 hub 决定是否回 reset）。收到 reset 就关闭会话。 */
  onFrame(from: string, sid: string, data: string): boolean {
    const session = this.#sessions.get(`${from}\0${sid}`);
    if (!session) return false;
    if (data === TUNNEL_RESET_FRAME) this.#close(session);
    else session.channel.receive(data);
    return true;
  }

  closeAll(notify = false): void {
    for (const session of [...this.#sessions.values()]) {
      if (notify) void session.channel.post({ k: "bye" }).catch(() => undefined);
      this.#close(session);
    }
  }

  /** 本机策略变了：被收回能力的会话发 bye 后关掉（对端下次请求重新握手，按新策略判断）；放开的直接生效。 */
  restrict(permits: TunnelPermits): void {
    for (const session of [...this.#sessions.values()]) {
      const revoked = (session.permits.view && !permits.view) || (session.permits.browse && !permits.browse);
      session.permits = { ...permits };
      if (!revoked) continue;
      void session.channel.post({ k: "bye" }).catch(() => undefined);
      this.#close(session);
    }
  }

  size(): number {
    return this.#sessions.size;
  }

  #closeOldest(sessions: HostSession[]): void {
    const oldest = sessions.reduce((a, b) => (a.channel.lastUsed <= b.channel.lastUsed ? a : b));
    this.#close(oldest);
  }

  #close(session: HostSession): void {
    if (session.closed) return;
    session.closed = true;
    session.channel.close();
    const lan = session.lan;
    session.lan = null;
    lan?.close();
    this.#sessions.delete(`${session.from}\0${session.sid}`);
    for (const entry of session.sockets.values()) {
      try {
        entry.socket.close();
      } catch {
        // 已经关了。
      }
    }
    session.sockets.clear();
    for (const terminal of session.terminals.values()) {
      terminal.closed = true;
      if (terminal.flushTimer !== null) {
        clearTimeout(terminal.flushTimer);
        terminal.flushTimer = null;
      }
      terminal.outQueue.length = 0;
      terminal.pendingOut.length = 0;
      try {
        terminal.connection?.close();
      } catch {
        // 已经关了。
      }
    }
    session.terminals.clear();
    for (const net of session.nets.values()) {
      net.closed = true;
      net.socket.destroy();
    }
    session.nets.clear();
    session.requests.clear();
    if (this.#sessions.size === 0 && this.#sweeper) {
      clearInterval(this.#sweeper);
      this.#sweeper = null;
    }
  }

  #startSweeper(): void {
    if (this.#sweeper) return;
    this.#sweeper = setInterval(() => {
      const now = Date.now();
      for (const session of [...this.#sessions.values()]) {
        // 有心跳时死链会被及时发现，开着的 WebSocket / 终端即使长时间没有输出也不回收。
        const busy = session.channel.heartbeat && (session.sockets.size > 0 || session.terminals.size > 0 || session.nets.size > 0);
        if (!busy && now - session.channel.lastUsed > IDLE_MS) this.#close(session);
      }
    }, 60_000);
    (this.#sweeper as { unref?: () => void }).unref?.();
  }

  async #handle(session: HostSession, message: TunnelMessage): Promise<void> {
    switch (message.k) {
      case "req": {
        if (message.target === "device" && (message.path.startsWith(PHONE_MAIL_PATH) || message.path.startsWith(PHONE_MISSION_PATH))) {
          const handler = message.path.startsWith(PHONE_MAIL_PATH) ? this.#options.phoneMail : this.#options.phoneMission;
          if (!handler || (message.method !== "GET" && message.method !== "POST")) {
            await session.channel.post({ k: "err", id: message.id, message: "无效的设备总览请求" });
            return;
          }
          // 收请求体前先按会话放行的能力挡一道（和 T3 请求同一门槛），细的授权在 phoneMail 里每次重查。
          if (!session.permits.view) {
            await session.channel.post({ k: "err", id: message.id, message: "本机没有开放 T3 查看" }).catch(() => undefined);
            return;
          }
        } else if (message.target === "device") {
          const allowed = message.path.startsWith("/files/")
            ? this.#options.deviceFile !== undefined
            : message.path.startsWith("/mail/")
              ? this.#options.deviceMail !== undefined
              : this.#options.deviceInfo !== undefined && (message.path === "/services" || message.path === "/thumbnail");
          if (!allowed || message.method !== "GET" || !message.end || message.body) {
            await session.channel.post({ k: "err", id: message.id, message: "无效的设备总览请求" });
            return;
          }
        } else if (!session.permits.view) {
          await session.channel.post({ k: "err", id: message.id, message: "本机没有开放 T3 查看" }).catch(() => undefined);
          return;
        }
        const entry = {
          method: message.method,
          path: message.path,
          headers: message.headers,
          parts: [] as Buffer[],
          bytes: 0,
          target: (message.target === "tty7" || message.target === "alma" || message.target === "device" ? message.target : "t3") as TunnelTarget,
        };
        if (message.body) this.#append(session, message.id, entry, message.body);
        session.requests.set(message.id, entry);
        if (message.end) await this.#run(session, message.id);
        return;
      }
      case "body": {
        const entry = session.requests.get(message.id);
        if (!entry) return;
        this.#append(session, message.id, entry, message.body);
        if (message.end) await this.#run(session, message.id);
        return;
      }
      case "ws-open": {
        const target: TunnelTarget = message.target === "tty7" || message.target === "alma" || message.target === "net" ? message.target : "t3";
        if (!(target === "net" ? session.permits.browse : session.permits.view)) {
          const denied = target === "net" ? "本机没有开放设备浏览器" : "本机没有开放 T3 查看";
          await session.channel.post({ k: "err", id: message.id, message: denied }).catch(() => undefined);
          return;
        }
        if (target === "tty7") await this.#openTerminal(session, message);
        else if (target === "net") this.#openNet(session, message);
        else await this.#openSocket(session, message);
        return;
      }
      case "ws-msg": {
        const net = session.nets.get(message.id);
        if (net) {
          if (message.body !== undefined && !net.closed) net.socket.write(Buffer.from(message.body, "base64"));
          return;
        }
        const terminal = session.terminals.get(message.id);
        if (terminal) {
          this.#handleTerminalMessage(session, message.id, terminal, message);
          return;
        }
        const entry = session.sockets.get(message.id);
        if (!entry) return;
        if (entry.authorized && !entry.authorized()) { entry.socket.close(); return; }
        const decoded = entry.inbound.push(message);
        if (!decoded) return;
        if (decoded.kind === "text") entry.socket.send(decoded.text);
        else entry.socket.send(decoded.bytes);
        return;
      }
      case "ws-close": {
        const net = session.nets.get(message.id);
        if (net) {
          net.closed = true;
          session.nets.delete(message.id);
          net.socket.end();
          return;
        }
        const terminal = session.terminals.get(message.id);
        if (terminal) {
          terminal.closed = true;
          if (terminal.flushTimer !== null) {
            clearTimeout(terminal.flushTimer);
            terminal.flushTimer = null;
          }
          terminal.outQueue.length = 0;
          terminal.pendingOut.length = 0;
          session.terminals.delete(message.id);
          try {
            terminal.connection?.close();
          } catch {
            // 已经关了。
          }
          return;
        }
        session.sockets.get(message.id)?.socket.close();
        session.sockets.delete(message.id);
        return;
      }
      case "pair": {
        let credential: string | null = null;
        try {
          if (session.permits.view) credential = await this.#options.pairCredential();
        } catch {
          credential = null;
        }
        await session.channel.post({ k: "pair-res", id: message.id, credential });
        return;
      }
      case "bye":
        this.#close(session);
        return;
      default:
        return;
    }
  }

  /**
   * 设备浏览器的一条 TCP 连接：用本机网络连 host:port（localhost 就是本机），之后双向原样搬字节。
   * 连接成功回 ws-ok，失败回 err；任何一端关闭都回 ws-close 收口。
   */
  #openNet(session: HostSession, message: Extract<TunnelMessage, { k: "ws-open" }>): void {
    const target = parseNetTarget(message.path);
    if (!target) {
      void session.channel.post({ k: "err", id: message.id, message: "目标地址不合法" }).catch(() => undefined);
      return;
    }
    if (session.nets.has(message.id)) return;
    const socket = (this.#options.connectNet ?? ((host, port) => connectTcp({ host, port })))(target.host, target.port);
    const net: HostNet = { socket, inFlight: 0, closed: false };
    session.nets.set(message.id, net);
    socket.setNoDelay(true);
    let opened = false;
    const timer = setTimeout(() => socket.destroy(new Error("连接超时")), NET_CONNECT_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      opened = true;
      if (net.closed || session.closed) return;
      void session.channel.post({ k: "ws-ok", id: message.id }).catch(() => undefined);
    });
    socket.on("data", (data: Buffer) => {
      if (net.closed || session.closed) return;
      for (let offset = 0; offset < data.length; offset += TUNNEL_TTY7_CHUNK_BYTES) {
        const part = data.subarray(offset, Math.min(data.length, offset + TUNNEL_TTY7_CHUNK_BYTES));
        net.inFlight += part.length;
        void session.channel
          .post({ k: "ws-msg", id: message.id, body: b64(part) })
          .catch(() => undefined)
          .finally(() => {
            net.inFlight = Math.max(0, net.inFlight - part.length);
            if (!net.closed && socket.isPaused() && net.inFlight <= NET_LOW_WATER) socket.resume();
          });
      }
      if (net.inFlight >= NET_HIGH_WATER) socket.pause();
    });
    socket.on("error", () => undefined);
    socket.once("close", () => {
      clearTimeout(timer);
      const wasOpen = !net.closed;
      net.closed = true;
      if (session.nets.get(message.id) === net) session.nets.delete(message.id);
      if (!wasOpen || session.closed) return;
      const done: TunnelMessage = opened
        ? { k: "ws-close", id: message.id, code: 1000, reason: "" }
        : { k: "err", id: message.id, message: `连不上 ${message.path}` };
      void session.channel.post(done).catch(() => undefined);
    });
  }

  #append(session: HostSession, id: string, entry: { parts: Buffer[]; bytes: number }, body: string): void {
    const bytes = Buffer.from(body, "base64");
    entry.bytes += bytes.length;
    if (entry.bytes > MAX_REQUEST_BYTES) {
      session.requests.delete(id);
      void session.channel.post({ k: "err", id, message: "请求体过大" }).catch(() => undefined);
      return;
    }
    entry.parts.push(bytes);
  }

  async #local(): Promise<{ http: string; ws: string }> {
    const origin = new URL(await this.#options.localUrl()).origin;
    return { http: origin, ws: origin.replace(/^http/u, "ws") };
  }

  #requestHeaders(headers: Headers2, localOrigin: string | null): Headers {
    const out = new Headers();
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (SKIP_REQUEST_HEADERS.has(lower) || lower.startsWith("sec-websocket-")) continue;
      out.append(
        name,
        localOrigin !== null && (lower === "origin" || lower === "referer") ? swapOrigin(value, TUNNEL_VIRTUAL_ORIGIN, localOrigin) : value,
      );
    }
    return out;
  }

  async #alma(session: HostSession, path: string) {
    if (!this.#options.phoneAlma || !session.permits.view || !/^\/(?:api|ws)(?:\/|\?|$)/u.test(path) ||
      path.includes("\\") || /[\r\n#]/u.test(path) ||
      !/^\/(?:api|ws)(?:\/|$)/u.test(new URL(path, "http://127.0.0.1").pathname)) throw new Error("不支持此 Alma 请求");
    const access = await this.#options.phoneAlma(session.sender);
    if (!access.authorized() || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(access.origin)) throw new Error("Alma 访问已关闭");
    return {http:access.origin, ws:access.origin.replace(/^http/u,"ws"), authorized:access.authorized, trusted:access.trusted};
  }

  async #run(session: HostSession, id: string): Promise<void> {
    const entry = session.requests.get(id);
    if (!entry) return;
    session.requests.delete(id);
    try {
      if (!/^\/(?!\/)/u.test(entry.path)) throw new Error("路径不合法");
      const body = Buffer.concat(entry.parts);
      let response: Response;
      let localOrigin: string | null = null;
      let check: (() => boolean) | undefined;
      if (entry.target === "alma") {
        const local = await this.#alma(session, entry.path);
        check = local.authorized;
        const headers = this.#requestHeaders(entry.headers, null);
        for (const name of [...headers.keys()]) if (!/^(accept|content-type|range|if-none-match|idempotency-key|x-alma-idempotency-key|x-alma-filename|x-alma-device|x-alma-mobile[a-z-]*)$/iu.test(name)) headers.delete(name);
        response = await this.#fetch(local.http + entry.path, {
          method:entry.method, headers, redirect:"manual", ...(body.length && !["GET","HEAD"].includes(entry.method) ? {body} : {}),
        });
        if (!check()) { await response.body?.cancel(); throw new Error("Alma 访问已关闭"); }
      } else if (entry.target === "device" && entry.path.startsWith(PHONE_MISSION_PATH)) {
        if (!this.#options.phoneMission) throw new Error("对端未开启手机自主任务");
        response = await this.#options.phoneMission(session.sender, entry.method, entry.path, body);
      } else if (entry.target === "device" && entry.path.startsWith(PHONE_MAIL_PATH)) {
        if (!this.#options.phoneMail) throw new Error("对端不支持查看邮箱");
        response = await this.#options.phoneMail(session.sender, entry.method, entry.path, body);
      } else if (entry.target === "device" && entry.path.startsWith("/files/")) {
        if (!this.#options.deviceFile) throw new Error("对端不支持发送文件");
        response = await this.#options.deviceFile(session.sender, entry.path);
      } else if (entry.target === "device" && entry.path.startsWith("/mail/")) {
        if (!this.#options.deviceMail) throw new Error("对端不支持共享邮箱");
        response = await this.#options.deviceMail(session.sender, entry.path);
      } else if (entry.target === "device") {
        if (!this.#options.deviceInfo) throw new Error("对端不支持设备总览");
        response = await this.#options.deviceInfo(session.sender, entry.path === "/thumbnail" ? "thumbnail" : "services");
      } else if (entry.target === "tty7") {
        if (!this.#options.tty7) throw new Error("对端没有提供终端会话服务");
        response = await this.#options.tty7.fetch(entry.method, entry.path, this.#requestHeaders(entry.headers, null), body);
      } else {
        const local = await this.#local();
        localOrigin = local.http;
        response = await this.#fetch(`${local.http}${entry.path}`, {
          method: entry.method,
          headers: this.#requestHeaders(entry.headers, local.http),
          ...(entry.method === "GET" || entry.method === "HEAD" || body.length === 0 ? {} : { body }),
          redirect: "manual",
        });
      }
      const headers: Headers2 = [];
      response.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (SKIP_RESPONSE_HEADERS.has(lower) || lower === "set-cookie") return;
        headers.push([name, localOrigin !== null && lower === "location" ? swapOrigin(value, localOrigin, TUNNEL_VIRTUAL_ORIGIN) : value]);
      });
      if (entry.target === "tty7") headers.push([TUNNEL_TTY7_HEADER, "1"]);
      for (const cookie of response.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
      const gzip = entry.target !== "alma" && response.body !== null && isCompressible(response.headers.get("content-type"));
      await session.channel.post({ k: "head", id, status: response.status, statusText: response.statusText, headers, ...(gzip ? { enc: "gzip" as const } : {}) });
      if (response.body === null) {
        await session.channel.post({ k: "chunk", id, body: "", end: true });
        return;
      }
      // 前端资源是大块文本，隧道吞吐受中转往返限制，压缩后传输量约为原来的四分之一。
      const reader = (gzip ? response.body.pipeThrough(new CompressionStream("gzip")) : response.body).getReader();
      const pipeline = new Pipeline();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (check && !check()) { await reader.cancel(); throw new Error("Alma 访问已关闭"); }
        for (const part of chunks(value)) await pipeline.post(() => session.channel.post({ k: "chunk", id, body: b64(part), end: false }));
      }
      await pipeline.post(() => session.channel.post({ k: "chunk", id, body: "", end: true }));
      await pipeline.flush();
    } catch (error) {
      const fallback = entry.target === "tty7" ? "对端终端服务没有响应" : "本机 T3 没有响应";
      await session.channel.post({ k: "err", id, message: error instanceof Error ? error.message : fallback }).catch(() => undefined);
    }
  }

  async #openTerminal(session: HostSession, message: Extract<TunnelMessage, { k: "ws-open" }>): Promise<void> {
    try {
      if (message.path !== TTY7_TERMINAL_PATH) throw new Error("路径不合法");
      if (!this.#options.tty7) throw new Error("对端没有提供实时终端服务");
      const terminal: HostTerminal = {
        inFlight: 0,
        peerPaused: false,
        activeSends: 0,
        outQueue: [],
        pendingOut: [],
        pendingOutBytes: 0,
        flushTimer: null,
        lastFlushAt: 0,
        inbound: new WsReassembler(),
        closed: false,
      };
      session.terminals.set(message.id, terminal);
      await session.channel.post({ k: "ws-ok", id: message.id });
    } catch (error) {
      session.terminals.delete(message.id);
      await session.channel
        .post({ k: "err", id: message.id, message: error instanceof Error ? error.message : "对端终端连接失败" })
        .catch(() => undefined);
    }
  }

  #handleTerminalMessage(
    session: HostSession,
    id: string,
    terminal: HostTerminal,
    message: Extract<TunnelMessage, { k: "ws-msg" }>,
  ): void {
    if (terminal.closed || session.closed) return;

    // 滑动窗口保序发送：同步调用 channel.post 锁定严格递增的帧计数器，允许最多 SEND_WINDOW 帧并发在途。
    const pump = (): void => {
      while (!session.closed && terminal.activeSends < SEND_WINDOW && terminal.outQueue.length > 0) {
        const item = terminal.outQueue.shift()!;
        terminal.activeSends += 1;
        void session.channel
          .post(item.message)
          .catch(() => undefined)
          .finally(() => {
            terminal.activeSends = Math.max(0, terminal.activeSends - 1);
            if (item.rawBytes > 0) {
              terminal.inFlight = Math.max(0, terminal.inFlight - item.rawBytes);
              if (!terminal.closed && !terminal.peerPaused && terminal.inFlight < 128 * 1024) {
                terminal.connection?.resume();
              }
            }
            pump();
          });
      }
    };

    const flushPendingOut = (): void => {
      if (terminal.flushTimer !== null) {
        clearTimeout(terminal.flushTimer);
        terminal.flushTimer = null;
      }
      if (terminal.pendingOut.length === 0) return;
      terminal.lastFlushAt = Date.now();
      const combined = terminal.pendingOut.length === 1 ? terminal.pendingOut[0]! : Buffer.concat(terminal.pendingOut);
      terminal.pendingOut = [];
      terminal.pendingOutBytes = 0;
      if (terminal.closed || session.closed) return;

      if (session.wsGzip) {
        for (let offset = 0; offset < combined.length; offset += TTY7_GZIP_RAW_BLOCK_BYTES) {
          const block = combined.subarray(offset, Math.min(combined.length, offset + TTY7_GZIP_RAW_BLOCK_BYTES));
          if (block.length >= WS_GZIP_MIN_BYTES) {
            const gz = gzipSync(block, { level: 1 });
            if (gz.length + 16 < block.length && gz.length <= TUNNEL_TTY7_CHUNK_BYTES) {
              terminal.outQueue.push({ message: { k: "ws-msg", id, body: b64(gz), enc: "gzip" }, rawBytes: block.length });
              continue;
            }
          }
          for (let sub = 0; sub < block.length; sub += TUNNEL_TTY7_CHUNK_BYTES) {
            const part = block.subarray(sub, Math.min(block.length, sub + TUNNEL_TTY7_CHUNK_BYTES));
            terminal.outQueue.push({ message: { k: "ws-msg", id, body: b64(part) }, rawBytes: part.length });
          }
        }
      } else {
        for (let offset = 0; offset < combined.length; offset += TUNNEL_TTY7_CHUNK_BYTES) {
          const part = combined.subarray(offset, Math.min(combined.length, offset + TUNNEL_TTY7_CHUNK_BYTES));
          terminal.outQueue.push({ message: { k: "ws-msg", id, body: b64(part) }, rawBytes: part.length });
        }
      }
      pump();
    };

    const sendFrame = (frame: TunnelMessage): void => {
      if (session.closed) return;
      flushPendingOut();
      terminal.outQueue.push({ message: frame, rawBytes: 0 });
      pump();
    };

    const sendControl = (payload: unknown): void => {
      if (terminal.closed || session.closed) return;
      sendFrame({ k: "ws-msg", id, text: JSON.stringify(payload) });
    };

    const reject = (reason: string): void => {
      if (terminal.closed) return;
      sendControl({ type: "error", message: reason });
      terminal.closed = true;
      session.terminals.delete(id);
      try {
        terminal.connection?.close();
      } catch {
        // 已经关了。
      }
      sendFrame({ k: "ws-close", id, code: 1008, reason: "Terminal request rejected" });
    };

    try {
      const decoded = terminal.inbound.push(message);
      if (!decoded) return;

      if (!terminal.connection) {
        if (decoded.kind !== "text") {
          reject("请先发送终端连接参数");
          return;
        }
        const request = JSON.parse(decoded.text) as { type?: unknown; pane?: unknown; size?: unknown; maxReplayBytes?: unknown; reflow?: unknown };
        if (request.type !== "connect" || !Number.isSafeInteger(request.pane) || (request.pane as number) < 0 || !validTerminalSize(request.size)) {
          reject("终端会话或尺寸不正确");
          return;
        }
        const maxReplayBytes =
          typeof request.maxReplayBytes === "number" && Number.isFinite(request.maxReplayBytes) && request.maxReplayBytes > 0
            ? Math.floor(request.maxReplayBytes)
            : undefined;
        const handler = this.#options.tty7;
        if (!handler) {
          reject("对端没有提供实时终端服务");
          return;
        }
        terminal.connection = handler.openTerminal(
          request.pane as number,
          request.size,
          {
            ready: () => sendControl({ type: "ready" }),
            replaySize: (size) => sendControl({ type: "replaySize", size }),
            replayEnd: () => sendControl({ type: "replayEnd" }),
            focusable: () => sendControl({ type: "focusable" }),
            live: () => sendControl({ type: "live" }),
            output(bytes) {
              if (terminal.closed || session.closed || bytes.length === 0) return;
              const copy = Buffer.from(bytes);
              terminal.inFlight += copy.length;
              if (terminal.inFlight >= 512 * 1024) terminal.connection?.pause();
              terminal.pendingOut.push(copy);
              terminal.pendingOutBytes += copy.length;
              if (terminal.pendingOutBytes >= TTY7_GZIP_RAW_BLOCK_BYTES) {
                flushPendingOut();
              } else if (terminal.flushTimer === null) {
                const wait = TERMINAL_COALESCE_MS - (Date.now() - terminal.lastFlushAt);
                if (wait <= 0) flushPendingOut();
                else terminal.flushTimer = setTimeout(flushPendingOut, wait);
              }
            },
            size: (size) => sendControl({ type: "size", size }),
            lease: (by) => sendControl({ type: "lease", by }),
            warning: (text) => sendControl({ type: "warning", message: text }),
            exit: (code) => sendControl({ type: "exit", code }),
            error: (text) => sendControl({ type: "error", message: text }),
            close: () => {
              if (terminal.closed) return;
              flushPendingOut();
              terminal.closed = true;
              session.terminals.delete(id);
              sendFrame({ k: "ws-close", id, code: 1000, reason: "Terminal stream closed" });
            },
          },
          { maxReplayBytes, reflow: request.reflow === true },
        );
        return;
      }

      if (decoded.kind === "binary") {
        terminal.connection.input(decoded.bytes);
        return;
      }
      const request = JSON.parse(decoded.text) as { type?: unknown; size?: unknown; active?: unknown };
      if (request.type === "resize" && validTerminalSize(request.size)) {
        terminal.connection.resize(request.size);
      } else if (request.type === "focus" && typeof request.active === "boolean") {
        terminal.connection.focus?.(request.active);
      } else if (request.type === "pause") {
        terminal.peerPaused = true;
        terminal.connection.pause();
      } else if (request.type === "resume") {
        terminal.peerPaused = false;
        if (terminal.inFlight < 128 * 1024) terminal.connection.resume();
      } else if (request.type === "ack") {
        // 兼容旧客户端发送的 ack 帧：隧道层已按 inFlight 自动背压，静默忽略不报错。
      } else {
        reject("终端控制消息不正确");
      }
    } catch (error) {
      reject(error instanceof Error ? error.message : "终端请求无效");
    }
  }

  async #openSocket(session: HostSession, message: Extract<TunnelMessage, { k: "ws-open" }>): Promise<void> {
    try {
      if (!/^\/(?!\/)/u.test(message.path)) throw new Error("路径不合法");
      const alma = message.target === "alma" ? await this.#alma(session, message.path) : undefined;
      const local = alma ?? await this.#local();
      const headers: Record<string, string> = {};
      this.#requestHeaders(message.headers, local.http).forEach((value, name) => {
        if (!alma) headers[name] = value;
      });
      const socket = new WebSocket(`${local.ws}${message.path}`, { headers } as unknown as string[]);
      socket.binaryType = "arraybuffer";
      session.sockets.set(message.id, { socket, inbound: new WsReassembler(), ...(alma && { authorized:alma.authorized }) });
      if (alma) {
        const timer = setInterval(() => {
          if (!alma.authorized()) socket.close();
          else if (alma.trusted) void alma.trusted().then(ok => { if (!ok) socket.close(); }, () => socket.close());
        }, 2000);
        timer.unref();
        socket.addEventListener("close", () => clearInterval(timer));
      }
      socket.addEventListener("open", () => void session.channel.post({ k: "ws-ok", id: message.id }).catch(() => undefined));
      socket.addEventListener("message", (event) => {
        if (alma && !alma.authorized()) { socket.close(); return; }
        const data = event.data as string | ArrayBuffer;
        const frames = encodeWsFrames(message.id, typeof data === "string" ? data : new Uint8Array(data), session.wsGzip);
        for (const frame of frames) void session.channel.post(frame).catch(() => undefined);
      });
      socket.addEventListener("close", (event) => {
        session.sockets.delete(message.id);
        void session.channel.post({ k: "ws-close", id: message.id, code: event.code, reason: event.reason }).catch(() => undefined);
      });
      socket.addEventListener("error", () => {
        void session.channel.post({ k: "err", id: message.id, message: "本机 T3 连接中断" }).catch(() => undefined);
      });
    } catch (error) {
      await session.channel.post({ k: "err", id: message.id, message: error instanceof Error ? error.message : "本机 T3 连接失败" }).catch(() => undefined);
    }
  }
}

// ───────────────────────────── 发起端 ─────────────────────────────

/** 对端设备公钥的首次信任固定：第一次见到记下来，之后中转给的公钥变了就拒绝。 */
export class PeerPins {
  readonly #file: string;

  constructor(dataDir: string) {
    this.#file = join(dataDir, "dispatch", "peers.json");
  }

  async resolve(deviceId: string, offered: string | undefined): Promise<string> {
    const pins = await this.#read();
    const pinned = pins[deviceId];
    if (pinned !== undefined) {
      if (offered !== undefined && offered !== pinned) {
        throw new Error("对端设备的身份密钥变了，已拒绝连接（如果它确实重装过，删掉本机 dispatch/peers.json 里这台设备的记录再试）");
      }
      return pinned;
    }
    if (offered === undefined) throw new Error("中转没有给出这台设备的身份密钥");
    pins[deviceId] = offered;
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFileAtomic(this.#file, `${JSON.stringify(pins, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#file, 0o600);
    return offered;
  }

  async #read(): Promise<Record<string, string>> {
    try {
      const value: unknown = JSON.parse(await readFile(this.#file, "utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch {
      return {};
    }
  }
}

type SocketEvent = "open" | "message" | "close" | "error";

/** 给本地转发用的最小 WebSocket：只实现转发实际用到的部分。 */
export class TunnelSocket {
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  readyState = 0;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly #listeners = new Map<SocketEvent, Array<(event: never) => void>>();
  readonly #outbound: (message: TunnelMessage) => Promise<void>;
  readonly #id: string;
  readonly #wsGzip: boolean;
  readonly #inbound = new WsReassembler();
  readonly #bufferedMessages: Array<{ data: string | ArrayBufferLike }> = [];
  #messageListenerAttached = false;

  constructor(id: string, outbound: (message: TunnelMessage) => Promise<void>, wsGzip = false) {
    this.#id = id;
    this.#outbound = outbound;
    this.#wsGzip = wsGzip;
  }

  addEventListener(type: SocketEvent, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
    if (type === "message" && !this.#messageListenerAttached) {
      this.#messageListenerAttached = true;
      const queued = this.#bufferedMessages.splice(0);
      for (const event of queued) this.#emit("message", event);
    }
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    const payload = typeof data === "string" ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    const frames = encodeWsFrames(this.#id, payload, this.#wsGzip);
    for (const frame of frames) {
      void this.#outbound(frame).catch(() => this.#finish(1011, "隧道中断"));
    }
  }

  /**
   * 设备浏览器的原始字节：不压缩、不分消息，按块原样发出；返回的 Promise 在所有块被中转确认后完成，供调用方做背压。
   */
  sendRaw(data: Uint8Array): Promise<void> {
    if (this.readyState !== TunnelSocket.OPEN) return Promise.reject(new Error("连接未就绪"));
    const sends: Array<Promise<void>> = [];
    for (let offset = 0; offset < data.length; offset += TUNNEL_TTY7_CHUNK_BYTES) {
      const part = data.subarray(offset, Math.min(data.length, offset + TUNNEL_TTY7_CHUNK_BYTES));
      sends.push(this.#outbound({ k: "ws-msg", id: this.#id, body: b64(part) }));
    }
    return Promise.all(sends).then(
      () => undefined,
      (error: unknown) => {
        this.#finish(1011, "隧道中断");
        throw error;
      },
    );
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= TunnelSocket.CLOSING) return;
    this.readyState = TunnelSocket.CLOSING;
    void this.#outbound({ k: "ws-close", id: this.#id, code, reason }).catch(() => undefined);
    this.#finish(code, reason);
  }

  /** 以下由会话调用。 */
  _opened(): void {
    this.readyState = TunnelSocket.OPEN;
    this.#emit("open", {});
  }

  _message(message: Extract<TunnelMessage, { k: "ws-msg" }>): void {
    try {
      const decoded = this.#inbound.push(message);
      if (!decoded) return;
      const data =
        decoded.kind === "text"
          ? decoded.text
          : decoded.bytes.buffer.slice(decoded.bytes.byteOffset, decoded.bytes.byteOffset + decoded.bytes.byteLength);
      if (!this.#messageListenerAttached) this.#bufferedMessages.push({ data });
      else this.#emit("message", { data });
    } catch (error) {
      this._failed(error instanceof Error ? error.message : "WebSocket 消息解压失败");
    }
  }

  _failed(message?: string): void {
    this.#emit("error", message !== undefined ? { message } : {});
    this.#finish(1011, message ?? "T3 连接中断");
  }

  _closed(code: number, reason: string): void {
    this.#finish(code, reason);
  }

  #finish(code: number, reason: string): void {
    if (this.readyState === TunnelSocket.CLOSED) return;
    this.readyState = TunnelSocket.CLOSED;
    this.#emit("close", { code, reason });
  }

  #emit(type: SocketEvent, event: object): void {
    for (const listener of this.#listeners.get(type) ?? []) (listener as (event: object) => void)(event);
  }
}

interface PendingStream {
  onHead?: (head: Extract<TunnelMessage, { k: "head" }>) => void;
  onChunk?: (chunk: Extract<TunnelMessage, { k: "chunk" }>) => void;
  onError: (message: string) => void;
  onPair?: (credential: string | null) => void;
  socket?: TunnelSocket;
}

export class TunnelSession {
  readonly deviceId: string;
  readonly wsGzip: boolean;
  closed = false;
  /** 本条会话是因为收到对端 reset（对端不认这条会话，请求未被对端处理）而关闭的。 */
  resetByPeer = false;
  /** 正在走的局域网直连对端地址；走中转时为 null。 */
  direct: string | null = null;
  readonly #channel: TunnelChannel;
  readonly #streams = new Map<string, PendingStream>();
  readonly #onClosed: () => void;
  readonly #headTimeoutMs: number;
  #nextId = 1;

  constructor(
    deviceId: string,
    makeChannel: (session: TunnelSession) => TunnelChannel,
    onClosed: () => void,
    wsGzip = false,
    headTimeoutMs = HEAD_TIMEOUT_MS,
    readonly supportsDeviceInfo = false,
  ) {
    this.deviceId = deviceId;
    this.wsGzip = wsGzip;
    this.#channel = makeChannel(this);
    this.#onClosed = onClosed;
    this.#headTimeoutMs = headTimeoutMs;
  }

  /**
   * 请求或建连超时后调用：发出以来对端一帧都没回，说明对端多半已经不认这条会话（重启过、会话被回收，旧版本不会回 reset），
   * 关掉它让下次请求重新握手；否则对端只是慢，保留会话。返回是否关闭了会话。
   */
  closeIfSilentSince(sentAt: number): boolean {
    if (this.closed || this.#channel.lastReceived >= sentAt) return false;
    this.close(false);
    return true;
  }

  get channel(): TunnelChannel {
    return this.#channel;
  }

  lastUsed(): number {
    return this.#channel.lastUsed;
  }

  /** 进行中的请求与开着的 WebSocket 数。 */
  openStreams(): number {
    return this.#streams.size;
  }

  /** 经隧道向对端的 T3 或 tty7 发一次 HTTP 请求。路径是以单 `/` 开头的绝对路径（带查询串）。 */
  async fetch(path: string, init: { method: string; headers: Headers2; body?: Uint8Array; target?: TunnelTarget }): Promise<Response> {
    if (this.closed) throw new Error("隧道已关闭");
    const id = String(this.#nextId++);
    return new Promise<Response>((resolve, reject) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let started = false;
      const timeoutMsg = init.target === "tty7" ? "对端终端服务响应超时" : "对端 T3 响应超时";
      const sentAt = Date.now();
      const timer = setTimeout(() => {
        fail(timeoutMsg);
        this.closeIfSilentSince(sentAt);
      }, this.#headTimeoutMs);
      const fail = (message: string): void => {
        clearTimeout(timer);
        this.#streams.delete(id);
        if (started) {
          try {
            controller.error(new Error(message));
          } catch {
            // 流已经结束。
          }
        } else {
          reject(new Error(message));
        }
      };
      this.#streams.set(id, {
        onError: fail,
        onHead: (head) => {
          clearTimeout(timer);
          started = true;
          const headers = new Headers();
          for (const [name, value] of head.headers) headers.append(name, value);
          const noBody = head.status === 204 || head.status === 205 || head.status === 304 || (head.status >= 100 && head.status < 200);
          const body = noBody
            ? null
            : new ReadableStream<Uint8Array>({
                start: (c) => {
                  controller = c;
                },
                cancel: () => {
                  this.#streams.delete(id);
                },
              });
          resolve(new Response(body !== null && head.enc === "gzip" ? body.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) : body, { status: head.status, statusText: head.statusText, headers }));
        },
        onChunk: (chunk) => {
          if (chunk.body !== "") {
            try {
              controller?.enqueue(new Uint8Array(Buffer.from(chunk.body, "base64")));
            } catch {
              // 读取方已取消。
            }
          }
          if (chunk.end) {
            this.#streams.delete(id);
            try {
              controller?.close();
            } catch {
              // 已经关了。
            }
          }
        },
      });
      void this.#sendRequest(id, path, init).catch((error: unknown) => fail(error instanceof Error ? error.message : "隧道发送失败"));
    });
  }

  async #sendRequest(id: string, path: string, init: { method: string; headers: Headers2; body?: Uint8Array; target?: TunnelTarget }): Promise<void> {
    const parts = init.body && init.body.length > 0 ? [...chunks(init.body)] : [];
    const first = parts[0];
    await this.#channel.post({
      k: "req",
      id,
      method: init.method,
      path,
      headers: init.headers,
      ...(first ? { body: b64(first) } : {}),
      end: parts.length <= 1,
      ...(init.target !== undefined ? { target: init.target } : {}),
    });
    const pipeline = new Pipeline();
    for (let index = 1; index < parts.length; index += 1) {
      await pipeline.post(() => this.#channel.post({ k: "body", id, body: b64(parts[index] as Uint8Array), end: index === parts.length - 1 }));
    }
    await pipeline.flush();
  }

  /** 经隧道打开对端 T3 或 tty7 的 WebSocket。 */
  socket(path: string, headers: Headers2, target?: TunnelTarget): TunnelSocket {
    const id = String(this.#nextId++);
    const socket = new TunnelSocket(
      id,
      (message) => (this.closed ? Promise.reject(new Error("隧道已关闭")) : this.#channel.post(message)),
      this.wsGzip,
    );
    this.#streams.set(id, { socket, onError: (message) => socket._failed(message) });
    // 本端主动关闭时对端不一定回 ws-close（终端就不回），在这里收掉，免得会话一直算作有流。
    socket.addEventListener("close", () => {
      if (this.#streams.get(id)?.socket === socket) this.#streams.delete(id);
    });
    void this.#channel
      .post({ k: "ws-open", id, path, headers, ...(target !== undefined ? { target } : {}) })
      .catch((error: unknown) => socket._failed(error instanceof Error ? error.message : undefined));
    return socket;
  }

  /** 设备浏览器：让对端用它自己的网络连 host:port，返回的连接 open 后用 sendRaw 发、message 收原始字节。 */
  net(host: string, port: number): TunnelSocket {
    return this.socket(formatNetTarget(host, port), [], "net");
  }

  /** 向对端要一次性的浏览器配对凭据（由对端本机签发）。 */
  async pair(): Promise<string | null> {
    if (this.closed) return null;
    const id = String(this.#nextId++);
    return new Promise<string | null>((resolve) => {
      const sentAt = Date.now();
      const timer = setTimeout(() => {
        this.#streams.delete(id);
        resolve(null);
        this.closeIfSilentSince(sentAt);
      }, 15_000);
      this.#streams.set(id, {
        onError: () => {
          clearTimeout(timer);
          resolve(null);
        },
        onPair: (credential) => {
          clearTimeout(timer);
          this.#streams.delete(id);
          resolve(credential);
        },
      });
      void this.#channel.post({ k: "pair", id }).catch(() => {
        clearTimeout(timer);
        this.#streams.delete(id);
        resolve(null);
      });
    });
  }

  handle(message: TunnelMessage): void {
    if (message.k === "bye") {
      this.close(false);
      return;
    }
    if (message.k === "ping") return;
    const stream = this.#streams.get(message.id);
    if (!stream) return;
    switch (message.k) {
      case "head":
        stream.onHead?.(message);
        return;
      case "chunk":
        stream.onChunk?.(message);
        return;
      case "err":
        this.#streams.delete(message.id);
        stream.onError(message.message);
        return;
      case "ws-ok":
        stream.socket?._opened();
        return;
      case "ws-msg":
        stream.socket?._message(message);
        return;
      case "ws-close":
        this.#streams.delete(message.id);
        stream.socket?._closed(message.code, message.reason);
        return;
      case "pair-res":
        stream.onPair?.(message.credential);
        return;
      default:
        return;
    }
  }

  close(notify = true): void {
    if (this.closed) return;
    this.closed = true;
    if (notify) void this.#channel.post({ k: "bye" }).catch(() => undefined);
    this.#channel.close();
    for (const stream of this.#streams.values()) stream.onError("隧道已关闭");
    this.#streams.clear();
    this.#onClosed();
  }
}

export interface TunnelClientOptions {
  /** 向对端发签名指令（hub.dispatch）。 */
  dispatch(to: string, kind: string, args: unknown, options?: { timeoutMs?: number }): Promise<CommandOutcome>;
  send: Send;
  /** 中转状态里这台设备的身份公钥。 */
  peerKey(deviceId: string): string | undefined;
  pins: PeerPins;
  deviceId: string;
  /** 请求等响应头的超时，默认 60 秒；测试用。 */
  headTimeoutMs?: number;
  /** 通道计时参数（测试用）。 */
  timing?: TunnelTiming;
  /** 对端给了局域网地址时尝试直连；缺省开启，false 关闭。 */
  lan?: boolean | { timing?: LanTiming; loopback?: boolean };
}

export class TunnelClient {
  readonly #options: TunnelClientOptions;
  readonly #sessions = new Map<string, TunnelSession>();
  readonly #opening = new Map<string, Promise<TunnelSession>>();
  readonly #bySid = new Map<string, TunnelSession>();
  readonly #lanRetryAfter = new Map<string, number>();
  #sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(options: TunnelClientOptions) {
    this.#options = options;
  }

  /** 返回当前仍然可用的复用会话（没有或已关闭返回 null）。 */
  active(deviceId: string): TunnelSession | null {
    const existing = this.#sessions.get(deviceId);
    return existing && !existing.closed ? existing : null;
  }

  /** 到某台设备的隧道；已有可用的就复用，没有就握手新建。 */
  session(deviceId: string): Promise<TunnelSession> {
    const existing = this.active(deviceId);
    if (existing) return Promise.resolve(existing);
    const pending = this.#opening.get(deviceId);
    if (pending) return pending;
    const opening = this.#open(deviceId).finally(() => this.#opening.delete(deviceId));
    this.#opening.set(deviceId, opening);
    return opening;
  }

  /** 中转转来的加密帧；返回本机是否有这条会话。对端回 reset（它已不认这条会话）就关闭，下次请求重新握手。 */
  onFrame(from: string, sid: string, data: string): boolean {
    const session = this.#bySid.get(`${from}\0${sid}`);
    if (!session) return false;
    if (data === TUNNEL_RESET_FRAME) {
      if (session.direct !== null) this.#deferLan(from);
      session.resetByPeer = true;
      session.close(false);
    }
    else session.channel.receive(data);
    return true;
  }

  closeAll(notify = false): void {
    for (const session of [...this.#sessions.values()]) session.close(notify);
  }

  #deferLan(deviceId: string): void {
    this.#lanRetryAfter.set(deviceId, Date.now() + LAN_RETRY_MS);
  }

  async #open(deviceId: string): Promise<TunnelSession> {
    const sid = randomBytes(12).toString("base64url");
    const ephemeral = newTunnelEphemeral();
    const retryAfter = this.#lanRetryAfter.get(deviceId);
    const coolingDown = retryAfter !== undefined && retryAfter > Date.now();
    if (!coolingDown) this.#lanRetryAfter.delete(deviceId);
    const lanEnabled = this.#options.lan !== false && !coolingDown;
    const outcome = await this.#options.dispatch(
      deviceId,
      TUNNEL_OPEN_KIND,
      { sid, epk: ephemeral.publicKey, caps: [TUNNEL_WS_GZIP_CAP, TUNNEL_HEARTBEAT_CAP, DEVICE_INFO_CAP, ...(lanEnabled ? [TUNNEL_LAN_CAP] : [])] },
      { timeoutMs: OPEN_TIMEOUT_MS },
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const result = outcome.result as { epk?: unknown; sig?: unknown; caps?: unknown; lan?: unknown } | null;
    if (typeof result?.epk !== "string" || typeof result.sig !== "string") throw new Error("对端的握手应答不合法");
    const peerCaps = Array.isArray(result.caps) ? result.caps.filter((cap): cap is string => typeof cap === "string") : [];
    const wsGzip = peerCaps.includes(TUNNEL_WS_GZIP_CAP);
    const heartbeat = peerCaps.includes(TUNNEL_HEARTBEAT_CAP);
    const publicKey = await this.#options.pins.resolve(deviceId, this.#options.peerKey(deviceId));
    const transcript = tunnelTranscript({
      sid,
      initiator: this.#options.deviceId,
      responder: deviceId,
      initiatorKey: ephemeral.publicKey,
      responderKey: result.epk,
    });
    if (!verifyTunnelTranscript(publicKey, transcript, result.sig)) throw new Error("对端的握手签名不对，已拒绝连接");
    const cipher = deriveTunnelCipher({ privateKey: ephemeral.privateKey, peerPublicKey: result.epk, sid, role: "initiator" });
    const key = `${deviceId}\0${sid}`;
    // 局域网直连连上后，这条会话的帧改走它；断了就把会话判坏，下次请求经中转重新握手。
    const route: { lan: LanLink | null } = { lan: null };
    const session = new TunnelSession(
      deviceId,
      (self) =>
        new TunnelChannel(
          cipher,
          (data) => (route.lan ? route.lan.send(data) : this.#options.send(deviceId, sid, data)),
          (message) => self.handle(message),
          () => {
            if (route.lan !== null) this.#deferLan(deviceId);
            self.close(false);
          },
          { heartbeat, ...(this.#options.timing ? { timing: this.#options.timing } : {}) },
        ),
      () => {
        if (this.#sessions.get(deviceId) === session) this.#sessions.delete(deviceId);
        this.#bySid.delete(key);
        const lan = route.lan;
        route.lan = null;
        session.direct = null;
        lan?.close();
      },
      wsGzip,
      this.#options.headTimeoutMs,
      peerCaps.includes(DEVICE_INFO_CAP),
    );
    this.#sessions.set(deviceId, session);
    this.#bySid.set(key, session);
    this.#startSweeper();
    const offer = lanEnabled && peerCaps.includes(TUNNEL_LAN_CAP) ? parseLanOffer(result.lan, typeof this.#options.lan === "object" && this.#options.lan.loopback === true) : null;
    if (offer) void this.#upgradeLan(session, sid, offer, route);
    return session;
  }

  /** 后台试着直连对端；连不上（不在同一局域网）就一直走中转，什么都不变。 */
  async #upgradeLan(session: TunnelSession, sid: string, offer: LanOffer, route: { lan: LanLink | null }): Promise<void> {
    const lanOptions = typeof this.#options.lan === "object" ? this.#options.lan : undefined;
    const socket = await connectLan(offer, lanOptions?.timing, lanOptions?.loopback).catch(() => null);
    if (!socket) return;
    if (session.closed || session.channel.closed) {
      socket.destroy();
      return;
    }
    const link = new LanLink(socket, lanOptions?.timing);
    let hello: string;
    try {
      hello = lanHello(this.#options.deviceId, sid, session.channel.sealNow({ k: "ping" }));
    } catch {
      link.close();
      return;
    }
    // 计数器已经用掉：这一帧必须送到，写不出去就只能判坏。
    route.lan = link;
    session.direct = link.remoteAddress;
    link.onFrame = (text) => session.channel.receive(text);
    link.onClose = () => {
      if (route.lan !== link) return;
      this.#deferLan(session.deviceId);
      route.lan = null;
      session.direct = null;
      session.channel.abort();
    };
    void link.send(hello).catch(() => undefined);
  }

  #startSweeper(): void {
    if (this.#sweeper) return;
    this.#sweeper = setInterval(() => {
      const now = Date.now();
      for (const session of [...this.#sessions.values()]) {
        // 有心跳时死链会被及时发现，开着的 WebSocket / 进行中的请求即使长时间没有流量也不回收。
        const busy = session.channel.heartbeat && session.openStreams() > 0;
        if (!busy && now - session.lastUsed() > IDLE_MS) session.close();
      }
      if (this.#sessions.size === 0 && this.#sweeper) {
        clearInterval(this.#sweeper);
        this.#sweeper = null;
      }
    }, 60_000);
    (this.#sweeper as { unref?: () => void }).unref?.();
  }
}
