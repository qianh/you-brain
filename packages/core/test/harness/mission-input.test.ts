import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleApi, type ApiContext } from "../../src/http/handlers.js";
import { phoneMission } from "../../src/harness/phone.js";
import { MissionHarness } from "../../src/harness/service.js";
import { type Mission, MissionStartSchema } from "../../src/harness/types.js";
import type { LlmBackend } from "../../src/llm/types.js";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const file = (size: number, name = "笔记.txt") => ({ size, name, mime: "text/plain", id: crypto.randomUUID() });
const chunk = (content: string, offset = 0) => ({ offset, data: Buffer.from(content).toString("base64") });

function setup(...steps: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "mission-attachments-"));
  const project = join(dir, "demo");
  mkdirSync(project);
  let owner = "a";
  let clock = Date.now();
  const calls: { user: string; images?: { bytes: Buffer }[] }[] = [];
  const backend = {
    descriptor: { provider: "openai", baseUrl: "https://demo.invalid", model: "test" },
    complete: async (input: typeof calls[number]) => {
      calls.push(input);
      return JSON.stringify({ step: (await steps.shift()) ?? { tool: "finish", answer: "样例回复" } });
    },
  } as unknown as LlmBackend;
  const create = () => new MissionHarness({
    now: () => clock,
    scheduledPhone: async () => ({ deviceId: "android-a", name: "测试", publicKey: "a" }),
    dataDir: dir, owner: () => owner, projects: async () => [{ id: "demo", name: "Demo", cwd: project }], backend: async () => backend });
  let host = create();
  cleanup.push(() => { host.stop(); rmSync(dir, { recursive: true, force: true }); });
  return {
    calls, project,
    advance(ms: number) { clock += ms; },
    get host() { return host; },
    account(key: string) { owner = key; },
    restart() { host.stop(); host = create(); },
    async web(route: string, body?: unknown) {
      const url = new URL("http://localhost/api/missions" + route);
      const response = await handleApi(new Request(url.href, body ? { method: "POST", body: JSON.stringify(body) } : {}), url,
        { deps: { missions: host } } as unknown as ApiContext);
      expect(response.status).toBe(200);
      return response.json();
    },
    phone(route: string, body?: unknown, key = "a") {
      return phoneMission(host, { name: "测试", deviceId: "android-" + key, publicKey: key }, () => true,
        body ? "POST" : "GET", "/missions/" + route, body ? Buffer.from(JSON.stringify(body)) : new Uint8Array());
    },
    async settled(id: string) {
      for (let i = 0; i < 300; i++) {
        const run = host.get(id);
        if (run.status !== "running") return run;
        await Bun.sleep(10);
      }
      throw Error("超时");
    },
  };
}

test("工作区可逐层浏览、搜索和引用文本，手机逐次验证授权，拒绝越界、链接及敏感文件", async () => {
  const h = setup();
  const source = join(h.project, "src");
  mkdirSync(source);
  writeFileSync(join(source, "说明.md"), "示例段落");
  writeFileSync(join(source, "private.key"), "");
  writeFileSync(join(source, "binary"), Buffer.from([0, 1]));
  symlinkSync(source, join(h.project, "link"), "dir");
  const projectId = "demo";
  expect(await h.web("/workspace", { projectId })).toEqual({ entries: ["src/"], truncated: false });
  expect(await h.web("/workspace", { projectId, query: "说明" })).toEqual({ entries: ["src/说明.md"], truncated: false });
  expect(await h.web("/workspace", { projectId, path: "src" })).toEqual({ entries: ["src/binary", "src/说明.md"], truncated: false });
  const input = { projectId, path: "src/说明.md", read: true };
  expect((await h.phone("workspace", input)).status).toBe(403);
  await h.phone("pair", {});
  const id = (await h.host.options()).phones![0]!.id;
  await h.host.integrations({ action: "phone", id, enabled: true, memory: false }, AbortSignal.timeout(500));
  expect(await (await h.phone("workspace", input)).json()).toEqual({ text: "示例段落" });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cCY0AAAAASUVORK5CYII=";
  writeFileSync(join(source,"pixel.png"), Buffer.from(png, "base64"));
  const preview = await h.phone("workspace", { ...input, path:"src/pixel.png" });
  expect((await preview.json() as {image:string}).image).toStartWith("data:image/jpeg;base64,");
  const edit = { action:"editFile" as const, projectId, path:input.path, edit:{before:"示例段落",text:"改写段落"} };
  expect((await h.phone("dock",edit)).status).toBe(403);
  await h.host.dock(edit);
  expect(await h.web("/workspace",input)).toEqual({text:"改写段落"});
  await expect(h.host.dock(edit)).rejects.toThrow("已被其他人修改");
  const blocked = await phoneMission(h.host, { name: "测试", deviceId: "android-a", publicKey: "a" }, () => false,
    "POST", "/missions/workspace", Buffer.from(JSON.stringify(input)));
  expect(blocked.status).toBe(403);
  for (const path of ["../src/说明.md", "/src/说明.md", "link/说明.md", "src/private.key", "src/binary"]) {
    expect((await h.phone("workspace", { ...input, path })).status).toBe(409);
  }
  expect((await h.phone("workspace", { projectId, path: "link" })).status).toBe(409);
});

