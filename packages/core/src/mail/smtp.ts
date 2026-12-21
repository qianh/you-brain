import { Readable } from "node:stream";

import nodemailer from "nodemailer";

/** 连接 SMTP 所需的全部信息；`password` 只在内存里。 */
export interface SmtpTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  proxy?: string;
}

export interface SmtpSession {
  /** 正文已经开始交给服务器。这之后出错又没有服务器答复，就不知道信到底发出去没有。 */
  readonly handed: boolean;
  /** 只发一次，不重试。返回被服务器拒收的收件地址；全部被拒会抛错。 */
  send(envelope: { from: string; to: string[] }, raw: Buffer): Promise<{ rejected: string[] }>;
  close(): void;
}

/** 确认能连上、能登录后返回；此时还没有发出任何内容，失败了可以放心换条路再试。 */
export type SmtpConnector = (target: SmtpTarget) => Promise<SmtpSession>;

/** 这些端口先明文连接，再强制升级到 TLS；其余端口一开始就是 TLS。不允许明文登录。 */
const STARTTLS_PORTS = new Set([25, 587, 2525]);
/** 分块交给连接，才看得出发送有没有进展。 */
const CHUNK = 64 * 1024;
/**
 * 这么久没有任何进展就放弃。不能靠连接自己的事件和超时：Bun 1.3 的 TLS 连接在有数据积压时，
 * 对方断开既不触发 close 也不触发 timeout（Node 正常），发送会一直挂着。
 */
const STALLED_MS = 120_000;
const LOGIN_MS = 60_000;

export const createSmtpConnector = (stalledMs = STALLED_MS): SmtpConnector => async (target) => {
  const transport = nodemailer.createTransport({
    host: target.host,
    port: target.port,
    ...(STARTTLS_PORTS.has(target.port) ? { secure: false, requireTLS: true } : { secure: true }),
    auth: { user: target.user, pass: target.password },
    // 服务器没说支持登录时默认会跳过登录直接发，这里必须登录。
    forceAuth: true,
    // 默认会把本机主机名报给服务器，还会写进收件人看得到的邮件头。
    name: "[127.0.0.1]",
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 120_000,
    logger: false,
    ...(target.proxy ? { proxy: target.proxy } : {}),
  });
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("登录超时"), { code: "ETIMEDOUT" })), LOGIN_MS);
    });
    await Promise.race([transport.verify(), late]).finally(() => clearTimeout(timer));
  } catch (error) {
    transport.close();
    throw error;
  }
  let handed = false;
  const stop = new AbortController();
  return {
    get handed() {
      return handed;
    },
    send: async (envelope, raw) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const progress = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), stalledMs);
      };
      let at = 0;
      const content = new Readable({
        highWaterMark: CHUNK,
        read() {
          handed = true;
          progress();
          this.push(at < raw.length ? raw.subarray(at, at + CHUNK) : null);
          at += CHUNK;
        },
      });
      progress();
      try {
        const sent = await transport.sendMail({ envelope, raw: content, signal: stop.signal });
        return { rejected: (sent.rejected ?? []).map(String) };
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => {
      stop.abort();
      transport.close();
    },
  };
};

export const connectSmtp = createSmtpConnector();
