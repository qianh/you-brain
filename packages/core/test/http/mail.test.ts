import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { MemoryKeychain } from "../../src/auth/secret-store.js";
import type { HttpDeps } from "../../src/http/deps.js";
import { startDaemonHttp, type DaemonHttpServer } from "../../src/http/server.js";
import { MailService } from "../../src/mail/service.js";
import { FakeServer } from "../mail/fake-imap.js";
import { FakeSmtp } from "../mail/fake-smtp.js";

const dir = mkdtempSync(join(tmpdir(), "yb-mail-http-"));
const imap = new FakeServer();
const smtp = new FakeSmtp();
const chain = new MemoryKeychain();
const mail = new MailService({
  dataDir: dir,
  platform: "linux",
  connect: imap.connect,
  connectSmtp: smtp.connect,
  sentWaitsMs: [0],
  secrets: (id) => chain.store("mail", id),
  downloadsDir: join(dir, "Downloads"),
});
let server: DaemonHttpServer;

beforeAll(async () => {
  imap.fill(3);
  imap.boxes.set("Sent", []);
  imap.boxes.set("Drafts", []);
  imap.inbox.push({ uid: 4, subject: "报价", text: "您好", attachment: { filename: "报价.pdf", body: "DATA" } });
  server = await startDaemonHttp({ dataDir: dir, deps: { mail } as unknown as HttpDeps });
});

afterAll(async () => {
  await server.stop();
  await mail.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, token = server.token) {
  const response = await fetch(server.baseUrl + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as any };
}

test("the whole read-only flow works over HTTP", async () => {
  const rejected = await call("POST", "/api/mail/accounts", { email: "me@163.com", password: "top-secret-wrong" });
  expect(rejected).toMatchObject({ status: 422, body: { error: { code: "MAIL_AUTH" } } });
  expect(JSON.stringify(rejected.body)).not.toContain("top-secret-wrong");

  const added = await call("POST", "/api/mail/accounts", { email: "me@163.com", password: "right-code" });
  expect(added.status).toBe(200);
  await mail.settled();
  const overview = await call("GET", "/api/mail");
  expect(overview.body.accounts).toMatchObject([{ email: "me@163.com", unread: 1 }]);
  expect(JSON.stringify([added.body, overview.body])).not.toContain("right-code");

  const list = await call("GET", "/api/mail/messages?limit=2");
  expect(list.body.messages).toHaveLength(2);
  const next = await call("GET", `/api/mail/messages?limit=2&cursor=${encodeURIComponent(list.body.cursor)}`);
  expect(next.body.messages).toHaveLength(2);
  expect(next.body.cursor).toBeNull();

  const { id } = list.body.messages[0];
  const detail = await call("GET", `/api/mail/message?id=${id}`);
  expect(detail.body).toMatchObject({ subject: "报价", text: "您好", seen: false });
  expect((await call("POST", "/api/actions/mail-flag", { ids: [id], seen: true })).status).toBe(200);
  expect(imap.inbox[3]?.seen).toBe(true);
  expect((await call("POST", "/api/actions/mail-save-attachment", { id, part: "3" })).body.filename).toBe("报价.pdf");
  expect((await call("GET", `/api/mail/search?q=${encodeURIComponent("报价")}&remote=1`)).body.messages).toHaveLength(1);
  expect((await call("POST", "/api/actions/mail-sync", {})).body.accounts).toHaveLength(1);
  expect((await call("POST", "/api/actions/mail-read-all", {})).body).toEqual({ count: 0 });
  expect((await call("POST", "/api/actions/mail-older", {})).body).toEqual({ ok: true });
  expect((await call("GET", "/api/mail/notices")).body).toMatchObject({ latest: 0, notices: [] });
  const pushedNotice = mail.pushNotice({
    id,
    accountId: added.body.id,
    accountLabel: "me@163.com",
    sender: "张三",
    subject: "报价",
    category: "work",
    summary: "张三请你确认报价",
    title: "📧 张三",
    body: "张三请你确认报价\nme@163.com · 报价",
  });
  expect((await call("POST", "/api/mail/notices/dismiss", { seq: pushedNotice.seq })).body).toEqual({ ok: true });
  expect((await call("GET", "/api/mail/notices")).body.notices[0]?.status).toBe("closed");
  expect((await call("PUT", "/api/mail/accounts", { id: added.body.id, label: "工作" })).body.label).toBe("工作");
  expect((await call("DELETE", "/api/mail/accounts", { id: added.body.id })).status).toBe(200);
  expect((await call("GET", "/api/mail")).body).toEqual({ accounts: [] });
});

test("rejects bad input, unknown messages and missing tokens", async () => {
  expect((await call("GET", "/api/mail/message?id=999")).status).toBe(404);
  expect((await call("GET", "/api/mail/message?id=x")).status).toBe(400);
  expect((await call("GET", "/api/mail/search?q=")).status).toBe(400);
  expect((await call("POST", "/api/mail/accounts", { email: "a@b.cn", password: "x", host: "bad host/" })).status).toBe(400);
  expect((await call("POST", "/api/actions/mail-save-attachment", { id: 1, part: "../1" })).status).toBe(400);
  expect((await call("POST", "/api/mail/notices/dismiss", { seq: 0 })).status).toBe(400);
  expect((await call("GET", "/api/mail/accounts")).status).toBe(405);
  expect((await call("GET", "/api/mail", undefined, "nope")).status).toBe(401);
});

test("writing mail works over HTTP", async () => {
  const accountId = (await call("GET", "/api/mail")).body.accounts[0]?.id ?? (await call("POST", "/api/mail/accounts", { email: "me@163.com", password: "right-code" })).body.id;
  const post = async (path: string, fields: Record<string, unknown>, file?: File) => {
    const form = new FormData();
    form.set("mail", JSON.stringify({ sendId: crypto.randomUUID(), accountId, to: [{ name: "", address: "li@example.com" }], cc: [], bcc: [], subject: "报价", html: "<p>您好</p>", source: null, quote: false, draftId: null, keep: [], ...fields }));
    if (file) form.append("files", file);
    const response = await fetch(server.baseUrl + path, { method: "POST", headers: { authorization: `Bearer ${server.token}` }, body: form });
    return { status: response.status, body: (await response.json()) as any };
  };
  expect(await post("/api/actions/mail-send", {}, new File(["DATA"], "报价.pdf", { type: "application/pdf" }))).toEqual({ status: 200, body: { rejected: [] } });
  expect(smtp.sent[0]!.raw).toContain(Buffer.from("DATA").toString("base64"));
  expect(await post("/api/actions/mail-send", { to: [{ name: "", address: "not-an-address" }] })).toMatchObject({ status: 400, body: { error: { code: "INVALID_INPUT" } } });
  const saved = await post("/api/actions/mail-draft", { to: [] });
  expect(saved.status).toBe(200);
  expect((await call("GET", `/api/mail/draft?id=${saved.body.draftId}`)).body).toMatchObject({ html: "<p>您好</p>" });
  expect((await call("GET", "/api/mail/contacts?q=zhang")).body.contacts).toHaveLength(1);
  await call("PUT", "/api/mail/unsent", { draft: "写到一半" });
  expect((await call("GET", "/api/mail/unsent")).body).toEqual({ draft: "写到一半" });
  expect((await fetch(`${server.baseUrl}/api/actions/mail-send`, { method: "POST" })).status).toBe(401);
  await mail.settled();
});
