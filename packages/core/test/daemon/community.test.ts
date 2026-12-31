import { MemoryDrive } from "../../src/drive/memory-drive.js";
import { startDaemonHttp } from "../../src/http/server.js";
import type { HttpDeps } from "../../src/http/deps.js";

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type Alert, Community } from "../../src/community/service.js";
import { Backoff, parseAIHot, type Story } from "../../src/community/sources.js";

test("AIHOT accepts official item URLs and preserves CDATA as text", () => {
  const rss =
    "<item><title><![CDATA[AI &amp; 新品]]></title><link>https://aihot.news/items/123</link><description><![CDATA[<b>速读</b>]]></description><pubDate>Mon, 28 Dec 2026 23:56:00 GMT</pubDate></item>";
  expect(parseAIHot(rss)[0]).toMatchObject({ title: "AI & 新品", excerpt: "速读" });
  expect(parseAIHot(rss.replace("aihot.news", "other.invalid"))).toEqual([]);
});

test("one throttled feed does not block other sources or repeat during Retry-After", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ub-community-"));
  let now = Date.now(), limited = 0, live = 0;
  const master = new Community({
    dir,
    now: () => now,
    account: () => "test",
    main: () => true,
    model: () => null,
    profile: async () => "",
    send: async () => {},
    remote: async () => null,
    sources: () => ({
      limited: async () => {
        limited++;
        throw new Backoff(600000);
      },
      live: async () => {
        live++;
        return [{
          id: "v",
          title: "test",
          excerpt: "",
          source: "V2EX",
          url: "https://www.v2ex.com/t/1",
          score: 10,
          heat: "",
          at: now,
        }];
      },
    }),
  });
  try {
    await master.tick();
    now += 180001;
    await master.tick();
    expect(live).toBe(2);
    expect(limited).toBe(1);
    expect(master.board().status).toContain("limited");
    expect(master.board().status).toContain("模型");
  } finally {
    await master.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("VPS combines sources, retries failed analysis and delivery, syncs read and batches interests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ub-community-"));
  let time = Date.now(), fail = true, disconnected = true, account = "fake", calls = 0;
  const sent: Alert[] = [];
  const rows: Story[] = ["a", "b", "c", "d"].map((id) => ({
    id,
    title: id,
    excerpt: "",
    source: id === "b" ? "AIHOT" : "V2EX",
    url: id === "b" ? "https://aihot.news/items/b" : "https://www.v2ex.com/t/" + id,
    score: 10,
    heat: "",
    at: time,
  }));
  let prompt = "";
  const model = {
    complete: async ({ user }: { user: string }) => {
      prompt = user;
      calls++;
      if (fail) throw new Error("retry");
      return JSON.stringify({
        results: rows.map((x) => ({
          id: x.id,
          title: x.title,
          summary: "摘要",
          reason: "推荐理由",
          level: ["c", "d"].includes(x.id) ? "interest" : "urgent",
          sameAs: x.id === "b" ? "a" : "",
          significant: false,
        })),
      });
    },
  };
  const options = {
    dir,
    now: () => time,
    account: () => account,
    main: () => true,
    model: () => model,
    profile: async () => "private-profile-example",
    send: async (a: Alert) => {
      if (disconnected) throw new Error("offline");
      sent.push(a);
    },
    sources: () => ({ example: async () => rows }),
    remote: async () => null,
  };
  let network = true;
  let server = new Community(options);
  const desktop = new Community({
    ...options,
    dir: join(dir, "client"),
    main: () => false,
    remote: async (input) => {
      if (!network) throw new Error("offline");
      return structuredClone(await server.sync(input));
    },
  });
  try {
    await Promise.all([server.tick(), server.tick()]);
    expect(calls).toBe(1);
    expect(prompt).not.toContain("private-profile-example");
    expect(server.board().items).toHaveLength(0);
    fail = false;
    time += 180001;
    await server.tick();
    expect(server.board().items).toHaveLength(3);
    expect(server.board().items.find((x) => x.id === "a")?.links).toHaveLength(2);
    expect(server.board().alerts).toHaveLength(1);
    expect(sent.length).toBe(0);
    await server.stop();
    server = new Community(options);
    time += 180001;
    disconnected = false;
    await server.tick();
    await server.tick();
    expect(sent.length).toBe(1);
    await desktop.tick();
    expect(desktop.board().alerts).toHaveLength(1);
    // 旧版桌面壳仍会轮询提醒，不能弹出社区内容或消费手机的未读提醒。
    const http = await startDaemonHttp({ dataDir: join(dir, "client"), deps: { community: desktop } as unknown as HttpDeps });
    try {
      const get = (path: string) => fetch(http.baseUrl + path, { headers: { authorization: "Bearer " + http.token } });
      const alerts = await get("/api/community/alerts");
      expect(alerts.status).toBe(200);
      expect(await alerts.json()).toEqual([]);
      const board = await get("/api/community");
      expect(await board.json()).toMatchObject({ items: desktop.board().items });
      expect(desktop.board().items.find(x => x.id === "a")?.read).toBe(false);
      expect(await server.sync({ read: [], mobile: true, account: sent[0]!.account })).toEqual({ active: sent[0]!.keys });
    } finally {
      await http.stop();
    }
    network = false;
    await desktop.read([sent[0]!.id]);
    await desktop.tick();
    expect(server.board().alerts).toHaveLength(1);
    expect(desktop.board().alerts).toEqual([]);
    network = true;
    await desktop.tick();
    expect(server.board().alerts).toEqual([]);
    expect(server.board().items.find((x) => x.id === "a")?.read).toBe(true);
    time += 1800001;
    await server.tick();
    expect(sent.length).toBe(2);
    expect(calls).toBe(2);
    await expect(server.sync({ read: [sent[1]!.id], account: "another" })).rejects.toThrow();
    expect(server.board().alerts).toHaveLength(1);
    await expect(server.sync({ read: [sent[1]!.id], mobile: true })).rejects.toThrow();
    const digest = structuredClone(sent[1]!);
    expect(digest.entries.length).toBe(2);
    await server.sync({ read: [digest.entries[0]!.key], mobile: true, account: digest.account });
    expect(server.board().alerts[0]?.link).toBe(digest.entries[1]!.url);
    expect(server.board().alerts[0]?.keys).toEqual([digest.entries[1]!.key]);
    await server.sync({ read: [digest.entries[1]!.key], mobile: true, account: digest.account });
    await desktop.tick();
    expect(desktop.board().items.every((x) => x.read)).toBe(true);
    account = "new";
    expect(desktop.board().items).toEqual([]);
  } finally {
    await desktop.stop();
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("收藏保留快照，上传失败后重启重试，重复收藏不覆盖，取消保留云端副本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ub-favorite-"));
  const drive = new MemoryDrive();
  let now = Date.now(), account = "one", offline = true;
  const key = "a".repeat(24);
  const url = "https://www.v2ex.com/t/demo";
  const story = {
    key, source: "V2EX", id: "fixture", url, title: "文章 / 测试", heat: "1", level: "normal", at: now,
    score: 1, read: false, links: [{ source: "V2EX", url }], excerpt: "摘要内容", reason: "推荐理由内容",
  };
  const original = drive.create.bind(drive);
  drive.create = async input => {
    if (offline) throw new Error("offline");
    return original(input);
  };
  let items = [story];
  const options = {
    dir, now: () => now, account: () => account, main: () => false, model: () => null, drive: () => drive,
    profile: async () => "", send: async () => {}, remote: async () => ({
      items, revision: "rev", status: "", updated: now, alerts: [],
    }),
  };
  let client = new Community(options);
  const server = await startDaemonHttp({ dataDir: dir, deps: { community: client } as unknown as HttpDeps });
  const post = (body: object) => fetch(server.baseUrl + "/api/community/favorite", {
    method: "POST", headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  async function until(check: () => boolean) {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
    expect(check()).toBe(true);
  }
  try {
    await client.tick();
    expect((await post({ key: "b".repeat(24), saved: true })).status).toBe(409);
    expect((await post({ key, saved: true, url: "https://invalid.example" })).status).toBe(400);
    expect((await post({ key, saved: true })).status).toBe(200);
    await until(() => !!client.board().favorites?.[0]?.retryAt);
    expect(client.board().items[0]?.read).toBe(false);
    items = [];
    await client.tick();
    expect(client.board().items).toHaveLength(0);
    expect(client.board().favorites?.[0]?.item.title).toBe(story.title);
    await client.stop();
    client = new Community(options);
    account = "two";
    offline = false;
    now += 120000;
    await client.tick();
    expect(client.board().favorites).toEqual([]);
    expect(await drive.list({ prefix: "community/favorites/" })).toHaveLength(0);
    account = "one";
    await client.tick();
    await until(() => !!client.board().favorites?.[0]?.fileId);
    const file = await drive.read(client.board().favorites![0]!.fileId);
    expect(file.path.split("/")).toHaveLength(3);
    expect(file.mimeType).toBe("text/markdown");
    for (const fragment of [story.title, story.url, story.excerpt, story.reason]) expect(file.bytes.toString()).toContain(fragment);
    await drive.update(file.id, "用户编辑");
    await client.favorite(key, false);
    expect(client.board().favorites).toEqual([]);
    items = [story];
    await client.tick();
    await Promise.all([client.favorite(key, true), client.favorite(key, true)]);
    await until(() => client.board().favorites?.[0]?.fileId === file.id);
    expect(client.board().favorites).toHaveLength(1);
    expect(await drive.list({ prefix: "community/favorites/" })).toHaveLength(1);
    expect((await drive.read(file.id)).bytes.toString()).toBe("用户编辑");
  } finally {
    await server.stop();
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("手机可直接分页查看社区，按来源筛选、收藏及标记已读，切换账号后拒绝旧操作", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ub-phone-community-"));
  const url = "https://www.v2ex.com/t/demo";
  let account = "demo";
  const items = Array.from({ length: 45 }, (_, i) => ({
    key: i.toString(16).padStart(24, "0"), id: String(i), title: "demo", source: "V2EX", url, at: i, heat: "",
    score: 100 - i, read: false, level: i ? "normal" : "urgent", excerpt: "summary", reason: "", links: [{ source: "V2EX", url }],
  }));
  const client = new Community({
    dir, account: () => account, main: () => false, model: () => null, profile: async () => "", send: async () => {},
    remote: async () => ({ items, revision: "1", updated: 1, status: "", alerts: [] }),
  });
  const request = (path: string, input: object) => client.phone("POST", "/community/" + path, Buffer.from(JSON.stringify(input)));
  const read = async (input: object) => (await request("page", { view: "latest", unread: false, ...input })).json() as Promise<{
    account: string; items: { key: string; saved: boolean; read: boolean }[]; next: string | null;
  }>;
  try {
    await client.tick();
    const page = await read({});
    expect(page.items).toHaveLength(40);
    expect(page.items[0]?.key).toBe(items[44]!.key);
    expect((await read({ after: page.next, account: page.account })).items).toHaveLength(5);
    expect((await read({ view: "hot" })).items[0]?.key).toBe(items[0]!.key);
    expect((await read({ source: "AIHOT" })).items).toHaveLength(0);
    expect((await read({ view: "recommended" })).items).toHaveLength(1);
    const input = { account: page.account, action: "save", key: items[0]!.key };
    expect((await request("action", { ...input, url })).status).toBe(400);
    expect((await request("action", input)).status).toBe(200);
    expect((await read({ view: "saved" })).items[0]?.saved).toBe(true);
    expect((await request("action", { ...input, action: "read" })).status).toBe(200);
    expect((await read({ view: "saved", unread: true })).items).toHaveLength(0);
    await client.tick();
    account = "another";
    await client.tick();
    expect((await request("action", input)).status).toBe(409);
    expect((await read({ view: "saved" })).items).toEqual([]);
  } finally {
    await client.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
