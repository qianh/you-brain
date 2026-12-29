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
