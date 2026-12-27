import { afterEach, expect, test } from "bun:test";
import { generateKeyPair } from "@you-brain/protocol";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchExecutor, type DispatchT3Port } from "../../src/dispatch/index.js";
import { phoneMission } from "../../src/harness/phone.js";
import { MissionHarness } from "../../src/harness/service.js";
import { type MissionPorts, MissionStartSchema } from "../../src/harness/types.js";
import type { LlmBackend } from "../../src/llm/types.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "ub-synthetic-mobile-"));
  const project = join(dataDir, "project");
  mkdirSync(project);
  const phone = { name: "测试手机", deviceId: "android-test", publicKey: generateKeyPair().publicKey };
  const other = { ...phone, publicKey: generateKeyPair().publicKey };
  let account = "test";
  let time = Date.now();
  const backend = {
    descriptor: { provider: "openai", baseUrl: "https://mock.invalid", model: "fake" },
    complete: async () => JSON.stringify({ step: { tool: "ask", question: "继续吗？" } }),
  } as unknown as LlmBackend;
  const ports: MissionPorts = {
    dataDir,
    now: () => time,
    providers: () => [
      { id: "local", provider: "openai", name: "test", enabled: true, models: ["a", "b"], hidden: ["b"], favorites: ["b", "a"] },
      { id: "disabled", provider: "openai", name: "hidden", enabled: false, models: ["x"], hidden: [] },
    ],
    manageModels: async cmd => {
      if (cmd.action !== "optimize") throw Error("unexpected");
      return { suggestion: "改写结果", providers: [], types: [] };
    },
    owner: () => account,
    backend: async () => backend,
    projects: async () => [{ id: "one", name: "A", cwd: project }, { id: "two", name: "B", cwd: project }],
  };
  let host = new MissionHarness(ports);
  const executor = new DispatchExecutor({
    dataDir,
    deviceId: "test-host",
    t3: {} as DispatchT3Port,
    emitEvent() {},
    phoneAlmaPort: sender => host.phoneAlma(sender),
    phoneMissionPort: (sender, allowed, method, path, bytes) =>
      phoneMission(
        host,
        sender,
        allowed,
        method,
        path,
        bytes,
        async () => Response.json({ schedule: { mode: "off" } }),
      ),
  });
  cleanup.push(() => {
    executor.stop();
    host.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await executor.updatePolicy({ allowedSenders: [phone], allowedProjects: ["one"], viewT3: true });
  const call = (route: string, body?: unknown, sender = phone) =>
    executor.phoneMission(
      sender,
      body ? "POST" : "GET",
      "/missions/" + route,
      body ? Buffer.from(JSON.stringify(body)) : new Uint8Array(),
    );
  const grant = async (id: string, enabled = true, memory = false) =>
    host.integrations({ action: "phone", id, enabled, memory }, new AbortController().signal);
  return {
    phone,
    other,
    executor,
    call,
    grant,
    get host() {
      return host;
    },
    change: (key: string) => {
      account = key;
    },
    expire: () => {
      time += 300001;
    },
    restart: () => {
      host.stop();
      host = new MissionHarness(ports);
    },
  };
}

test("完整 Alma 需要额外授权，保持权限隔离并随撤销或账号切换失效", async () => {
  const h = await setup();
  const id = h.host.phoneAccess(h.phone, true)!.id;
  const configure = (alma: boolean) => h.host.integrations(
    { action:"phone", id, enabled:true, memory:false, execute:true, interactive:true, alma },
    new AbortController().signal,
  );
  await configure(false);
  await expect(h.executor.phoneAlma(h.phone)).rejects.toThrow("完整 Alma");
  await configure(true);
  h.restart();
  h.host.openAlma = async () => "http://127.0.0.1:12345";
  await expect(h.executor.phoneAlma(h.other)).rejects.toThrow();
  const access = await h.executor.phoneAlma(h.phone);
  expect(access.authorized()).toBe(true);
  expect(await access.trusted()).toBe(true);
  await h.executor.updatePolicy({ viewT3:false });
  expect(await access.trusted()).toBe(false);
  await h.executor.updatePolicy({ viewT3:true });
  await configure(false);
  expect(access.authorized()).toBe(false);
  await configure(true);
  const reconnected = await h.executor.phoneAlma(h.phone);
  h.change("other");
  expect(reconnected.authorized()).toBe(false);
});

test("手机二次授权按账户、设备和公钥隔离，申请过期及当前隧道撤权立即生效", async () => {
  const h = await setup();
  const pair = async () => {
    const res = await h.call("pair", {});
    expect(res.status).toBe(200);
    const request = (await h.host.options()).phones![0]!;
    expect((await res.json() as { code: string }).code).toBe(request.id.slice(0, 8));
    return request.id;
  };
  expect((await h.call("options")).status).toBe(403);
  expect((await h.call("pair", {}, h.other)).status).toBe(403);
  expect((await h.call("pair", {}, { ...h.phone, deviceId: "desktop" })).status).toBe(403);
  const expired = await pair();
  h.expire();
  await expect(h.grant(expired)).rejects.toThrow("失效");
  const id = await pair();
  expect((await h.call("integrations", { action: "phone", id, enabled: true, memory: true })).status).toBe(403);
  await h.grant(id);
  h.restart();
  expect((await h.call("options")).status).toBe(200);
  h.change("other");
  expect((await h.call("options")).status).toBe(403);
  h.change("test");
  await h.executor.updatePolicy({ allowedSenders: [h.other] });
  expect((await h.call("list")).status).toBe(403);
  expect((await h.call("list", undefined, h.other)).status).toBe(403);
  await h.executor.updatePolicy({ allowedSenders: [h.phone], viewT3: false });
  expect((await h.call("list")).status).toBe(403);
  await h.executor.updatePolicy({ viewT3: true });
  await h.grant(id, false);
  expect((await h.call("list")).status).toBe(403);
});

test("只开放指定项目、手机任务和已登记工具，记忆权限独立，不能经手机给自己追加权限", async () => {
  const h = await setup();
  await h.call("pair", {});
  const id = (await h.host.options()).phones![0]!.id;
  await h.grant(id);
  await h.host.integrations({
    action: "add",
    trusted: true,
    server: { id: "sample", address: "https://test.invalid/mcp", transport: "http", args: [] },
  }, new AbortController().signal);
  const options = await (await h.call("options")).json() as Record<string, unknown>;
  expect(options.projects).toEqual([{ id: "one", name: "A" }]);
  expect(options.servers).toEqual([{ id: "sample", transport: "http" }]);
  expect(options.phones).toBeUndefined();
  expect(options.providers).toEqual([
    { id: "local", provider: "openai", name: "test", enabled: true, models: ["a"], hidden: [], favorites: ["a"] },
  ]);
  expect(await (await h.call("optimize", { text: "示例" })).json()).toEqual({ suggestion: "改写结果" });
  expect((await h.call("optimize", { text: "示例", action: "add" })).status).toBe(400);
  expect((await h.call("providers", { action: "list" })).status).toBe(404);
  expect((await h.call("integrations", { action: "remove", id: "sample" })).status).toBe(404);
  for (
    const data of [{ projectId: "two" }, { remote: true }, { shell: "auto" }, { accessLibrary: true }, {
      peers: [{ device: "elsewhere", assignment: "test" }],
    }]
  ) {
    expect((await h.call("start", { brief: "样本", ...data })).status).toBe(403);
  }
  const local = await h.host.start(MissionStartSchema.parse({ brief: "本机", remote: true }));
  expect((await h.call(local.id)).status).toBe(403);
  expect((await h.call(local.id + "/file/0")).status).toBe(403);
  for (let i = 0; i < 100 && h.host.get(local.id).status === "running"; i++) await Bun.sleep(5);
  const accessible = await h.host.act(local.id, { action: "sharePhone", version: h.host.get(local.id).version });
  expect((await h.call(local.id)).status).toBe(200);
  for (const route of ["file/0/1/2", "shot/0", "proof/0/1", "revision/1", "history/1/1/2"]) {
    expect((await h.call(local.id + "/" + route)).status).toBe(404);
  }
  expect((await h.call(local.id, { action: "unsharePhone", version: accessible.version })).status).toBe(403);
  await h.host.act(local.id, { action: "unsharePhone", version: accessible.version });
  expect((await h.call(local.id)).status).toBe(403);
  const readIds = async () =>
    (await (await h.call("list")).json() as { items: { id: string }[] }).items.map((i) => i.id);
  const shared = await (await h.call("start", { brief: "手机", projectId: "one" })).json() as { id: string };
  expect(await readIds()).toEqual([shared.id]);
  expect((await h.call("memory", { action: "settings" })).status).toBe(403);
  await h.grant(id, true, true);
  expect((await h.call("memory", { action: "settings" })).status).toBe(200);
  const library = await (await h.call("start", { brief: "查看", accessLibrary: true })).json() as { id: string };
  expect(await readIds()).toContain(library.id);
  await h.grant(id, true, false);
  expect((await h.call(library.id)).status).toBe(403);
  await h.executor.updatePolicy({ allowedProjects: [] });
  expect(await readIds()).toEqual([]);
  expect((await h.call(shared.id)).status).toBe(403);
  expect((await h.call(shared.id + "/history/1/1")).status).toBe(403);
});
