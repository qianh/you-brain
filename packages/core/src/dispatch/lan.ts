import { connect, createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

/**
 * 隧道的局域网直连（协议文档 §9.8）。
 *
 * 两台设备在同一个局域网时，隧道帧不再绕中转，而是走一条直连 TCP。连接上跑的仍是端到端加密的隧道帧，
 * 和经中转时一模一样，所以这条连接本身不需要再加密：旁人看到的只是密文，伪造或重放的帧都过不了校验。
 *
 * - 目标端在握手应答里给出局域网地址和端口（`lan`），只在发起方声明了 `TUNNEL_LAN_CAP` 时给；
 * - 发起方连上后发第一帧 `UBLAN1 <发起方设备 id> <会话 id> <一帧加密的 ping>`；目标端用这条会话的密钥解开、
 *   且计数器是新的（不是重放）才认这条连接，之后双方这条会话的帧都走它；
 * - 线上格式：4 字节大端长度 + UTF-8 内容；长度为 0 的帧是保活，每 5 秒一次，15 秒收不到任何帧就断开；
 * - 直连断了就把整条会话判坏，上层照常经中转重新握手（换网络时只损失一次重连）。
 */

export const TUNNEL_LAN_CAP = "lan";
export const LAN_HELLO_PREFIX = "UBLAN1";

const MAX_FRAME_BYTES = 1024 * 1024;
const KEEPALIVE_MS = 5_000;
const DEAD_MS = 15_000;
const HELLO_TIMEOUT_MS = 3_000;
const CONNECT_TIMEOUT_MS = 1_500;
const MAX_ADDRS = 4;
/** 写缓冲超过这么多还没发出去，说明对端不收了，断开。 */
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
/** 虚拟网卡、容器网桥、虚拟机网卡：不是真正的局域网，不对外给。 */
const SKIP_INTERFACE = /^(lo|utun|ipsec|ppp|tun|tap|bridge|docker|br-|veth|vmnet|vboxnet|llw|awdl|anpi|ap\d|gif|stf|virbr|tailscale|zt|wg)/i;

export interface LanTiming {
  keepaliveMs?: number;
  deadMs?: number;
  helloTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export interface LanOffer {
  port: number;
  addrs: string[];
}

function ipv4Of(address: string): string {
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

/** RFC 1918 私有地址（以及测试用的回环）。只有这些来源的连接才接受。 */
export function isPrivateIpv4(address: string, allowLoopback = false): boolean {
  const parts = ipv4Of(address).split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return allowLoopback && a === 127;
}

/** 本机物理网卡上的私有 IPv4 地址，最多 4 个。 */
export function localLanAddresses(): string[] {
  const found: string[] = [];
  try {
    for (const [name, list] of Object.entries(networkInterfaces())) {
      if (SKIP_INTERFACE.test(name)) continue;
      for (const item of list ?? []) {
        if (item.internal || item.family !== "IPv4" || !isPrivateIpv4(item.address)) continue;
        if (!found.includes(item.address)) found.push(item.address);
      }
    }
  } catch {
    return [];
  }
  return found.slice(0, MAX_ADDRS);
}

/** 解析握手应答里的 `lan`；地址只认私有网段（`allowLoopback` 仅测试用），免得被引去连任意地址。 */
export function parseLanOffer(value: unknown, allowLoopback = false): LanOffer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const port = record.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65_535) return null;
  const addrs = Array.isArray(record.addrs)
    ? record.addrs.filter((addr): addr is string => typeof addr === "string" && isPrivateIpv4(addr, allowLoopback)).slice(0, MAX_ADDRS)
    : [];
  return addrs.length > 0 ? { port, addrs } : null;
}

function encodeFrame(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/**
 * 一条已建立的直连：负责分帧、保活和死链检测。`onFrame` 收到的是非空帧的文本；
 * 连接断开（含保活超时、对端关闭、帧过大）只回调一次 `onClose`。
 */
export class LanLink {
  readonly #socket: Socket;
  readonly #deadMs: number;
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #lastHeard = Date.now();
  #timer: ReturnType<typeof setInterval> | null = null;
  onFrame: (text: string) => void = () => undefined;
  onClose: () => void = () => undefined;

  constructor(socket: Socket, timing: LanTiming = {}) {
    this.#socket = socket;
    this.#deadMs = timing.deadMs ?? DEAD_MS;
    const keepaliveMs = timing.keepaliveMs ?? KEEPALIVE_MS;
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.#data(chunk));
    socket.on("close", () => this.close());
    socket.on("error", () => this.close());
    this.#timer = setInterval(() => {
      if (Date.now() - this.#lastHeard > this.#deadMs) {
        this.close();
        return;
      }
      this.#write(Buffer.alloc(4));
    }, keepaliveMs);
    (this.#timer as { unref?: () => void }).unref?.();
  }

  get closed(): boolean {
    return this.#closed;
  }

  get remoteAddress(): string {
    return ipv4Of(this.#socket.remoteAddress ?? "");
  }

  send(text: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("局域网直连已断开"));
    if (!this.#write(encodeFrame(text))) return Promise.reject(new Error("局域网直连已断开"));
    return Promise.resolve();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    // 先 end 让已写入的帧（比如 reset）发出去，再兜底销毁。
    try {
      this.#socket.end();
    } catch {
      // 已经断了。
    }
    const socket = this.#socket;
    const kill = setTimeout(() => socket.destroy(), 1_000);
    (kill as { unref?: () => void }).unref?.();
    this.onClose();
  }

  #write(bytes: Buffer): boolean {
    if (this.#closed) return false;
    if (this.#socket.writableLength > MAX_PENDING_BYTES) {
      this.close();
      return false;
    }
    try {
      this.#socket.write(bytes);
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  #data(chunk: Buffer): void {
    if (this.#closed) return;
    this.#lastHeard = Date.now();
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) {
        this.close();
        return;
      }
      if (this.#buffer.length < 4 + length) return;
      const body = this.#buffer.subarray(4, 4 + length);
      this.#buffer = this.#buffer.subarray(4 + length);
      if (length === 0) continue;
      try {
        this.onFrame(body.toString("utf8"));
      } catch {
        this.close();
        return;
      }
      if (this.#closed) return;
    }
  }
}

/** 目标端收到的直连握手；返回 true 表示认下了这条连接（之后由调用方接管 `link`）。 */
export type LanAccept = (hello: { from: string; sid: string; sealed: string }, link: LanLink) => boolean;

export interface LanListenerOptions {
  accept: LanAccept;
  /** 测试用：允许回环来源、并只报回环地址。 */
  loopback?: boolean;
  timing?: LanTiming;
}

/** 目标端的直连监听：只接受私有地址来源；第一帧必须是合法握手，否则断开。 */
export class LanListener {
  readonly #options: LanListenerOptions;
  #server: Server | null = null;
  #port = 0;

  constructor(options: LanListenerOptions) {
    this.#options = options;
  }

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((socket) => this.#incoming(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port: 0, host: this.#options.loopback ? "127.0.0.1" : "0.0.0.0" }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", () => undefined);
    server.unref();
    const address = server.address();
    this.#port = typeof address === "object" && address ? address.port : 0;
    this.#server = server;
  }

  stop(): void {
    this.#server?.close();
    this.#server = null;
    this.#port = 0;
  }

  /** 当前可给对端的地址；没在监听或本机没有局域网地址时返回 null。 */
  offer(): LanOffer | null {
    if (!this.#server || this.#port === 0) return null;
    const addrs = this.#options.loopback ? ["127.0.0.1"] : localLanAddresses();
    return addrs.length > 0 ? { port: this.#port, addrs } : null;
  }

  #incoming(socket: Socket): void {
    if (!isPrivateIpv4(socket.remoteAddress ?? "", this.#options.loopback === true)) {
      socket.destroy();
      return;
    }
    const link = new LanLink(socket, this.#options.timing);
    let greeted = false;
    const timer = setTimeout(() => {
      if (!greeted) link.close();
    }, this.#options.timing?.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    link.onClose = () => clearTimeout(timer);
    link.onFrame = (text) => {
      if (greeted) return;
      greeted = true;
      clearTimeout(timer);
      const parts = text.split(" ");
      const [prefix, from, sid, sealed] = parts;
      if (parts.length !== 4 || prefix !== LAN_HELLO_PREFIX || !from || !sid || !sealed || !this.#options.accept({ from, sid, sealed }, link)) {
        link.onFrame = () => undefined;
        link.close();
      }
    };
  }
}

/**
 * 发起方：同时连对端给的几个地址，最先连上且源地址为私有 IPv4 的那条胜出，其余关掉；没有合格连接则返回 null。
 */
export function connectLan(offer: LanOffer, timing: LanTiming = {}, allowLoopback = false): Promise<Socket | null> {
  const timeoutMs = timing.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let pending = offer.addrs.length;
    let done = false;
    const sockets: Socket[] = [];
    const finish = (winner: Socket | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const socket of sockets) if (socket !== winner) socket.destroy();
      resolve(winner);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    for (const host of offer.addrs) {
      const socket = connect({ host, port: offer.port });
      sockets.push(socket);
      socket.once("connect", () => {
        if (isPrivateIpv4(socket.localAddress ?? "", allowLoopback)) finish(socket);
        else socket.destroy();
      });
      socket.once("error", () => socket.destroy());
      socket.once("close", () => {
        pending -= 1;
        if (pending === 0) finish(null);
      });
    }
    if (pending === 0) finish(null);
  });
}

export function lanHello(from: string, sid: string, sealed: string): string {
  return [LAN_HELLO_PREFIX, from, sid, sealed].join(" ");
}
