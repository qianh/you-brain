import { Readable } from "node:stream";

import type { ImapConnector, ImapTarget, OpenFolder, RemoteEnvelope, RemoteFolder, RemoteStructure } from "../../src/mail/imap.js";

export interface FakeMail {
  uid: number;
  subject: string;
  text?: string;
  html?: string;
  seen?: boolean;
  flagged?: boolean;
  answered?: boolean;
  bcc?: string[];
  references?: string[];
  /** 由 `append` 存进来的原文。 */
  raw?: string;
  messageId?: string;
  attachment?: { filename: string; body: string };
  images?: Array<{ cid: string; type: string; body: string }>;
}

/** 内存里的收信服务器：行为够测同步规则，不走网络。 */
export class FakeServer {
  password = "right-code";
  uidValidity = "1";
  /** 不为空时，登录或操作抛出它。 */
  down: Error | null = null;
  /** 让改标记停住，制造和同步交错的时机。 */
  beforeStore: () => Promise<void> = async () => undefined;
  /** 让登录、读列表停住，制造和改设置、关闭交错的时机。 */
  beforeConnect: () => Promise<void> = async () => undefined;
  beforeFlags: () => Promise<void> = async () => undefined;
  logins: ImapTarget[] = [];
  bodyReads = 0;
  /** 让存邮件失败。 */
  beforeAppend: () => Promise<void> = async () => undefined;
  readonly boxes = new Map<string, FakeMail[]>([["INBOX", []]]);
  readonly #sessions = new Set<{ usable: boolean }>();
  #arrive: (() => void) | null = null;

  get inbox(): FakeMail[] {
    return this.boxes.get("INBOX")!;
  }

  fill(count: number): void {
    for (let uid = 1; uid <= count; uid += 1) this.inbox.push({ uid, subject: `第 ${uid} 封`, text: `正文 ${uid}`, seen: true });
  }

  push(): void {
    this.#arrive?.();
  }

  get openSessions(): number {
    return this.#sessions.size;
  }