test("PC 分块上传可重传和跨重启续传，禁止改名、越界、换账户和不完整的附件", async () => {
  const h = setup(), f = file(6);
  const start = MissionStartSchema.parse({ flow: "agent", attachments: [f] });
  expect(MissionStartSchema.safeParse({ brief: " " }).success).toBeFalse();
  expect(MissionStartSchema.safeParse({ ...start, attachments: Array(7).fill(f) }).success).toBeFalse();
  for (const name of ["../a", "p\\x", ".env", "private.key", "id_rsa"]) {
    expect(() => h.host.upload({ ...file(1, name), ...chunk("a") })).toThrow();
  }
  expect(() => h.host.upload({ ...f, ...chunk("abc", 3) })).toThrow();
  expect(() => h.host.upload({ ...f, offset: 0, data: "-invalid" })).toThrow();
  const first = { ...f, ...chunk("abc") };
  expect(await h.web("/attachments", first)).toEqual({ offset: 3, complete: false });
  await expect(h.host.start(start)).rejects.toThrow("附件");
  h.restart();
  expect(h.host.upload(first)).toEqual({ offset: 3, complete: false });
  expect(() => h.host.upload({ ...f, ...chunk("z") })).toThrow();
  const end = { ...f, ...chunk("def", 3) };
  expect(h.host.upload(end)).toEqual({ offset: 6, complete: true });
  expect(h.host.upload(end)).toEqual({ offset: 6, complete: true });
  expect(() => h.host.upload({ ...f, ...chunk("z", 6) })).toThrow();
  await expect(h.host.start({ ...start, attachments: [{ ...f, name: "other.txt" }] })).rejects.toThrow();
  h.account("b");
  await expect(h.host.start(start)).rejects.toThrow("附件");
  h.account("a");
  const run = await h.web("", start) as Mission;
  const done = await h.settled(run.id);
  expect(done.status).toBe("passed");
  expect(done.request.brief).toBe("");
  expect(await h.web("/" + run.id + "/attachment/" + f.id + "/3")).toEqual({ ...chunk("def", 6), complete: true });
  expect(() => h.host.attachment(run.id, f.id, 7)).toThrow();
  expect(JSON.stringify(done)).not.toContain(chunk("abcdef").data);
  h.account("b");
  expect(() => h.host.attachment(run.id, f.id, 0)).toThrow();
});

test("手机选附件后无须命令权限。草稿只允许上传端发送，已共享任务撤权后不能读和搜索", async () => {
  const h = setup(), f = file(4, "计划书.txt");
  const send = { flow: "agent", attachments: [f], brief: "" };
  for (const key of ["a", "b"]) {
    await h.phone("pair", {}, key);
    const phone = (await h.host.options()).phones!.find(p => !p.enabled)!;
    await h.host.integrations({ action: "phone", id: phone.id, enabled: true, memory: false }, AbortSignal.timeout(500));
  }
  const upload = { ...f, ...chunk("Demo") };
  expect((await h.phone("attachments", upload)).status).toBe(200);
  expect((await h.phone("attachments", upload, "b")).status).toBe(409);
  expect((await h.phone("start", send, "b")).status).toBe(409);
  await expect(h.host.start(MissionStartSchema.parse(send))).rejects.toThrow();
  const run = await (await h.phone("start", send)).json() as Mission;
  const done = await h.settled(run.id);
  expect(done.status).toBe("passed");
  const path = done.id + "/attachment/" + f.id + "/0";
  expect(await (await h.phone(path)).json()).toEqual({ ...chunk("Demo", 4), complete: true });
  expect(await (await h.phone("search", { query: "计划书" })).json()).toHaveProperty("items.0.id", done.id);
  expect((await h.phone("start", send)).status).toBe(409);
  const follow = async () => h.settled((await h.host.act(done.id, { action: "followup", version: done.version, note: "再看一遍" })).id);
  const a = await follow(), b = await follow();
  expect((await h.phone(b.id + "/attachment/" + f.id + "/0")).status).toBe(200);
  await h.host.act(a.id, { action: "unsharePhone", version: a.version });
  expect((await h.phone(b.id + "/attachment/" + f.id + "/0")).status).toBe(403);
  expect(await (await h.phone("list")).json()).toEqual({ items: [] });
  expect((await h.phone(path)).status).toBe(403);
  expect(await (await h.phone("search", { query: "计划书" })).json()).toEqual({ items: [] });
});

