import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryKeychain } from "../../src/auth/secret-store.js";
import { MAIL_SHARED_FIELDS, MailService, type MailServiceOptions } from "../../src/mail/service.js";
import { FakeServer } from "./fake-imap.js";

const INPUT = { email: "me@163.com", password: "right-code" };

let dir: string;
let server: FakeServer;
let chain: MemoryKeychain;
let now: number;
let opened: MailService[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yb-mail-"));
  server = new FakeServer();
  chain = new MemoryKeychain();
  now = Date.UTC(2026, 11, 21);
  opened = [];
});

afterEach(async () => {
  for (const service of opened) await service.close();
  rmSync(dir, { recursive: true, force: true });
});

function create(options: Partial<MailServiceOptions> = {}): MailService {
  const service = new MailService({
    dataDir: dir,
    platform: "linux",
    connect: server.connect,
    secrets: (id) => chain.store("mail", id),
    proxy: async () => undefined,
    downloadsDir: join(dir, "Downloads"),
    nowMs: () => now,
    ...options,
  });
  opened.push(service);
  return service;
}

async function connected(options: Partial<MailServiceOptions> = {}): Promise<{ service: MailService; id: string }> {
  const service = create(options);
  const { id } = await service.addAccount(INPUT);
  await service.settled();
  return { service, id };
}

const subjects = (service: MailService, limit = 200): string[] => service.messages({ limit }).messages.map((item) => item.subject);

