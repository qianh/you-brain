import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryKeychain } from "../../src/auth/secret-store.js";
import { defaultSmtpHost } from "../../src/mail/providers.js";
import { MailService, type MailServiceOptions } from "../../src/mail/service.js";
import type { MailComposeInput } from "../../src/mail/types.js";
import { FakeServer } from "./fake-imap.js";
import { FakeSmtp } from "./fake-smtp.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let dir: string;
let server: FakeServer;
let smtp: FakeSmtp;
let opened: MailService[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yb-mail-send-"));
  server = new FakeServer();
  server.boxes.set("Sent", []);
  server.boxes.set("Drafts", []);
  smtp = new FakeSmtp();
  opened = [];
});

afterEach(async () => {
  for (const service of opened) await service.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connected(options: Partial<MailServiceOptions> = {}, email = "me@163.com") {
  const chain = new MemoryKeychain();
  const service = new MailService({
    dataDir: dir,
    platform: "linux",
    connect: server.connect,
    connectSmtp: smtp.connect,
    sentWaitsMs: [0],
    secrets: (id) => chain.store("mail", id),
    proxy: async () => undefined,
    ...options,
  });
  opened.push(service);
  const { id } = await service.addAccount({ email, password: "right-code" });
  await service.settled();
  return { service, id };
}

function draftOf(accountId: string, more: Partial<MailComposeInput> = {}): MailComposeInput {
  return {
    sendId: crypto.randomUUID(),
    accountId,
    to: [{ name: "李四", address: "li@example.com" }],
    cc: [],
    bcc: [],
    subject: "报价单",
    html: "<div>您好</div>",
    source: null,
    quote: false,
    draftId: null,
    keep: [],
    ...more,
  };
}

/** 取出某种类型的那一部分并解码。 */
function part(raw: string, type: string): string {
  const at = raw.indexOf(`Content-Type: ${type}`);
  if (at < 0) return "";
  const body = raw.indexOf("\r\n\r\n", at);
  const head = raw.slice(at, body);
  const end = raw.indexOf("\r\n--", body);
  const content = raw.slice(body + 4, end < 0 ? undefined : end);
  if (/base64/iu.test(head)) return Buffer.from(content, "base64").toString("utf8");
  if (!/quoted-printable/iu.test(head)) return content;
  const bytes = content.replace(/=\r\n/gu, "").replace(/=([\dA-F]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

describe("sending", () => {
  test("uses the provider's SMTP server and the sender name", async () => {
    const { service, id } = await connected();
    await service.updateAccount({ id, senderName: "钱" });
    expect(await service.send(draftOf(id))).toEqual({ rejected: [] });
    expect(smtp.logins).toMatchObject([{ host: "smtp.163.com", port: 465, user: "me@163.com", password: "right-code" }]);
    expect(smtp.sent[0]).toMatchObject({ from: "me@163.com", to: ["li@example.com"] });
    expect(smtp.sent[0]!.raw).toMatch(/^From: =\?UTF-8\?\S+\?= <me@163\.com>/mu);
    expect(part(smtp.sent[0]!.raw, "text/plain")).toContain("您好");
  });

  test("hides blind copies from everyone but keeps them in the sent copy", async () => {
    const { service, id } = await connected();
    await service.send(draftOf(id, { bcc: [{ name: "", address: "boss@example.com" }] }));
    await service.settled();
    expect(smtp.sent[0]!.to).toEqual(["li@example.com", "boss@example.com"]);
    expect(smtp.sent[0]!.raw).not.toContain("boss@example.com");
    expect(server.boxes.get("Sent")![0]!.raw).toContain("boss@example.com");
  });

  test("submitting the same message twice sends it once", async () => {
    const { service, id } = await connected();
    const input = draftOf(id);
    await Promise.all([service.send(input), service.send(input)]);
    await service.send(input);
    expect(smtp.sent).toHaveLength(1);
  });

  test("keeps one sent copy whether or not the server files it itself", async () => {
    const { service, id } = await connected();
    await service.send(draftOf(id));
    await service.settled();
    expect(server.boxes.get("Sent")).toHaveLength(1);

    const input = draftOf(id);
    smtp.afterHanded = async () => {
      server.boxes.get("Sent")!.push({ uid: 9, subject: "服务器自己存的", messageId: `<${input.sendId}@163.com>` });
    };
    await service.send(input);
    await service.settled();
    expect(server.boxes.get("Sent")!.map((mail) => mail.uid)).toEqual([1, 9]);
  });

  test("a missing sent copy is reported without calling the send a failure", async () => {
    const { service, id } = await connected();
    server.beforeAppend = async () => {
      throw new Error("over quota");
    };
    expect(await service.send(draftOf(id))).toEqual({ rejected: [] });
    await service.settled();
    expect(service.notices().notices.at(-1)?.title).toContain("已发出");
  });

  test("losing the connection midway is reported as unknown and never retried", async () => {
    const { service, id } = await connected();
    let tries = 0;
    smtp.afterHanded = async () => {
      tries += 1;
      throw Object.assign(new Error("Connection closed"), { code: "ECONNECTION" });
    };
    await expect(service.send(draftOf(id))).rejects.toMatchObject({ code: "MAIL_UNSURE" });
    expect(tries).toBe(1);
    await service.settled();
    expect(server.boxes.get("Sent")).toHaveLength(0);
  });

  test("a clear refusal is shown in the server's words, and can be sent again", async () => {
    const { service, id } = await connected();
    smtp.afterHanded = async () => {
      throw Object.assign(new Error("Message failed"), { code: "EMESSAGE", responseCode: 554, response: "554 DT:SPM spam suspected" });
    };
    const input = draftOf(id);
    await expect(service.send(input)).rejects.toMatchObject({ code: "MAIL_REJECTED", message: expect.stringContaining("DT:SPM") });
    smtp.afterHanded = async () => undefined;
    await service.send(input);
    expect(smtp.sent).toHaveLength(1);
  });

  test("falls back to a direct connection only before anything is sent", async () => {
    const { service, id } = await connected({ proxy: async () => "http://127.0.0.1:1" }, "me@gmail.com");
    smtp.beforeLogin = async (target) => {
      if (target.proxy) throw Object.assign(new Error("refused"), { code: "EPROXY" });
    };
    await service.send(draftOf(id));
    expect(smtp.logins.map((item) => item.proxy)).toEqual(["http://127.0.0.1:1", undefined]);
    smtp.logins = [];
    smtp.beforeLogin = async () => {
      throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535, response: "535 bad" });
    };
    await expect(service.send(draftOf(id))).rejects.toMatchObject({ code: "MAIL_AUTH" });
    expect(smtp.logins).toHaveLength(1);
  });

  test("refuses mail with nobody to send to, or over the size limit", async () => {
    const { service, id } = await connected();
    await expect(service.send(draftOf(id, { to: [] }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const big = { filename: "a.zip", contentType: "application/zip", bytes: new Uint8Array(26 * 1024 * 1024) };
    await expect(service.send(draftOf(id), [big])).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(smtp.logins).toHaveLength(0);
  });
});

describe("content", () => {
  test("a text attachment in another encoding is sent byte for byte, not mislabelled", async () => {
    const { service, id } = await connected();
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
    await service.send(draftOf(id), [{ filename: "a.csv", contentType: "text/csv", bytes: gbk }, { filename: "b.csv", contentType: "text/csv", bytes: new TextEncoder().encode("你好") }]);
    const raw = smtp.sent[0]!.raw;
    expect(raw).toContain("Content-Type: application/octet-stream; name=a.csv");
    expect(raw).toMatch(/Content-Type: text\/csv; charset=utf-8;\s+name=b\.csv/u);
    expect(raw).toContain(Buffer.from(gbk).toString("base64"));
  });

  test("a reply threads, quotes the original safely and marks it answered", async () => {
    server.inbox.push({ uid: 1, subject: "询价", messageId: "<ask@x>", references: ["<root@x>"], html: '<html><head><style>div{color:red}</style></head><body><p onclick="x()">原文</p></body></html>' });
    const { service, id } = await connected();
    const source = service.messages({}).messages[0]!;
    await service.send(draftOf(id, { source: { id: source.id, kind: "reply" }, quote: true }));
    await service.settled();
    const raw = smtp.sent[0]!.raw;
    expect(raw).toContain("In-Reply-To: <ask@x>");
    expect(raw).toMatch(/References: <root@x>\s+<ask@x>/u);
    const html = part(raw, "text/html");
    expect(html).toContain("您好");
    expect(html).toContain("发件人：张三 &lt;zhang@example.com&gt;");
    expect(html).toContain("原文");
    expect(html).not.toMatch(/onclick|<style|<body|<html/iu);
    expect(server.inbox[0]!.answered).toBe(true);
    expect(service.messages({}).messages[0]!.answered).toBe(true);
  });

  test("a forward carries the original attachments and does not thread", async () => {
    server.inbox.push({ uid: 1, subject: "合同", text: "见附件", messageId: "<c@x>", attachment: { filename: "合同.pdf", body: "PDFDATA" } });
    const { service, id } = await connected();
    const source = service.messages({}).messages[0]!;
    await service.send(draftOf(id, { source: { id: source.id, kind: "forward" }, quote: true, keep: [{ id: source.id, part: "3" }] }));
    const raw = smtp.sent[0]!.raw;
    expect(raw).toContain(Buffer.from("PDFDATA").toString("base64"));
    expect(raw).not.toContain("In-Reply-To");
    await service.settled();
    expect(server.inbox[0]!.answered).not.toBe(true);
  });

  test("pasted pictures become embedded images, and scripts never leave", async () => {
    const { service, id } = await connected();
    const image = `<img src="data:image/png;base64,${PNG}">`;
    await service.send(draftOf(id, { html: `<div>图${image}${image}<script>alert(1)</script></div>` }));
    const raw = smtp.sent[0]!.raw;
    const html = part(raw, "text/html");
    expect(html).not.toMatch(/data:|script/u);
    const cid = /cid:([^"]+)/u.exec(html)![1]!;
    expect(raw.toLowerCase().split(`content-id: <${cid}>`.toLowerCase())).toHaveLength(2);
  });

  test("a vanished original only blocks sending when it is to be quoted", async () => {
    const { service, id } = await connected();
    const source = { id: 999, kind: "reply" as const };
    await expect(service.send(draftOf(id, { source, quote: true }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await service.send(draftOf(id, { source, quote: false }));
    expect(smtp.sent).toHaveLength(1);
  });

  test("line breaks in names and subjects cannot add headers", async () => {
    const { service, id } = await connected();
    await service.send(draftOf(id, { subject: "a\r\nBcc: x@evil.com", to: [{ name: "b\r\nX-Evil: 1", address: "li@example.com" }] }));
    expect(smtp.sent[0]!.raw).not.toMatch(/^(?:Bcc|X-Evil):/imu);
  });
});

describe("drafts", () => {
  test("saving again replaces the old draft, and sending removes it", async () => {
    const { service, id } = await connected();
    const first = await service.saveDraft(draftOf(id, { to: [] }));
    expect(first.draftId).not.toBeNull();
    const second = await service.saveDraft(draftOf(id, { draftId: first.draftId, html: "<div><b>改过</b></div>" }));
    expect(server.boxes.get("Drafts")).toHaveLength(1);
    expect(await service.draft(second.draftId!)).toMatchObject({ html: "<div><b>改过</b></div>", source: null, quote: false });
    await service.send(draftOf(id, { draftId: second.draftId }));
    await service.settled();
    expect(server.boxes.get("Drafts")).toHaveLength(0);
  });

  test("a failed save leaves the old draft alone", async () => {
    const { service, id } = await connected();
    const { draftId } = await service.saveDraft(draftOf(id));
    server.beforeAppend = async () => {
      throw new Error("over quota");
    };
    await expect(service.saveDraft(draftOf(id, { draftId }))).rejects.toMatchObject({ code: "MAIL_REJECTED" });
    expect(server.boxes.get("Drafts")).toHaveLength(1);
  });

  test("a reply draft remembers its original; without it the stored text is used", async () => {
    server.inbox.push({ uid: 1, subject: "询价", text: "原文" });
    const { service, id } = await connected();
    const source = { id: service.messages({}).messages[0]!.id, kind: "reply" as const };
    const { draftId } = await service.saveDraft(draftOf(id, { source, quote: true }));
    expect(await service.draft(draftId!)).toMatchObject({ html: "<div>您好</div>", source, quote: true });
    server.inbox.length = 0;
    await service.sync({ accountId: id });
    expect(await service.draft(draftId!)).toMatchObject({ html: "<div>正文</div>", source: null, quote: false });
  });

  test("a draft too long to read in full is not opened for editing", async () => {
    server.boxes.get("Drafts")!.push({ uid: 1, subject: "别处写的长稿", text: "长".repeat(2_000_000) });
    const { service, id } = await connected();
    await service.sync({ accountId: id, folder: "Drafts" });
    const draft = service.messages({ accountId: id, folder: "Drafts" }).messages[0]!;
    await expect(service.draft(draft.id)).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("太长") });
  });

  test("a draft changed elsewhere under the same Message-ID shows the new text", async () => {
    const { service, id } = await connected();
    const { draftId } = await service.saveDraft(draftOf(id, { html: "<div>旧内容</div>" }));
    const box = server.boxes.get("Drafts")!;
    const old = box.pop()!;
    box.push({ ...old, uid: old.uid + 1, text: "别处改过" });
    await service.sync({ accountId: id, folder: "Drafts" });
    const now = service.messages({ accountId: id, folder: "Drafts" }).messages[0]!;
    expect(now.id).not.toBe(draftId);
    expect((await service.draft(now.id)).html).toBe("<div>别处改过</div>");
  });

  test("a draft already gone from the server is not reopened from the cache", async () => {
    const { service, id } = await connected();
    const { draftId } = await service.saveDraft(draftOf(id, { bcc: [{ name: "", address: "boss@example.com" }] }));
    await service.draft(draftId!);
    server.boxes.get("Drafts")!.length = 0;
    await expect(service.draft(draftId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a rebuilt folder never loses the message that took over the old number", async () => {
    const { service, id } = await connected();
    const { draftId } = await service.saveDraft(draftOf(id));
    server.boxes.set("Drafts", [{ uid: 1, subject: "另一封草稿", messageId: "<other@x>" }]);
    server.uidValidity = "rebuilt";
    await service.sync({ accountId: id, folder: "Drafts" });
    await service.send(draftOf(id, { draftId }));
    await service.settled();
    expect(server.boxes.get("Drafts")).toHaveLength(1);
  });

  test("ordinary mail cannot be opened or removed as a draft", async () => {
    server.inbox.push({ uid: 1, subject: "正经邮件", text: "x" });
    const { service, id } = await connected();
    const mailId = service.messages({}).messages[0]!.id;
    await expect(service.draft(mailId)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await service.send(draftOf(id, { draftId: mailId }));
    await service.settled();
    expect(server.inbox).toHaveLength(1);
  });
});

test("the sending server is only guessed within the same domain, and can be reset", async () => {
  expect(defaultSmtpHost("imap.163.com")).toBe("smtp.163.com");
  expect(defaultSmtpHost("imaphz.qiye.163.com")).toBe("smtphz.qiye.163.com");
  expect(defaultSmtpHost("imap-company.example")).toBe("imap-company.example");
  expect(defaultSmtpHost("imap.com")).toBe("imap.com");
  const { service, id } = await connected();
  expect(await service.updateAccount({ id, smtpHost: "mail.example.com", smtpPort: 587 })).toMatchObject({ smtpHost: "mail.example.com", smtpPort: 587 });
  expect(await service.updateAccount({ id, label: "x" })).toMatchObject({ smtpHost: "mail.example.com", smtpPort: 587 });
  expect(await service.updateAccount({ id, smtpHost: "", smtpPort: null })).toMatchObject({ smtpHost: "smtp.163.com", smtpPort: 465 });
});

test("contacts are matched by name or address, without duplicates", async () => {
  server.fill(3);
  const { service } = await connected();
  expect(service.contacts("张")).toEqual([{ name: "张三", address: "zhang@example.com" }]);
  expect(service.contacts("ZHANG@")).toHaveLength(1);
  expect(service.contacts("%")).toEqual([]);
});

test("unsent text survives a restart", async () => {
  const { service } = await connected();
  service.setUnsent('{"subject":"写到一半"}');
  await service.close();
  const next = new MailService({ dataDir: dir, platform: "linux", connect: server.connect });
  opened.push(next);
  expect(next.unsent()).toBe('{"subject":"写到一半"}');
  next.setUnsent(null);
  expect(next.unsent()).toBeNull();
});

test("a mailbox saved by the first version gets the sending settings", async () => {
  const db = new Database(join(dir, "mail.sqlite"));
  db.exec("CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL, label TEXT NOT NULL, provider TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL, created_ms INTEGER NOT NULL, last_sync_at TEXT)");
  db.exec("INSERT INTO accounts VALUES ('a', 'me@126.com', '旧邮箱', 'netease', 'imap.126.com', 993, 'me@126.com', 1, NULL)");
  db.close();
  const service = new MailService({ dataDir: dir, platform: "linux", connect: server.connect });
  opened.push(service);
  expect(service.overview().accounts[0]).toMatchObject({ smtpHost: "smtp.126.com", smtpPort: 465, senderName: "" });
});