test("任务整理、延后、恢复、内容搜索与仅附件追问保留历史，不能引用无关附件", async () => {
  const h = setup(), a = file(3), b = file(3), c = file(3);
  for (const f of [a, b, c]) h.host.upload({ ...f, ...chunk("txt") });
  const first = await h.host.start(MissionStartSchema.parse({ brief: "询问 A", flow: "agent", attachments: [a] }));
  const done = await h.settled(first.id);
  const laterUntil = Date.now() + 3600000;
  const renamed = await h.host.act(done.id, { action: "organize", version: done.version, title: "重命名", pinned: true, laterUntil });
  await expect(h.host.act(done.id, { action: "organize", version: done.version, archived: true })).rejects.toThrow();
  h.restart();
  expect(h.host.search("询问 a")[0]).toMatchObject({ title: "重命名", pinned: true, laterUntil });
  expect(await h.web("/search", { query: "样例" })).toHaveProperty("items.0.id", done.id);
  const archived = await h.host.act(done.id, { action: "organize", version: renamed.version, laterUntil: 0, archived: true });
  expect(h.host.list()[0]?.laterUntil).toBeUndefined();
  expect(h.host.list()[0]?.archived).toBeTrue();
  const restored = await h.host.act(done.id, { action: "organize", version: archived.version, archived: false });
  expect(h.host.list()[0]?.archived).toBeFalsy();
  const next = await h.host.act(done.id, { action: "followup", version: restored.version, attachments: [b] });
  expect((await h.settled(next.id)).history?.[0]?.attachments).toEqual([a]);
  expect(h.host.list()).toHaveLength(1);
  expect(h.host.list()[0]).toMatchObject({ id: next.id, previousId: done.id, title: "重命名", pinned: true });
  expect(h.host.get(done.id).version).toBe(restored.version);
  expect(h.host.attachment(next.id, a.id, 0).complete).toBeTrue();
  expect(h.host.attachment(next.id, b.id, 0).complete).toBeTrue();
  expect(() => h.host.attachment(next.id, c.id, 0)).toThrow();
  const later = h.host.get(next.id);
  expect(later.previousTurns).toEqual([done.id]);
  const edit = { action:"retryTurn", version:later.version, note:"修改后的追问" } as const;
  await expect(h.host.act(next.id,{...edit,attachments:[c]})).rejects.toThrow();
  const fork = await h.settled((await h.host.act(next.id,edit)).id);
  expect(fork.request.attachments).toEqual([b]);
  expect(fork.request.brief).toBe("修改后的追问");
  expect(fork.history).toEqual(later.history);
  expect(h.host.get(next.id).request.brief).toBe("");
  expect(h.host.list()).toHaveLength(2);
  expect(h.host.attachment(fork.id, b.id, 0).complete).toBeTrue();
  expect(() => h.host.attachment(fork.id, c.id, 0)).toThrow();
});

test("执行中和回答问题都可补充文件，不能附加到审批指令", async () => {
  let resolve!: (step: unknown) => void;
  const h = setup(new Promise(r => { resolve = r; }), { tool: "ask", question: "请补充文件" });
  const a = file(3), b = file(2);
  h.host.upload({ ...a, ...chunk("one") });
  h.host.upload({ ...b, ...chunk("ok") });
  const first = await h.host.start(MissionStartSchema.parse({ brief: "文件", flow: "agent" }));
  await h.host.act(first.id, { action: "steer", version: first.version, attachments: [a] });
  resolve({ tool: "finish", answer: "原先的答案" });
  const waiting = await h.settled(first.id);
  expect(waiting.request.attachments).toEqual([a]);
  expect(waiting.waiting).toBe("question");
  await expect(h.host.act(first.id, { action: "approve", version: waiting.version, attachments: [b] })).rejects.toThrow();
  await h.host.act(first.id, { action: "resume", version: waiting.version, attachments: [b] });
  const final = await h.settled(first.id);
  expect(final.request.attachments).toEqual([a, b]);
  expect(final.noteFiles).toEqual({ 0: [a.id], 1: [b.id] });
});

