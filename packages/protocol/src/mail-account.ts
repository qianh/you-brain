/**
 * 云盘里登记的邮箱（一邮箱一个文件），同账号的电脑和服务器据此自动接入同一批邮箱。
 * 只有地址、服务器这些配置，不含授权码：授权码只在设备之间经端到端加密隧道传，不落云盘。
 * 移除邮箱时不删文件，只写 `removedAt`，离线的设备上线后也知道要删。
 */
export interface MailAccountFile {
  id: string;
  email: string;
  label: string;
  provider: string;
  host: string;
  port: number;
  user: string;
  smtpHost: string | null;
  smtpPort: number | null;
  senderName: string;
  /** 授权码的版本：改过授权码就换一个，其他设备看到版本不同就重新来取。 */
  secretRev: string;
  addedAt: string;
  updatedAt: string;
  removedAt: string | null;
}

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/u;

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function port(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65_536 ? value : null;
}

export function parseMailAccount(input: unknown): MailAccountFile | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  const id = text(value.id, 64);
  const email = text(value.email, 320)?.trim() ?? "";
  const host = text(value.host, 253)?.trim().toLowerCase() ?? "";
  const imapPort = port(value.port);
  const secretRev = text(value.secretRev, 64) ?? "";
  if (!id || !ID_RE.test(id) || !email.includes("@") || host === "" || imapPort === null || secretRev === "") return null;
  const smtpHost = text(value.smtpHost, 253)?.trim().toLowerCase() || null;
  const addedAt = text(value.addedAt, 40) ?? "";
  return {
    id,
    email,
    label: text(value.label, 200)?.trim() || email,
    provider: text(value.provider, 40) || "custom",
    host,
    port: imapPort,
    user: text(value.user, 320)?.trim() || email,
    smtpHost,
    smtpPort: value.smtpPort === null ? null : port(value.smtpPort),
    senderName: text(value.senderName, 200)?.trim() ?? "",
    secretRev,
    addedAt,
    updatedAt: text(value.updatedAt, 40) ?? addedAt,
    removedAt: text(value.removedAt, 40) || null,
  };
}
