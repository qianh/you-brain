import { Readable } from "node:stream";

import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject } from "imapflow";

import type { MailAddress, MailFolderRole } from "./types.js";

/** 连接 IMAP 所需的全部信息；`password` 只在内存里。 */
export interface ImapTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  proxy?: string;
}

export interface RemoteFolder {
  path: string;
  name: string;
  depth: number;
  role: MailFolderRole | null;
  selectable: boolean;
  total: number;
  unread: number;
}

export interface RemoteFlags {
  seen: boolean;
  flagged: boolean;
  answered: boolean;
}

export interface RemoteEnvelope extends RemoteFlags {
  uid: number;
  messageId: string;
  subject: string;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  replyTo: MailAddress[];
  dateMs: number;
  hasAttachments: boolean;
}

export interface RemotePart {
  part: string;
  type: string;
  filename: string;
  cid: string;
  size: number;
}

export interface RemoteStructure {
  html: RemotePart[];
  text: RemotePart[];
  /** 正文引用的内嵌图片候选。 */
  inline: RemotePart[];
  attachments: RemotePart[];
}

/** 一个已选中的文件夹；只在 `withFolder` 的回调里有效。 */
export interface OpenFolder {
  readonly uidValidity: string;
  readonly total: number;
  /** 文件夹里的全部 UID，升序；`below` 只取比它小的。 */
  uids(below?: number): Promise<number[]>;
  /** UID 大于 `after` 的信封。 */
  since(after: number): Promise<RemoteEnvelope[]>;
  envelopes(uids: readonly number[]): Promise<RemoteEnvelope[]>;
  /** UID 不小于 `from` 的标记；没出现在结果里的就是已经删掉的。 */
  flags(from: number): Promise<Map<number, RemoteFlags>>;
  /** 全部未读邮件的 UID，升序。 */
  unseen(): Promise<number[]>;
  search(text: string): Promise<number[]>;
  structure(uid: number): Promise<RemoteStructure | null>;
  /** 解码后的内容；`text` 类型已转成 UTF-8。超过 `maxBytes` 就截断。 */
  read(uid: number, part: string, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean } | null>;
  stream(uid: number, part: string): Promise<Readable | null>;
  store(uids: readonly number[], flag: "seen" | "flagged" | "answered", on: boolean): Promise<void>;
  /** 列表里没有的头信息，写信时才用。邮件不在了返回 null。 */
  extras(uid: number): Promise<{ references: string[]; bcc: MailAddress[] } | null>;
  remove(uids: readonly number[]): Promise<void>;
}

export interface ImapSession {
  readonly usable: boolean;
  folders(): Promise<RemoteFolder[]>;
  withFolder<T>(path: string, run: (folder: OpenFolder) => Promise<T>): Promise<T>;
  /** 把一封完整的邮件存进文件夹。 */
  append(path: string, raw: Buffer, flags: readonly string[]): Promise<void>;
  close(): void;
}

/** 连上并登录；`onArrive` 在服务器推来新邮件时调用。 */
export type ImapConnector = (target: ImapTarget, onArrive: () => void) => Promise<ImapSession>;

const ROLES: Record<string, MailFolderRole> = {
  "\\Inbox": "inbox",
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Junk": "junk",
  "\\Trash": "trash",
  "\\Archive": "archive",
  "\\All": "all",
  "\\Flagged": "flagged",
};

const FLAG_NAMES = { seen: "\\Seen", flagged: "\\Flagged", answered: "\\Answered" } as const;
const ENVELOPE_QUERY = { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true } as const;

export const connectImap: ImapConnector = async (target, onArrive) => {
  const client = new ImapFlow({
    host: target.host,
    port: target.port,
    // 143 端口先明文连接，再强制升级到 TLS；不允许明文登录。
    ...(target.port === 143 ? { secure: false, doSTARTTLS: true } : { secure: true }),
    auth: { user: target.user, pass: target.password },
    // 网易要求登录后报客户端信息，否则打开文件夹时报 Unsafe Login。
    clientInfo: { name: "U-Brain", version: "1.0", vendor: "U-Brain" },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    ...(target.proxy ? { proxy: target.proxy } : {}),
  });
  // 没有监听器时，断线会变成未捕获异常把 daemon 带崩。
  client.on("error", () => undefined);
  client.on("exists", (event) => {
    if (event.count > event.prevCount) onArrive();
  });
  try {
    await client.connect();
  } catch (error) {
    client.close();
    throw error;
  }
  return new FlowSession(client);
};

class FlowSession implements ImapSession {
  readonly #client: ImapFlow;

  constructor(client: ImapFlow) {
    this.#client = client;
  }

  get usable(): boolean {
    return this.#client.usable;
  }