test("定时发送不提前请求模型，重启后改期、立即发送与取消均保留原会话", async () => {
  const h = setup();
  const at = Date.now() + 60000;
  const later = await h.host.start(MissionStartSchema.parse({ brief: "稍后", flow: "agent", sendAt: at }));
  expect(later.nextAt).toBe(at);
  expect(later.status).toBe("scheduled");
  h.restart();
  await h.host.tick();
  expect(h.calls).toHaveLength(0);
  const edited = await h.host.act(later.id, { action: "reschedule", version: later.version, sendAt: at + 60000, note: "已改" });
  h.advance(65000);
  await h.host.tick();
  expect(h.calls).toHaveLength(0);
  await h.host.act(edited.id, { action: "reschedule", version: edited.version, sendAt: 0 });
  const sent = await h.settled(edited.id);
  expect(sent.status).toBe("passed");
  expect(JSON.parse(h.calls[0]!.user).task).toBe("已改");
  const discarded = await h.host.act(sent.id, { action: "followup", version: sent.version, note: "取消的追问", sendAt: at + 60000 });
  expect(h.host.list().map(m => m.id)).toEqual([discarded.id]);
  await h.host.act(discarded.id, { action: "cancel", version: discarded.version });
  expect(h.host.list().map(m => m.id)).toEqual([sent.id]);
  const next = await h.host.act(sent.id, { action: "followup", version: sent.version, note: "追问", sendAt: at + 120000 });
  const cancelled = await h.host.start(MissionStartSchema.parse({ flow: "agent", brief: "取消", sendAt: at + 60000 }));
  await h.host.act(cancelled.id, { action: "cancel", version: cancelled.version });
  h.advance(180000);
  await h.host.tick();
  expect((await h.settled(next.id)).status).toBe("passed");
  expect(h.host.get(cancelled.id).status).toBe("cancelled");
  await h.host.tick();
  expect(h.calls).toHaveLength(2);
});

test("撤销手机授权后不再自动发送定时消息", async () => {
  const h = setup();
  await h.phone("pair", {});
  const id = (await h.host.options()).phones![0]!.id;
  const grant = (enabled: boolean) => h.host.integrations({ action: "phone", id, enabled, memory: false }, AbortSignal.timeout(500));
  await grant(true);
  const task = await (await h.phone("start", { flow: "agent", brief: "预约", sendAt: Date.now() + 60000 })).json() as Mission;
  expect(task.status).toBe("scheduled");
  expect(task).not.toHaveProperty("scheduledBy");
  expect((await h.phone(task.id, { action: "pause", version: task.version })).status).toBe(409);
  await expect(h.host.act(task.id, { action: "reschedule", version: task.version, sendAt: 0 }, "other")).rejects.toThrow();
  await expect(h.host.act(task.id, { action: "cancel", version: task.version }, "other")).rejects.toThrow();
  await grant(false);
  h.advance(90000);
  await h.host.tick();
  expect(h.host.get(task.id).status).toBe("failed");
  expect(h.calls).toHaveLength(0);
  const version = h.host.get(task.id).version;
  await expect(h.host.act(task.id, { action: "resume", version })).rejects.toThrow();
  const updated = await h.host.act(task.id, { action: "reschedule", version, sendAt: Date.now() + 180000, note: "字".repeat(12000) });
  expect(updated.status).toBe("scheduled");
  expect(updated.request.brief).toHaveLength(12000);
  expect(h.calls).toHaveLength(0);
});

test("模型收到实际图片和文件内容，长文能分段继续，旧附件仍可追问", async () => {
  const h = setup({ tool: "read_attachment", index: 1, offset: 26000 });
  const text = "x".repeat(26000) + "Part-864";
  const doc = file(text.length);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cCY0AAAAASUVORK5CYII=";
  const image = { ...file(Buffer.from(png, "base64").length, "pixel.png"), mime: "image/png" };
  h.host.upload({ ...doc, ...chunk(text) });
  h.host.upload({ ...image, offset: 0, data: png });
  const { id } = await h.host.start(MissionStartSchema.parse({ flow: "agent", brief: "看看", attachments: [doc, image] }));
  const done = await h.settled(id);
  expect(done.status).toBe("passed");
  expect(h.calls[0]?.images?.[0]?.bytes[0]).toBe(0xff);
  expect(h.calls[0]?.user).not.toContain("Part-864");
  expect(h.calls[1]?.user).toContain("Part-864");
  expect(JSON.stringify(done)).not.toContain(png);
  const next = await h.host.act(id, { version: done.version, action: "followup", note: "这张图" });
  expect((await h.settled(next.id)).status).toBe("passed");
  expect(h.calls.at(-1)?.images).toHaveLength(1);
});