  dropConnections(): void {
    for (const session of this.#sessions) session.usable = false;
  }

  readonly connect: ImapConnector = async (target, onArrive) => {
    this.logins.push(target);
    if (this.down) throw this.down;
    await this.beforeConnect();
    if (target.password !== this.password) throw Object.assign(new Error("Command failed"), { authenticationFailed: true });
    this.#arrive = onArrive;
    const state = { usable: true };
    let lock: Promise<unknown> = Promise.resolve();
    this.#sessions.add(state);
    const check = (): void => {
      if (this.down) throw this.down;
      if (!state.usable) throw Object.assign(new Error("Connection not available"), { code: "NoConnection" });
    };
    return {
      get usable() {
        return state.usable;
      },
      folders: async () => {
        check();
        return [...this.boxes].map(([path, mails]): RemoteFolder => ({
          path,
          name: path,
          depth: 0,
          role: path === "INBOX" ? "inbox" : path === "Sent" ? "sent" : path === "Drafts" ? "drafts" : null,
          selectable: true,
          total: mails.length,
          unread: mails.filter((mail) => !mail.seen).length,
        }));
      },
      withFolder: async (path, run) => {
        check();
        // 和真实连接一样，同一连接上一次只处理一个文件夹操作。
        const turn = lock.then(() => {
          check();
          return run(this.#open(path));
        });
        lock = turn.catch(() => undefined);
        const result = await turn;
        check();
        return result;
      },
      append: async (path, raw, flags) => {
        check();
        await this.beforeAppend();
        const box = this.boxes.get(path);
        if (!box) throw new Error("no such folder");
        const text = raw.toString("utf8");
        box.push({
          uid: Math.max(0, ...box.map((mail) => mail.uid)) + 1,
          subject: "存进来的",
          text: "正文",
          seen: flags.includes("\\Seen"),
          messageId: /^Message-ID: (\S+)/imu.exec(text)?.[1] ?? "",
          raw: text,
        });
      },
      close: () => {
        state.usable = false;
        this.#sessions.delete(state);
      },
    };
  };

  #open(path: string): OpenFolder {
    const box = (): FakeMail[] => this.boxes.get(path) ?? [];
    const find = (uid: number): FakeMail | undefined => box().find((mail) => mail.uid === uid);
    const part = (mail: FakeMail, id: string): string | undefined =>
      id === "1" ? mail.html : id === "2" ? mail.text : id === "3" ? mail.attachment?.body : mail.images?.[Number(id) - 10]?.body;
    return {
      uidValidity: this.uidValidity,
      get total() {
        return box().length;
      },
      uids: async (below = Number.POSITIVE_INFINITY) => box().map((mail) => mail.uid).filter((uid) => uid < below),
      since: async (after) => box().filter((mail) => mail.uid > after).map(envelope),
      envelopes: async (uids) => box().filter((mail) => uids.includes(mail.uid)).map(envelope),
      flags: async (from) => {
        await this.beforeFlags();
        return new Map(
          box()
            .filter((mail) => mail.uid >= from)
            .map((mail) => [mail.uid, { seen: mail.seen === true, flagged: mail.flagged === true, answered: mail.answered === true }]),
        );
      },
      unseen: async () => box().filter((mail) => !mail.seen).map((mail) => mail.uid),
      search: async (text) => box().filter((mail) => `${mail.subject}${mail.text ?? ""}`.includes(text)).map((mail) => mail.uid),
      structure: async (uid): Promise<RemoteStructure | null> => {
        const mail = find(uid);
        if (!mail) return null;
        const item = (id: string, type: string, size: number, extra = {}) => ({ part: id, type, filename: "", cid: "", size, ...extra });
        return {
          html: mail.html === undefined ? [] : [item("1", "text/html", mail.html.length)],
          text: mail.text === undefined ? [] : [item("2", "text/plain", mail.text.length)],
          inline: (mail.images ?? []).map((image, index) => item(String(10 + index), image.type, image.body.length, { cid: image.cid })),
          attachments: mail.attachment ? [item("3", "application/pdf", mail.attachment.body.length, { filename: mail.attachment.filename })] : [],
        };
      },
      read: async (uid, id, maxBytes) => {
        this.bodyReads += 1;
        const mail = find(uid);
        const body = mail && part(mail, id);
        if (body === undefined) return null;
        const bytes = Buffer.from(body);
        return { bytes: bytes.subarray(0, maxBytes), truncated: bytes.length > maxBytes };
      },
      stream: async (uid, id) => {
        const mail = find(uid);
        const body = mail && part(mail, id);
        return body === undefined ? null : Readable.from([Buffer.from(body)]);
      },
      extras: async (uid) => {
        const mail = find(uid);
        return mail ? { references: mail.references ?? [], bcc: (mail.bcc ?? []).map((address) => ({ name: "", address })) } : null;
      },
      remove: async (uids) => {
        this.boxes.set(path, box().filter((mail) => !uids.includes(mail.uid)));
      },
      store: async (uids, flag, on) => {
        await this.beforeStore();
        for (const mail of box()) if (uids.includes(mail.uid)) mail[flag] = on;
      },
    };
  }
}

function envelope(mail: FakeMail): RemoteEnvelope {
  return {
    uid: mail.uid,
    messageId: mail.messageId ?? `<${mail.uid}@fake>`,
    subject: mail.subject,
    from: { name: "张三", address: "zhang@example.com" },
    to: [{ name: "", address: "me@example.com" }],
    cc: [],
    replyTo: [],
    dateMs: Date.UTC(2026, 0, 1) + mail.uid * 60_000,
    hasAttachments: mail.attachment !== undefined,
    seen: mail.seen === true,
    flagged: mail.flagged === true,
    answered: mail.answered === true,
  };
}