  async folders(): Promise<RemoteFolder[]> {
    const listed = await this.#client.list({ statusQuery: { messages: true, unseen: true } });
    return listed.map((item) => ({
      path: item.path,
      name: item.name,
      depth: item.parent.length,
      role: item.path.toUpperCase() === "INBOX" ? "inbox" : (ROLES[item.specialUse ?? ""] ?? null),
      selectable: !item.flags.has("\\Noselect") && !item.flags.has("\\NonExistent"),
      total: item.status?.messages ?? 0,
      unread: item.status?.unseen ?? 0,
    }));
  }

  async withFolder<T>(path: string, run: (folder: OpenFolder) => Promise<T>): Promise<T> {
    const lock = await this.#client.getMailboxLock(path);
    try {
      return await run(new FlowFolder(this.#client));
    } finally {
      lock.release();
    }
  }

  async append(path: string, raw: Buffer, flags: readonly string[]): Promise<void> {
    if (!(await this.#client.append(path, raw, [...flags]))) throw new Error("服务器没有收下这封邮件");
  }

  close(): void {
    this.#client.close();
  }
}

class FlowFolder implements OpenFolder {
  readonly #client: ImapFlow;
  readonly uidValidity: string;

  constructor(client: ImapFlow) {
    this.#client = client;
    const mailbox = client.mailbox;
    if (!mailbox) throw new Error("文件夹没有打开");
    this.uidValidity = String(mailbox.uidValidity);
  }

  /** 会话期间服务器会更新它，所以每次现读。 */
  get total(): number {
    return this.#mailbox().exists;
  }

  /** 断线后这里会变空；必须报错，不能当成文件夹里没有邮件，否则对账会把本地索引删光。 */
  #mailbox() {
    const mailbox = this.#client.mailbox;
    if (!this.#client.usable || !mailbox) throw Object.assign(new Error("连接已断开"), { code: "NoConnection" });
    return mailbox;
  }

  async #search(query: Parameters<ImapFlow["search"]>[0]): Promise<number[]> {
    if (this.total === 0) return [];
    const found = await this.#client.search(query, { uid: true });
    if (!Array.isArray(found)) throw new Error("服务器没有返回搜索结果");
    return found.sort((left, right) => left - right);
  }

  uids(below?: number): Promise<number[]> {
    if (below !== undefined && below <= 1) return Promise.resolve([]);
    return this.#search(below === undefined ? { all: true } : { uid: `1:${below - 1}` });
  }

  async since(after: number): Promise<RemoteEnvelope[]> {
    // 文件夹一直开着时，服务器只在 NOOP 这类命令之后才让会话看到新邮件，FETCH 不算。
    await this.#client.noop();
    if (this.total === 0) return [];
    // `n:*` 在没有更新的邮件时会返回最后一封，要滤掉。
    return (await this.#fetch(`${after + 1}:*`)).filter((item) => item.uid > after);
  }

  async envelopes(uids: readonly number[]): Promise<RemoteEnvelope[]> {
    return uids.length === 0 ? [] : this.#fetch(uids.join(","));
  }

  async #fetch(range: string): Promise<RemoteEnvelope[]> {
    const list: RemoteEnvelope[] = [];
    for await (const message of this.#client.fetch(range, ENVELOPE_QUERY, { uid: true })) {
      // 服务器会在结果里插入主动通知（只有标记的 FETCH），存下来就成了一封没有主题的空邮件。
      if (message.envelope) list.push(envelopeOf(message));
    }
    this.#mailbox();
    return list;
  }

  async flags(from: number): Promise<Map<number, RemoteFlags>> {
    const found = new Map<number, RemoteFlags>();
    if (this.total === 0) return found;
    for await (const message of this.#client.fetch(`${from}:*`, { uid: true, flags: true }, { uid: true })) {
      if (message.uid && message.flags) found.set(message.uid, flagsOf(message.flags));
    }
    this.#mailbox();
    return found;
  }

  unseen(): Promise<number[]> {
    return this.#search({ seen: false });
  }

  search(text: string): Promise<number[]> {
    return this.#search({ or: [{ subject: text }, { from: text }, { to: text }, { body: text }] });
  }

  async structure(uid: number): Promise<RemoteStructure | null> {
    const message = await this.#client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
    return message && message.bodyStructure ? structureOf(message.bodyStructure) : null;
  }

  async read(uid: number, part: string, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean } | null> {
    const stream = await this.stream(uid, part, maxBytes + 1);
    if (!stream) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
    const bytes = Buffer.concat(chunks);
    return { bytes: bytes.subarray(0, maxBytes), truncated: bytes.length > maxBytes };
  }

  async stream(uid: number, part: string, maxBytes?: number): Promise<Readable | null> {
    const found = await this.#client.download(String(uid), part, { uid: true, ...(maxBytes ? { maxBytes } : {}) });
    // 没有内容可能是邮件不在了，也可能是连接断了，后者要报错重试。
    if (!found.content) this.#mailbox();
    return found.content ?? null;
  }

  async extras(uid: number): Promise<{ references: string[]; bcc: MailAddress[] } | null> {
    const message = await this.#client.fetchOne(String(uid), { uid: true, envelope: true, headers: ["references"] }, { uid: true });
    if (!message) return null;
    return { references: message.headers?.toString("utf8").match(/<[^<>\s]+>/gu) ?? [], bcc: addresses(message.envelope?.bcc) };
  }

  async remove(uids: readonly number[]): Promise<void> {
    if (uids.length === 0) return;
    // 服务器不支持按编号清除时，清除会带走文件夹里所有标了删除的邮件；有别人标的就只标记，不清除。
    if (!this.#client.capabilities.has("UIDPLUS")) {
      const marked = await this.#search({ deleted: true });
      if (marked.some((uid) => !uids.includes(uid))) {
        if (!(await this.#client.messageFlagsAdd(uids.join(","), ["\\Deleted"], { uid: true }))) throw new Error("服务器没有接受这次删除");
        return;
      }
    }
    if (!(await this.#client.messageDelete(uids.join(","), { uid: true }))) throw new Error("服务器没有接受这次删除");
  }

  async store(uids: readonly number[], flag: "seen" | "flagged" | "answered", on: boolean): Promise<void> {
    if (uids.length === 0) return;
    const range = uids.join(",");
    const ok = on
      ? await this.#client.messageFlagsAdd(range, [FLAG_NAMES[flag]], { uid: true })
      : await this.#client.messageFlagsRemove(range, [FLAG_NAMES[flag]], { uid: true });
    if (!ok) throw new Error("服务器没有接受这次标记");
  }
}

function flagsOf(flags: Set<string> | undefined): RemoteFlags {
  return {
    seen: flags?.has("\\Seen") ?? false,
    flagged: flags?.has("\\Flagged") ?? false,
    answered: flags?.has("\\Answered") ?? false,
  };
}

function addresses(list: MessageAddressObject[] | undefined): MailAddress[] {
  return (list ?? []).map((item) => ({ name: item.name ?? "", address: item.address ?? "" })).filter((item) => item.name || item.address);
}

function millis(value: Date | string | undefined): number {
  if (value === undefined) return Number.NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function envelopeOf(message: FetchMessageObject): RemoteEnvelope {
  const envelope = message.envelope;
  // 收到的时间比发件人写的日期可靠；发件人能随便填。
  const received = millis(message.internalDate);
  const written = millis(envelope?.date);
  return {
    uid: message.uid,
    messageId: envelope?.messageId ?? "",
    subject: envelope?.subject ?? "",
    from: addresses(envelope?.from)[0] ?? addresses(envelope?.sender)[0] ?? null,
    to: addresses(envelope?.to),
    cc: addresses(envelope?.cc),
    replyTo: addresses(envelope?.replyTo),
    dateMs: Number.isFinite(received) ? received : Number.isFinite(written) ? written : 0,
    hasAttachments: message.bodyStructure ? structureOf(message.bodyStructure).attachments.length > 0 : false,
    ...flagsOf(message.flags),
  };
}

/** 从 MIME 结构里分出正文、内嵌图片和附件。 */
export function structureOf(root: MessageStructureObject): RemoteStructure {
  const result: RemoteStructure = { html: [], text: [], inline: [], attachments: [] };
  const visit = (node: MessageStructureObject, related: boolean): void => {
    const type = node.type.toLowerCase();
    // 转发进来的整封邮件当成一个附件，不展开它的正文。
    if (node.childNodes && node.childNodes.length > 0 && type.startsWith("multipart/")) {
      for (const child of node.childNodes) visit(child, related || type === "multipart/related");
      return;
    }
    const filename = node.dispositionParameters?.filename ?? node.parameters?.name ?? "";
    const attached = node.disposition?.toLowerCase() === "attachment";
    const part: RemotePart = {
      // 只有一个部分的邮件没有编号，IMAP 里固定是 1。
      part: node.part ?? "1",
      type,
      filename,
      cid: (node.id ?? "").replace(/^<|>$/gu, ""),
      size: node.encoding?.toLowerCase() === "base64" ? Math.floor(((node.size ?? 0) * 3) / 4) : (node.size ?? 0),
    };
    if (!attached && filename === "" && type === "text/html") result.html.push(part);
    else if (!attached && filename === "" && type === "text/plain") result.text.push(part);
    else if (type.startsWith("image/") && part.cid !== "" && (related || !attached)) result.inline.push(part);
    else result.attachments.push(part);
  };
  visit(root, false);
  return result;
}
