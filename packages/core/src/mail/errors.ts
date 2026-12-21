import { mailProvider } from "./providers.js";
import type { MailProviderId } from "./types.js";

export type MailErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "MAIL_AUTH" | "MAIL_UNREACHABLE" | "MAIL_REJECTED" | "MAIL_UNSURE";

const STATUS: Record<MailErrorCode, number> = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  // 不用 401：网页把它当成 daemon 令牌失效。
  MAIL_AUTH: 422,
  MAIL_UNREACHABLE: 502,
  MAIL_REJECTED: 502,
  MAIL_UNSURE: 502,
};

export class MailError extends Error {
  constructor(
    readonly code: MailErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MailError";
  }

  get status(): number {
    return STATUS[this.code];
  }
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "ETIMEOUT",
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
  "NoConnection",
  "EConnectionClosed",
  "ClosedAfterConnectTLS",
  "ClosedAfterConnectText",
  "ProxyError",
  // 发信库的
  "ECONNECTION",
  "ESOCKET",
  "EDNS",
  "ETLS",
  "EPROXY",
  "EABORT",
]);

function field(error: unknown, name: string): unknown {
  return error !== null && typeof error === "object" ? (error as Record<string, unknown>)[name] : undefined;
}

/** 把收信库的错误换成用户看得懂的一句话。服务器原话会附上，账号密码不会出现在里面。 */
export function toMailError(error: unknown, provider: MailProviderId, host: string): MailError {
  if (error instanceof MailError) return error;
  const reply = field(error, "responseText");
  const said = typeof reply === "string" && reply.trim() !== "" ? reply.trim().slice(0, 200) : "";
  if (field(error, "authenticationFailed") === true) {
    return new MailError("MAIL_AUTH", `登录失败。${mailProvider(provider).passwordHint}。${said ? `服务器回复：${said}` : ""}`);
  }
  if (/unsafe login/iu.test(said)) {
    return new MailError("MAIL_AUTH", "网易拒绝了这次登录（Unsafe Login）。请在网页版邮箱确认 IMAP 已开启，稍后再试。");
  }
  const code = field(error, "code");
  if (typeof code === "string" && (NETWORK_CODES.has(code) || code.startsWith("ERR_TLS") || code.includes("CERT"))) {
    return new MailError("MAIL_UNREACHABLE", `连不上 ${host}（${code}）。请检查网络、代理和服务器地址。`);
  }
  const message = error instanceof Error ? error.message.slice(0, 200) : "未知错误";
  return new MailError("MAIL_REJECTED", said ? `邮箱服务器拒绝了请求：${said}` : `收信出错：${message}`);
}

/** 发信出错。`handed`：正文已经开始交给服务器，见 `SmtpSession.handed`。 */
export function toSendError(error: unknown, provider: MailProviderId, host: string, handed: boolean): MailError {
  if (error instanceof MailError) return error;
  const reply = field(error, "response");
  const said = typeof reply === "string" && reply.trim() !== "" ? reply.trim().slice(0, 300) : "";
  const code = field(error, "code");
  if (code === "EAUTH") {
    return new MailError("MAIL_AUTH", `发信服务器登录失败，请确认邮箱已开启 SMTP 服务。${mailProvider(provider).passwordHint}。${said ? `服务器回复：${said}` : ""}`);
  }
  // 有明确答复就是没收下；没有答复而正文已经在路上，才是真的说不准。
  if (typeof field(error, "responseCode") === "number") return new MailError("MAIL_REJECTED", `发信服务器拒绝了这封邮件：${said}`);
  if (handed) return new MailError("MAIL_UNSURE", "发送途中连接断了，不确定这封信有没有发出。请先到「已发送」或向对方确认，再决定要不要重发。");
  if (code === "EMESSAGE") return new MailError("MAIL_REJECTED", "邮件太大，超过了发信服务器的限制");
  if (typeof code === "string" && (NETWORK_CODES.has(code) || code.startsWith("ERR_TLS") || code.includes("CERT"))) {
    return new MailError("MAIL_UNREACHABLE", `连不上发信服务器 ${host}（${code}），邮件没有发出。请检查网络、代理和服务器地址。`);
  }
  return new MailError("MAIL_REJECTED", `邮件没有发出：${error instanceof Error ? error.message.slice(0, 200) : "未知错误"}`);
}