describe("accounts", () => {
  test("nothing is written or contacted before the first mailbox is added", async () => {
    const service = create();
    await service.poll();
    expect(service.overview()).toEqual({ accounts: [] });
    expect(service.messages({}).messages).toEqual([]);
    expect(service.notices().latest).toBe(0);
    expect(existsSync(join(dir, "mail.sqlite"))).toBe(false);
    expect(server.logins).toEqual([]);
  });

  test("a rejected login is not saved", async () => {
    const service = create();
    await expect(service.addAccount({ ...INPUT, password: "wrong" })).rejects.toMatchObject({ code: "MAIL_AUTH", status: 422 });
    expect(service.overview().accounts).toEqual([]);
  });

  test("picks the server by address and keeps the password out of the database", async () => {
    server.inbox.push({ uid: 1, subject: "你好" });
    const { service, id } = await connected();
    expect(server.logins[0]).toMatchObject({ host: "imap.163.com", port: 993, user: "me@163.com" });
    expect(service.overview().accounts[0]).toMatchObject({ state: "ok", unread: 1, provider: "netease" });
    expect(chain.get("mail", id)).toBe("right-code");
    const file = join(dir, "mail.sqlite");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const name of [file, `${file}-wal`]) if (existsSync(name)) expect(readFileSync(name).includes("right-code")).toBe(false);
    expect(JSON.stringify(service.overview())).not.toContain("right-code");
  });

  test("the same address cannot be added twice", async () => {
    const { service } = await connected();
    await expect(service.addAccount({ ...INPUT, email: "ME@163.com" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("Gmail app passwords may be pasted with their spaces", async () => {
    server.password = "abcdefghijklmnop";
    const service = create();
    await service.addAccount({ email: "me@gmail.com", password: "abcd efgh ijkl mnop" });
    expect(server.logins[0]?.password).toBe("abcdefghijklmnop");
  });

  test("Gmail tries the proxy first and falls back to a direct connection", async () => {
    const seen: Array<string | undefined> = [];
    const service = create({
      proxy: async () => "http://127.0.0.1:1082",
      connect: async (target, arrive) => {
        seen.push(target.proxy);
        if (target.proxy) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        return server.connect(target, arrive);
      },
    });
    await service.addAccount({ ...INPUT, email: "me@gmail.com" });
    expect(seen).toEqual(["http://127.0.0.1:1082", undefined]);
  });

  test("domestic mailboxes never use the proxy", async () => {
    await connected({ proxy: async () => "http://127.0.0.1:1082" });
    expect(server.logins.every((item) => item.proxy === undefined)).toBe(true);
  });

  test("removing a mailbox deletes its password and cached mail only", async () => {
    server.fill(3);
    const { service, id } = await connected();
    await service.removeAccount(id);
    expect(service.overview().accounts).toEqual([]);
    expect(service.messages({}).messages).toEqual([]);
    expect(chain.get("mail", id)).toBeNull();
    expect(server.inbox).toHaveLength(3);
  });

  test("two submissions of the same address add one mailbox", async () => {
    const service = create();
    const results = await Promise.allSettled([service.addAccount(INPUT), service.addAccount(INPUT)]);
    expect(results.map((item) => item.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(service.overview().accounts).toHaveLength(1);
  });

  test("removing during a sync leaves nothing behind", async () => {
    server.fill(30);
    const service = create();
    const { id } = await service.addAccount(INPUT);
    await service.removeAccount(id);
    await service.settled();
    expect(service.overview().accounts).toEqual([]);
    expect((await service.search("第")).messages).toEqual([]);
    expect(chain.get("mail", id)).toBeNull();
  });

  test("a wrong new password keeps the old one", async () => {
    const { service, id } = await connected();
    await expect(service.updateAccount({ id, password: "wrong" })).rejects.toMatchObject({ code: "MAIL_AUTH" });
    expect(chain.get("mail", id)).toBe("right-code");
    expect((await service.updateAccount({ id, label: "工作" })).label).toBe("工作");
  });
});

describe("sync", () => {
  test("shows the newest page first and walks back on request without gaps", async () => {
    server.fill(250);
    const { service } = await connected();
    expect(subjects(service)).toHaveLength(100);
    expect(subjects(service)[0]).toBe("第 250 封");
    expect(service.messages({ limit: 200 }).olderOnServer).toBe(true);
    await service.older({});
    await service.older({});
    const all: string[] = [];
    let cursor: string | null = null;
    do {
      const page = service.messages({ limit: 60, ...(cursor ? { cursor } : {}) });
      all.push(...page.messages.map((item) => item.subject));
      cursor = page.cursor;
    } while (cursor);
    expect(all).toEqual(Array.from({ length: 250 }, (_, index) => `第 ${250 - index} 封`));
    expect(service.messages({}).olderOnServer).toBe(false);
  });

  test("polling picks up new mail, flag changes and deletions", async () => {
    server.fill(5);
    const { service } = await connected();
    server.inbox.push({ uid: 6, subject: "新邮件" });
    server.inbox.splice(0, 1);
    server.inbox[0]!.seen = false;
    await service.poll();
    expect(subjects(service)).toEqual(["新邮件", "第 5 封", "第 4 封", "第 3 封", "第 2 封"]);
    expect(service.messages({ filter: "unread" }).messages.map((item) => item.subject)).toEqual(["新邮件", "第 2 封"]);
    expect(service.overview().accounts[0]?.unread).toBe(2);
  });

  test("an empty mailbox still receives its first mail", async () => {
    const { service } = await connected();
    server.inbox.push({ uid: 1, subject: "第一封" });
    await service.poll();
    expect(subjects(service)).toEqual(["第一封"]);
    expect(service.notices().latest).toBe(1);
  });

  test("a rebuilt folder drops the stale index", async () => {
    server.fill(3);
    const { service } = await connected();
    server.uidValidity = "2";
    server.boxes.set("INBOX", [{ uid: 1, subject: "重建后的邮件" }]);
    await service.poll();
    expect(subjects(service)).toEqual(["重建后的邮件"]);
  });

  test("quiet polls do not announce a change", async () => {
    server.fill(3);
    let changes = 0;
    const { service } = await connected({ onChange: () => (changes += 1) });
    changes = 0;
    await service.poll();
    await service.settled();
    expect(changes).toBe(0);
  });

  test("a server push triggers a sync", async () => {
    const { service } = await connected();
    server.inbox.push({ uid: 1, subject: "推送来的" });
    server.push();
    await service.settled();
    expect(subjects(service)).toEqual(["推送来的"]);
  });

  test("a rejected password stops automatic logins until the user acts", async () => {
    const { service, id } = await connected();
    server.password = "changed";
    server.dropConnections();
    await service.poll();
    expect(service.overview().accounts[0]?.state).toBe("auth");
    const attempts = server.logins.length;
    now += 60 * 60_000;
    await service.poll();
    expect(server.logins).toHaveLength(attempts);
    await service.updateAccount({ id, password: "changed" });
    await service.settled();
    expect(service.overview().accounts[0]).toMatchObject({ state: "ok", error: null });
  });

  test("network failures back off, and a manual refresh retries at once", async () => {
    const { service, id } = await connected();
    server.dropConnections();
    server.down = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    await service.poll();
    expect(service.overview().accounts[0]?.state).toBe("error");
    const attempts = server.logins.length;
    now += 30_000;
    await service.poll();
    expect(server.logins).toHaveLength(attempts);
    await expect(service.sync({ accountId: id })).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    server.down = null;
    await service.sync({ accountId: id });
    expect(service.overview().accounts[0]).toMatchObject({ state: "ok", error: null });
  });

  test("the index and mail survive a restart without the network", async () => {
    server.fill(3);
    const first = await connected();
    await first.service.close();
    server.down = Object.assign(new Error("offline"), { code: "ENOTFOUND" });
    const service = create();
    expect(subjects(service)).toHaveLength(3);
    expect((await service.message(service.messages({}).messages[0]!.id)).text).toBe("正文 3");
  });
});

describe("changing settings and stopping", () => {
  test("a sync still running for the old server cannot block or fail the new one", async () => {
    server.fill(2);
    const other = new FakeServer();
    other.inbox.push({ uid: 1, subject: "新信箱的邮件", text: "x" });
    const { service, id } = await connected({ connect: (target, arrive) => (target.host === "imap.new.cn" ? other : server).connect(target, arrive) });
    let release = (): void => undefined;
    server.beforeFlags = () => new Promise<void>((resolve) => (release = resolve));
    const stale = service.poll();
    await Bun.sleep(1);
    await service.updateAccount({ id, host: "imap.new.cn" });
    await service.settled();
    release();
    await stale;
    expect(subjects(service)).toEqual(["新信箱的邮件"]);
    expect(service.overview().accounts[0]).toMatchObject({ state: "ok", error: null, host: "imap.new.cn" });
    expect(server.openSessions).toBe(0);
  });

  test("a login that finishes after stopping is closed and not saved", async () => {
    let release = (): void => undefined;
    server.beforeConnect = () => new Promise<void>((resolve) => (release = resolve));
    const service = create();
    const adding = service.addAccount(INPUT);
    await Bun.sleep(1);
    await service.close();
    release();
    await expect(adding).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    expect(server.openSessions).toBe(0);
    expect(existsSync(join(dir, "mail.sqlite"))).toBe(false);
  });

  test("removing a mailbox withdraws its pending notices", async () => {
    const { service, id } = await connected();
    server.inbox.push({ uid: 1, subject: "报价" });
    await service.poll();
    expect(service.notices().notices).toHaveLength(1);
    await service.removeAccount(id);
    expect(service.notices().notices).toEqual([]);
  });
});

describe("sharing hooks", () => {
  test("only changes the user makes here are reported, with the config needed to mark a removal", async () => {
    const changes: unknown[] = [];
    const { service, id } = await connected({ onLocalChange: (change) => changes.push(change) });
    expect(changes).toEqual([{ kind: "saved", id, passwordChanged: true, fields: [...MAIL_SHARED_FIELDS], added: true }]);
    await service.updateAccount({ id, label: "工作" });
    expect(changes.at(-1)).toEqual({ kind: "saved", id, passwordChanged: false, fields: ["label"] });
    // 什么都没改不算一次改动。
    await service.updateAccount({ id, label: "工作" });
    expect(changes).toHaveLength(2);
    await service.removeAccount(id);
    expect(changes.at(-1)).toMatchObject({ kind: "removed", id, config: { id, email: "me@163.com", label: "工作" } });
    expect(service.overview().accounts).toEqual([]);
    expect(chain.get("mail", id)).toBeNull();
  });

  test("a mailbox imported from another device keeps its id, syncs, and is not reported back", async () => {
    const changes: unknown[] = [];
    server.inbox.push({ uid: 1, subject: "报价" });
    const service = create({ onLocalChange: (change) => changes.push(change) });
    const config = {
      id: "acct-from-mac",
      email: "me@163.com",
      label: "工作",
      provider: "netease" as const,
      host: "imap.163.com",
      port: 993,
      user: "me@163.com",
      smtpHost: null,
      smtpPort: null,
      senderName: "",
    };
    await service.importAccount(config, "right-code");
    await service.settled();
    expect(service.overview().accounts[0]).toMatchObject({ id: "acct-from-mac", label: "工作", state: "ok" });
    expect(subjects(service)).toEqual(["报价"]);
    expect(await service.secretOf("acct-from-mac")).toBe("right-code");
    await expect(service.importAccount({ ...config, id: "acct-other" }, "right-code")).rejects.toThrow("已经添加过");
    await service.applyShared({ ...config, label: "改名" }, null);
    expect(service.overview().accounts[0]?.label).toBe("改名");
    await service.forgetAccount("acct-from-mac");
    expect(service.overview().accounts).toEqual([]);
    expect(changes).toEqual([]);
  });

  test("adopting the earlier copy of the same mailbox keeps the local auth code and the earlier added time", async () => {
    const { service, id } = await connected();
    const kept = { ...service.accountConfigs()[0]!, id: "acct-earlier", label: "最早那份" };
    await service.adoptAccount(id, kept, Date.UTC(2026, 0, 1));
    expect(service.accountConfigs().map((item) => item.id)).toEqual(["acct-earlier"]);
    expect(await service.secretOf("acct-earlier")).toBe("right-code");
    expect(service.addedAtOf("acct-earlier")).toBe(Date.UTC(2026, 0, 1));
    expect(chain.get("mail", id)).toBeNull();
    await service.settled();
    expect(service.overview().accounts[0]).toMatchObject({ id: "acct-earlier", label: "最早那份", state: "ok" });
  });

  test("a wrong auth code from another device shows up as a login problem instead of being dropped", async () => {
    const service = create();
    await service.importAccount(
      { id: "acct-from-mac", email: "me@163.com", label: "me@163.com", provider: "netease", host: "imap.163.com", port: 993, user: "me@163.com", smtpHost: null, smtpPort: null, senderName: "" },
      "wrong",
    );
    await service.settled();
    expect(service.overview().accounts[0]).toMatchObject({ id: "acct-from-mac", state: "auth" });
    await service.applyShared(service.accountConfigs()[0]!, "right-code");
    await service.settled();
    expect(service.overview().accounts[0]?.state).toBe("ok");
  });
});

describe("notices", () => {
  test("only unread mail that arrives later is announced", async () => {
    server.fill(2);
    server.inbox.push({ uid: 3, subject: "添加前就在的未读" });
    const { service } = await connected();
    expect(service.notices().latest).toBe(0);
    server.inbox.push({ uid: 4, subject: "已在别处读过", seen: true }, { uid: 5, subject: "报价" });
    await service.poll();
    expect(service.notices().notices).toMatchObject([{ seq: 1, title: "张三 发来邮件", body: "报价", status: "open" }]);
    await service.poll();
    expect(service.notices().latest).toBe(1);
  });

  test("hands later unread inbox mail to onArrive by local id", async () => {
    const arrived: Array<{ id: number; accountLabel: string }> = [];
    server.inbox.push({ uid: 1, subject: "添加前就在的未读" });
    const { service } = await connected({ onArrive: (items) => arrived.push(...items) });
    expect(arrived).toEqual([]);
    server.inbox.push({ uid: 2, subject: "已在别处读过", seen: true }, { uid: 3, subject: "报价" });
    await service.poll();
    expect(arrived).toHaveLength(1);
    expect(arrived[0]?.accountLabel).toBe("me@163.com");
    const detail = await service.message(arrived[0]!.id);
    expect(detail.subject).toBe("报价");
    await service.poll();
    expect(arrived).toHaveLength(1);
  });

  test("mail saved before a failed flag check is still handed to onArrive", async () => {
    const arrived: Array<{ id: number; accountLabel: string }> = [];
    const { service } = await connected({ onArrive: (items) => arrived.push(...items) });
    server.inbox.push({ uid: 1, subject: "报价" });
    server.beforeFlags = async () => {
      throw new Error("连接断了");
    };
    await service.poll();
    expect(arrived).toHaveLength(1);
    server.beforeFlags = async () => undefined;
    now += 60 * 60_000;
    await service.poll();
    expect(arrived).toHaveLength(1);
  });

  test("background reads do not reconnect to a mailbox that is failing", async () => {
    const arrived: Array<{ id: number; accountLabel: string }> = [];
    // 新邮件一入库服务器就断掉：本地没有正文，邮箱进入退避。
    const { service } = await connected({
      onArrive: (items) => {
        arrived.push(...items);
        server.down = new Error("网络断了");
      },
    });
    server.inbox.push({ uid: 1, subject: "报价", text: "请确认" });
    await service.poll();
    await service.settled();
    server.down = null;
    const logins = server.logins.length;
    await expect(service.backgroundMessage(arrived[0]!.id)).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    expect(server.logins.length).toBe(logins);
    now += 60 * 60_000;
    expect((await service.backgroundMessage(arrived[0]!.id)).text).toBe("请确认");
  });

  test("a burst is merged into one notice", async () => {
    const { service } = await connected();
    for (let uid = 1; uid <= 8; uid += 1) server.inbox.push({ uid, subject: `s${uid}` });
    await service.poll();
    expect(service.notices().notices.map((item) => item.title)).toEqual(["me@163.com 收到 8 封新邮件"]);
  });

  test("when onArrive is wired, raw arrivals do not spam notices and pushNotice/dismissNotice/seen stay in sync", async () => {
    const arrived: Array<{ id: number; accountLabel: string }> = [];
    const { service } = await connected({ onArrive: (items) => arrived.push(...items) });
    const account = service.overview().accounts[0]!;
    server.inbox.push({ uid: 1, subject: "广告促销" }, { uid: 2, subject: "报价确认" });
    await service.poll();
    expect(arrived).toHaveLength(2);
    // 未经筛选不直接发桌面通知。
    expect(service.notices().notices).toEqual([]);

    const importantId = arrived[1]!.id;
    const pushed = service.pushNotice({
      id: importantId,
      accountId: account.id,
      accountLabel: account.label,
      sender: "张三",
      subject: "报价确认",
      category: "work",
      summary: "张三请你确认报价单",
      title: "📧 张三",
      body: "张三请你确认报价单\nme@163.com · 报价确认",
    });
    // 同一封未关闭邮件不重复推入。
    const duplicate = service.pushNotice({
      id: importantId,
      accountId: account.id,
      accountLabel: account.label,
      sender: "张三",
      subject: "报价确认",
      category: "work",
      summary: "张三请你确认报价单",
      title: "📧 张三",
      body: "张三请你确认报价单\nme@163.com · 报价确认",
    });
    expect(duplicate.seq).toBe(pushed.seq);
    expect(service.notices().notices).toMatchObject([{ seq: pushed.seq, mailId: importantId, status: "open", category: "work" }]);

    // 在别处或本地标为已读后，提醒自动关闭。
    await service.setFlags({ ids: [importantId], seen: true });
    expect(service.notices().notices[0]?.status).toBe("closed");

    // 对另一封邮件测试手动 dismissNotice。
    const otherId = arrived[0]!.id;
    const second = service.pushNotice({
      id: otherId,
      accountId: account.id,
      accountLabel: account.label,
      sender: "安全中心",
      subject: "异常登录",
      category: "security",
      summary: "检测到异地登录",
      title: "⚠️ 安全中心",
      body: "检测到异地登录\nme@163.com · 异常登录",
    });
    expect(service.dismissNotice(second.seq, otherId + 999)).toBe(false);
    expect(service.dismissNotice(second.seq, otherId)).toBe(true);
    expect(service.dismissNotice(second.seq)).toBe(false);
    expect(service.notices().notices.find((item) => item.seq === second.seq)?.status).toBe("closed");
  });

  test("triaged desktop notices survive restart, keep monotonic seq, and never lose open notices on failed seen rollback", async () => {
    const arrived: Array<{ id: number; accountLabel: string }> = [];
    const { service } = await connected({ onArrive: (items) => arrived.push(...items) });
    const account = service.overview().accounts[0]!;
    server.inbox.push({ uid: 1, subject: "重要合同" });
    await service.poll();
    const mailId = arrived[0]!.id;

    const first = service.pushNotice({
      id: mailId,
      accountId: account.id,
      accountLabel: account.label,
      sender: "王总",
      subject: "重要合同",
      category: "work",
      summary: "请尽快审批合同",
      title: "📧 王总",
      body: "请尽快审批合同\nme@163.com · 重要合同",
    });

    // 模拟标记已读期间 IMAP 失败：读取 notices() 不应因乐观更新而提前关闭，回滚后提醒仍保持 open。
    server.down = new Error("网络抖动");
    const flagPromise = service.setFlags({ ids: [mailId], seen: true });
    expect(service.notices().notices.find((item) => item.seq === first.seq)?.status).toBe("open");
    await expect(flagPromise).rejects.toThrow();
    expect(service.notices().notices.find((item) => item.seq === first.seq)?.status).toBe("open");
    server.down = null;

    // 重启 MailService 后，未处理的提醒仍在，且新 seq 单调递增。
    await service.close();
    const reopened = create({ onArrive: (items) => arrived.push(...items) });
    const restored = reopened.notices();
    expect(restored.notices).toMatchObject([{ seq: first.seq, mailId, status: "open", summary: "请尽快审批合同" }]);
    expect(restored.latest).toBeGreaterThanOrEqual(first.seq);
    const nextNotice = reopened.pushNotice({
      id: mailId + 1,
      accountId: account.id,
      accountLabel: account.label,
      sender: "安全中心",
      subject: "登录告警",
      category: "security",
      summary: "检测到新设备登录",
      title: "⚠️ 安全中心",
      body: "检测到新设备登录\nme@163.com · 登录告警",
    });
    expect(nextNotice.seq).toBeGreaterThan(first.seq);
    await reopened.close();
  });

  test("falls back to raw announcement when onArrive rejects instead of dropping mail silently", async () => {
    const { service } = await connected({
      onArrive: async () => {
        throw new Error("队列文件暂时不可写");
      },
    });
    server.inbox.push({ uid: 1, subject: "紧急通知" });
    await service.poll();
    expect(service.notices().notices).toMatchObject([{ title: "张三 发来邮件", body: "紧急通知", status: "open" }]);
  });
});

describe("reading", () => {
  test("cleans HTML, inlines referenced images and lists the rest as attachments", async () => {
    server.inbox.push({
      uid: 1,
      subject: "带图",
      html: '<p onclick="x()">您好<img src="cid:logo"></p><script>steal()</script><img src="https://t.example/p.gif">',
      images: [
        { cid: "logo", type: "image/png", body: "PNG" },
        { cid: "unused", type: "image/png", body: "OTHER" },
      ],
    });
    const { service } = await connected();
    const detail = await service.message(service.messages({}).messages[0]!.id);
    expect(detail.html).toContain(`data:image/png;base64,${Buffer.from("PNG").toString("base64")}`);
    expect(detail.html).not.toMatch(/script|onclick|steal/u);
    expect(detail.text).toBe("您好");
    expect(detail.remoteImages).toBe(true);
    expect(detail.attachments.map((item) => item.part)).toEqual(["11"]);
  });

  test("a body is downloaded once", async () => {
    server.fill(1);
    const { service } = await connected();
    const reads = server.bodyReads;
    const { id } = service.messages({}).messages[0]!;
    await service.message(id);
    await service.message(id);
    expect(server.bodyReads).toBe(reads);
    expect(service.messages({}).messages[0]?.snippet).toBe("正文 1");
  });

  test("opening does not mark as read by itself", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    const { service } = await connected();
    await service.message(service.messages({}).messages[0]!.id);
    expect(server.inbox[0]?.seen).not.toBe(true);
  });

  test("flags reach the server, and a failed change is rolled back", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    const { service } = await connected();
    const { id } = service.messages({}).messages[0]!;
    await service.setFlags({ ids: [id], seen: true, flagged: true });
    expect(server.inbox[0]).toMatchObject({ seen: true, flagged: true });
    expect(service.overview().accounts[0]?.unread).toBe(0);
    server.down = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    await expect(service.setFlags({ ids: [id], seen: false })).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    expect(service.messages({}).messages[0]?.seen).toBe(true);
    expect(service.overview().accounts[0]?.unread).toBe(0);
  });

  test("a sync that read the old flags cannot undo the change", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    const { service } = await connected();
    let release = (): void => undefined;
    server.beforeFlags = () => new Promise<void>((resolve) => (release = resolve));
    const polling = service.poll();
    await Bun.sleep(1);
    const marking = service.setFlags({ ids: [service.messages({}).messages[0]!.id], seen: true });
    release();
    await Promise.all([polling, marking]);
    expect(service.messages({}).messages[0]?.seen).toBe(true);
    expect(service.overview().accounts[0]?.unread).toBe(0);
  });

  test("the local change is announced without waiting for a busy connection", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    let changes = 0;
    const { service } = await connected({ onChange: () => (changes += 1) });
    let release = (): void => undefined;
    server.beforeFlags = () => new Promise<void>((resolve) => (release = resolve));
    const polling = service.poll();
    await Bun.sleep(1);
    changes = 0;
    const marking = service.setFlags({ ids: [service.messages({}).messages[0]!.id], seen: true });
    expect(service.overview().accounts[0]?.unread).toBe(0);
    expect(changes).toBe(1);
    release();
    await Promise.all([polling, marking]);
    expect(server.inbox[0]?.seen).toBe(true);
  });

  test("a rolled-back change is announced too", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    let changes = 0;
    const { service } = await connected({ onChange: () => (changes += 1) });
    changes = 0;
    server.down = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    await expect(service.setFlags({ ids: [service.messages({}).messages[0]!.id], seen: true })).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    expect(service.overview().accounts[0]?.unread).toBe(1);
    expect(changes).toBe(2);
  });

  test("a dropped connection is reopened transparently", async () => {
    server.inbox.push({ uid: 1, subject: "未读", text: "x" });
    const { service } = await connected();
    server.dropConnections();
    await service.setFlags({ ids: [service.messages({}).messages[0]!.id], seen: true });
    expect(server.inbox[0]?.seen).toBe(true);
  });
});

describe("mark all read", () => {
  test("covers old mail that is not loaded, but not mail that has not been listed yet", async () => {
    server.fill(250);
    for (const mail of server.inbox) mail.seen = false;
    const { service, id } = await connected();
    server.inbox.push({ uid: 251, subject: "刚到，还没进列表" });
    expect(await service.markAllRead({ accountId: id })).toBe(250);
    expect(server.inbox.filter((mail) => !mail.seen).map((mail) => mail.uid)).toEqual([251]);
    expect(service.messages({ filter: "unread" }).messages).toEqual([]);
    expect(service.overview().accounts[0]?.unread).toBe(1);
    await service.poll();
    expect(service.messages({ filter: "unread" }).messages.map((item) => item.subject)).toEqual(["刚到，还没进列表"]);
  });

  test("only touches the chosen folder", async () => {
    server.boxes.set("订阅邮件", [{ uid: 1, subject: "周刊" }]);
    server.inbox.push({ uid: 1, subject: "未读" });
    const { service, id } = await connected();
    await service.sync({ accountId: id, folder: "订阅邮件" });
    expect(await service.markAllRead({ accountId: id, folder: "订阅邮件" })).toBe(1);
    expect(server.inbox[0]?.seen).not.toBe(true);
    expect(service.overview().accounts[0]?.unread).toBe(1);
  });

  test("a later batch failing keeps what the server already accepted", async () => {
    server.fill(600);
    for (const mail of server.inbox) mail.seen = false;
    const { service, id } = await connected();
    let calls = 0;
    server.beforeStore = async () => {
      calls += 1;
      if (calls === 2) throw new Error("rejected");
    };
    await expect(service.markAllRead({ accountId: id })).rejects.toMatchObject({ code: "MAIL_REJECTED" });
    const left = server.inbox.filter((mail) => !mail.seen).length;
    expect(left).toBe(100);
    expect(service.overview().accounts[0]?.unread).toBe(left);
  });

  test("stops when the mailbox is removed halfway", async () => {
    server.fill(600);
    for (const mail of server.inbox) mail.seen = false;
    const { service, id } = await connected();
    let release = (): void => undefined;
    server.beforeStore = () => new Promise<void>((resolve) => (release = resolve));
    const marking = service.markAllRead({ accountId: id });
    await Bun.sleep(1);
    await service.removeAccount(id);
    server.beforeStore = async () => undefined;
    release();
    await expect(marking).rejects.toMatchObject({ code: "MAIL_UNREACHABLE" });
    expect(server.inbox.filter((mail) => !mail.seen)).toHaveLength(100);
  });

  test("wins over an earlier single change that is still finishing", async () => {
    server.inbox.push({ uid: 1, subject: "看过的", seen: true });
    const { service } = await connected();
    const messageId = service.messages({}).messages[0]!.id;
    await Promise.all([service.setFlags({ ids: [messageId], seen: false }), service.markAllRead({})]);
    expect(server.inbox[0]?.seen).toBe(true);
    expect(service.messages({}).messages[0]?.seen).toBe(true);
    expect(service.overview().accounts[0]?.unread).toBe(0);
  });

  test("a failure leaves the local state unchanged", async () => {
    server.inbox.push({ uid: 1, subject: "未读" });
    const { service } = await connected();
    server.beforeStore = async () => { throw new Error("rejected"); };
    await expect(service.markAllRead({})).rejects.toMatchObject({ code: "MAIL_REJECTED" });
    expect(service.messages({ filter: "unread" }).messages).toHaveLength(1);
  });
});

describe("attachments", () => {
  async function save(filename: string, before?: (downloads: string) => void) {
    server.inbox.push({ uid: 1, subject: "附件", text: "x", attachment: { filename, body: "DATA" } });
    const { service } = await connected();
    before?.(join(dir, "Downloads"));
    return { service, save: () => service.saveAttachment(service.messages({}).messages[0]!.id, "3") };
  }

  test("never overwrites an existing file", async () => {
    const { save: run } = await save("报价.pdf");
    expect((await run()).filename).toBe("报价.pdf");
    writeFileSync(join(dir, "Downloads", "报价.pdf"), "用户改过");
    const second = await run();
    expect(second.filename).toBe("报价 (1).pdf");
    expect(readFileSync(second.path, "utf8")).toBe("DATA");
    expect(readFileSync(join(dir, "Downloads", "报价.pdf"), "utf8")).toBe("用户改过");
  });

  test("a hostile name cannot leave the downloads folder or hide its extension", async () => {
    const { save: run } = await save("../../.ssh/evil\u202Efdp.exe");
    const saved = await run();
    expect(saved.path).toBe(join(dir, "Downloads", saved.filename));
    expect(saved.filename).not.toMatch(/[/\\\u202e]/u);
    expect(saved.filename.startsWith(".")).toBe(false);
    expect(saved.filename.endsWith("fdp.exe")).toBe(true);
  });

  test("does not write through a planted symlink", async () => {
    const outside = join(dir, "outside.txt");
    const { save: run } = await save("a.pdf");
    await run();
    rmSync(join(dir, "Downloads", "a.pdf"));
    symlinkSync(outside, join(dir, "Downloads", "a.pdf"));
    expect((await run()).filename).toBe("a (1).pdf");
    expect(existsSync(outside)).toBe(false);
  });

  test("unknown parts are refused", async () => {
    const { service } = await save("a.pdf");
    await expect(service.saveAttachment(service.messages({}).messages[0]!.id, "9")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("search", () => {
  test("two Chinese characters match locally, wildcards are literal", async () => {
    server.inbox.push({ uid: 1, subject: "季度报价单", text: "a" }, { uid: 2, subject: "折扣 100%", text: "b" }, { uid: 3, subject: "其他", text: "c" });
    const { service } = await connected();
    expect((await service.search("报价")).messages.map((item) => item.subject)).toEqual(["季度报价单"]);
    expect((await service.search("%")).messages.map((item) => item.subject)).toEqual(["折扣 100%"]);
  });

  test("server results are merged but do not punch holes in the list", async () => {
    server.fill(250);
    server.inbox[4]!.subject = "很久以前的合同";
    const { service } = await connected();
    expect((await service.search("合同")).messages).toEqual([]);
    expect((await service.search("合同", { remote: true })).messages.map((item) => item.subject)).toEqual(["很久以前的合同"]);
    expect(subjects(service)).not.toContain("很久以前的合同");
    expect(subjects(service)).toHaveLength(100);
    server.inbox.push({ uid: 251, subject: "新的" });
    await service.poll();
    expect(subjects(service)).toHaveLength(101);
  });

  test("a server hit newer than the last sync does not make the sync skip mail", async () => {
    server.fill(3);
    const { service } = await connected();
    server.inbox.push({ uid: 4, subject: "先到的" }, { uid: 5, subject: "后到的合同" });
    await service.search("合同", { remote: true });
    await service.poll();
    expect(subjects(service).slice(0, 2)).toEqual(["后到的合同", "先到的"]);
  });

  test("a mailbox that fails on the server still returns local hits", async () => {
    server.inbox.push({ uid: 1, subject: "报价", text: "a" });
    const { service, id } = await connected();
    server.down = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    const found = await service.search("报价", { remote: true });
    expect(found.messages).toHaveLength(1);
    expect(found.failed).toMatchObject([{ accountId: id }]);
  });
});
