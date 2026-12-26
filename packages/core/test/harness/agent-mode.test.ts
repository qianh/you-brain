import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmBackend } from "../../src/llm/types.js";
import { MissionHarness } from "../../src/harness/service.js";
import { applyFiles } from "../../src/harness/workspace.js";
import { canRunCommands } from "../../src/harness/sandbox.js";
import { MissionStartSchema, type DeviceExecution, type ExecutionDevice, type Mission, type MissionPorts, type MissionStart } from "../../src/harness/types.js";

const dispose: Array<() => void> = [];
afterEach(() => { while (dispose.length) dispose.pop()!(); });
const finish = { tool: "finish", answer: "已取得结果" };
const verified = { passed: true, canRepair: false, reason: "已核对执行结果" };
const verifiedRemote = { ...verified, withinApproval: true };
const plan = { tool: "plan", title: "核对", sprints: [{ title: "测试", objective: "验证", criteria: [{ description: "真实执行", threshold: 90 }] }] };
const rejected = { tool: "evaluate", overallPassed: false, grades: [{ criterionId: "c1", passed: false, score: 0, feedback: "缺少检查结果" }],
  feedbackSummary: "缺少检查结果", lesson: "" };
const shell = { tool: "project_shell", purpose: "验证真实工作区", command: "cat result.txt", background: false, timeout: 12 };
const fleet = "各设备检查是否是最新代码，如不是，请更新最新代码，并进行重新打包安装";
const dispatch = { tool: "dispatch_to_device", device: "remote", project: "p", title: "检查进度", prompt: "请核对当前项目提交" };
function device(id: string, self = false): ExecutionDevice {
  return { id, name: id, self, online: true, enabled: true, ready: true, maxMode: "auto", projects: [{ id: "p", name: "Sample" }] };
}
function setup(...steps: unknown[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-check-")));
  const root = join(dir, "project");
  mkdirSync(root);
  const calls: Record<string, any>[] = [];
  const schemas: object[] = [];
  const backend = {
    descriptor: { provider: "openai", model: "test", baseUrl: "https://example.invalid" },
    async complete(req: { user: string; jsonSchema?: object }) {
      calls.push(JSON.parse(req.user));
      if (req.jsonSchema) schemas.push(req.jsonSchema);
      const step = await steps.shift();
      if (!step) throw Error("unexpected model request");
      return JSON.stringify(typeof step === "object" && "canRepair" in step ? step : { step });
    },
  } as LlmBackend;
  const devices = [device("remote")];
  const started: string[] = [], stopped: string[] = [];
  const remote: DeviceExecution = {
    list: async () => structuredClone(devices),
    async start(job) {
      started.push(job.id);
      return { state: "running", summary: "执行中", runId: "turn" };
    },
    async stop(job) {
      stopped.push(job.id);
      return { state: "stopped", summary: "停止" };
    },
    async send() { return { state: "running", summary: "收到" }; },
    async read() { return { state: "completed", summary: "返回核验结果" }; },
  };
  let cwd = root;
  const ports: MissionPorts = { dataDir: dir, owner: () => "synthetic", projects: async () => [{ id: "demo", name: "Sample", cwd }],
    backend: async () => backend, devices: remote };
  let host = new MissionHarness(ports);
  dispose.push(() => { host.stop(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get host() { return host; }, root, calls, schemas, steps, devices, remote, started, stopped, ports,
    changeProject() { cwd = join(dir, "replacement"); mkdirSync(cwd); },
    restart() { host.stop(); host = new MissionHarness(ports); },
    start(input?: Partial<MissionStart>) {
      return host.start(MissionStartSchema.parse({ brief: "执行测试", flow: "agent", projectId: "demo", workspace: "project", ...input }));
    },
    approve(run: Mission) { return host.act(run.id, { action: "approve", version: run.version, approvalId: run.approvalId }); },
    async settled(id: string) {
      for (let i = 0; i < 1500; i++) {
        const run = host.get(id);
        if (run.status !== "running") return run;
        await Bun.sleep(4);
      }
      throw new Error("did not settle");
    },
  };
}

test("页面默认协作与按需工具启用后，所有层级都满足 Codex 的严格输出格式", async () => {
  const h = setup({ tool: "discover", query: "recall_tool" }, finish);
  const { id } = await h.start({ team: true, devices: true, network: true, matchSkills: true });
  expect((await h.settled(id)).status).toBe("passed");
  expect(h.calls[0]?.toolCatalog.join("\n")).toContain("project_status [已启用]");
  expect(h.calls[0]?.toolCatalog.join("\n")).toContain("recall_tool [需发现]");
  expect(h.calls[1]?.toolCatalog.join("\n")).toContain("recall_tool [已启用]");
  const fields = new Set<string>();
  function check(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ("properties" in value && value.properties && typeof value.properties === "object") {
      const keys = Object.keys(value.properties);
      keys.forEach(k => fields.add(k));
      expect(value).toMatchObject({ required: keys, additionalProperties: false });
    }
    Object.values(value).forEach(check);
  }
  h.schemas.forEach(check);
  for (const name of ["background", "additionalPaths", "offset"]) expect(fields.has(name)).toBe(true);
});
test("模型拒绝工具格式时显示具体原因，隐藏原始响应，可以从失败步骤重试", async () => {
  const { LlmRequestError } = await import("../../src/llm/errors.js");
  const h = setup(finish);
  const original = h.ports.backend;
  h.ports.backend = async () => ({
    ...(await original())!, complete: async () => { throw new LlmRequestError("server", "invalid_json_schema fixture-private-detail"); },
  });
  const { id } = await h.start({ team: true });
  const failed = await h.settled(id);
  expect(failed.status).toBe("failed");
  expect(failed.message).toContain("工具参数格式");
  expect(JSON.stringify(failed)).not.toContain("fixture-private-detail");
  h.ports.backend = original;
  await h.host.act(id, { action: "resume", version: failed.version });
  expect((await h.settled(id)).status).toBe("passed");
});
test("直接问答只需一次模型调用，追问保留对话且不继承工具批准", async () => {
  const h = setup(finish, { ...finish, answer: "后续答复" });
  const first = await h.start({ shell: "auto" });
  const a = await h.settled(first.id);
  expect([a.calls, a.answer, a.sprints.length, a.status]).toEqual([1, finish.answer, 0, "passed"]);
  const b = await h.host.act(a.id, { action: "followup", note: "再说明一下", version: a.version });
  const next = await h.settled(b.id);
  expect(next.request.shell).toBeUndefined();
  expect(next.history?.[0]?.answer).toBe(finish.answer);
  expect(next.answer).toBe("后续答复");
});
test("项目写入与真实命令分别绑定审批，重启不会执行旧请求", async () => {
  const h = setup({ tool: "write", path: "result.txt", content: "synthetic" }, { tool: "project_apply" }, shell, finish, verified);
  const run = await h.start({ shell: "auto" });
  const file = join(h.root, "result.txt");
  const first = await h.settled(run.id);
  expect(first.pendingTool?.tool).toBe("project_apply");
  expect(await Bun.file(file).exists()).toBe(false);
  await expect(h.host.act(run.id, { action: "approve", version: first.version })).rejects.toThrow("核对");
  h.restart();
  expect(h.host.get(run.id).waiting).toBe("operation");
  await h.approve(first);
  const pending = await h.settled(run.id);
  expect(pending.pendingTool?.tool).toBe("project_shell");
  expect(readFileSync(file, "utf8")).toBe("synthetic");
  expect(pending.files).toHaveLength(0);
  await expect(h.host.act(run.id, { action: "approve", version: pending.version, approvalId: first.approvalId })).rejects.toThrow();
  await h.approve(pending);
  const done = await h.settled(run.id);
  expect(done.status).toBe("passed");
  expect(done.written).toEqual(["result.txt"]);
  expect(done.toolRuns?.at(-1)?.output).toContain("synthetic");
  expect(h.calls.at(-1)?.toolHistory.at(-1).state).toBe("done");
});
test("后台命令等待到实际退出，超过五秒也不会要求模型轮询", async () => {
  let wait!: (step: unknown) => void;
  const next = new Promise(resolve => { wait = resolve; });
  const h = setup({ ...shell, command: "echo starting; sleep 5.3; echo finished", background: true }, next, finish, verified);
  const { id } = await h.start();
  await h.approve(await h.settled(id));
  for (let i = 0; i < 200 && h.calls.length < 2; i++) await Bun.sleep(5);
  const job = h.host.get(id).toolRuns?.[0];
  expect(job?.state).toBe("running");
  wait({ tool: "shell_output", id: job!.id, wait: true });
  const done = await h.settled(id);
  expect(h.calls[2]?.observations.at(-1)).toContain("finished");
  expect(done.toolRuns?.[0]?.state).toBe("done");
  expect([done.status, done.calls]).toEqual(["passed", 4]);
}, 15000);
test("真实命令申请后项目被替换，不得运行", async () => {
  const h = setup(shell, finish);
  const run = await h.start();
  const paused = await h.settled(run.id);
  h.changeProject();
  await expect(h.approve(paused)).rejects.toThrow("项目");
  expect(h.host.get(run.id).toolRuns ?? []).toHaveLength(0);
});
test("项目路径相同但目录已被替换，即使重启后原批准也不能用于新的目录", async () => {
  const h = setup({ ...shell, command: "echo unexpected > receipt.txt" }, finish, verified);
  const { id } = await h.start();
  const paused = await h.settled(id);
  renameSync(h.root, h.root + "-old");
  mkdirSync(h.root);
  h.restart();
  await expect(h.approve(paused)).rejects.toThrow("项目");
  expect(await Bun.file(join(h.root, "receipt.txt")).exists()).toBe(false);
  expect(h.host.get(id).toolRuns ?? []).toHaveLength(0);
});
test("glob 只匹配工作区内的可见文件，包含暂存文件", async () => {
  const h = setup({ tool: "write", path: "lib/new.ts", content: "export {}" },
    { tool: "discover", query: "glob" }, { tool: "glob", pattern: "**/*.ts" }, finish);
  writeFileSync(join(h.root, "main.ts"), "export {}");
  mkdirSync(join(h.root, "node_modules"));
  writeFileSync(join(h.root, "node_modules", "omit.ts"), "");
  const run = await h.settled((await h.start()).id);
  expect(run.status).toBe("passed");
  const output = h.calls.at(-1)?.observations.at(-1);
  expect(output).toContain("main.ts");
  expect(output).toContain("lib/new.ts");
  expect(output).not.toContain("omit.ts");
});
test("搜索服务在批准前更换时不发送查询，只有确认的提供商能接收", async () => {
  for (const changed of [true, false]) {
    const h = setup({ tool: "discover", query: "web_search" }, { tool: "web_search", query: "公开查询" }, finish, verified);
    const sent: string[] = [];
    h.ports.searchProvider = async () => "exa";
    h.ports.webSearch = async (provider, query) => { sent.push(provider + "/" + query); return { ok: true, output: "fixture" }; };
    const pending = await h.settled((await h.start({ network: true })).id);
    expect(pending.pendingTool).toMatchObject({ tool: "web_search", query: "公开查询", provider: "exa" });
    expect(sent).toEqual([]);
    if (changed) h.ports.searchProvider = async () => "tavily";
    await h.approve(pending);
    const done = await h.settled(pending.id);
    expect(done.status).toBe(changed ? "paused" : "passed");
    expect(sent).toEqual(changed ? [] : ["exa/公开查询"]);
  }
});
test("重复提交同一暂存报告不再进入第二次验收", async () => {
  const h = setup(plan, { tool: "write", path: "report.md", content: "未完成" }, finish, rejected, { ...finish, answer: "换一种说法" });
  const run = await h.start({ flow: "sprint" });
  const blocked = await h.settled(run.id);
  expect(blocked.waiting).toBe("blocked");
  expect(blocked.message).toContain("没有新的交付");
  expect(blocked.current).toBe(0);
  expect(blocked.sprints[0]?.attempts).toHaveLength(1);
  expect(blocked.calls).toBe(5);
});
test("同一项目同时批准两份不同变更，只允许一次写回", async () => {
  const { root } = setup();
  writeFileSync(join(root, "shared.md"), "base");
  const write = (content: string) => applyFiles(root, [{ path: "shared.md", original: "base", content }]);
  const jobs = await Promise.allSettled([write("first"), write("second")]);
  expect(jobs.map(j => j.status)).toEqual(["fulfilled", "rejected"]);
  expect(readFileSync(join(root, "shared.md"), "utf8")).toBe("first");
  await expect(write("second")).rejects.toThrow("已被其他人修改");
});
test.skipIf(!canRunCommands())("验收受阻后重做交付，必须重新批准并验证新内容", async () => {
  const h = setup(plan, finish, { tool: "blocked", reason: "需要确认要求" },
    { tool: "write", path: "new.md", content: "新稿" }, finish, rejected);
  writeFileSync(join(h.root, "ok.test.ts"), 'import {test,expect} from "bun:test";test("ok",()=>expect(true).toBe(true))');
  const { id } = await h.start({ flow: "sprint", verification: { mode: "ask", commands: [{ kind: "test", path: "" }] }, maxAttempts: 1 });
  await h.approve(await h.settled(id));
  const blocked = await h.settled(id);
  expect(blocked.waiting).toBe("blocked");
  expect(blocked.evidence[0]?.ok).toBe(true);
  await h.host.act(id, { action: "resume", version: blocked.version, note: "更新后再检查" });
  const pending = await h.settled(id);
  expect(pending.waiting).toBe("verification");
  expect(pending.evidence).toEqual([]);
  writeFileSync(join(h.root, "ok.test.ts"), 'import {test,expect} from "bun:test";test("bad",()=>expect(true).toBe(false))');
  await h.approve(pending);
  expect((await h.settled(id)).sprints[0]?.attempts[0]?.evidence?.[0]?.ok).toBe(false);
}, 20000);
test("本机专用资料和历史记忆的访问限制随追问保留", async () => {
  const h = setup(finish, finish);
  const first = await h.settled((await h.start({ web: { mode: "ask", profile: true, origins: ["https://demo.invalid"] } })).id);
  const child = await h.host.act(first.id, { action: "followup", version: first.version, note: "继续说明" });
  const next = await h.settled(child.id);
  expect(next.localOnly).toBe(true);
  await expect(h.host.act(next.id, { action: "sharePhone", version: next.version })).rejects.toThrow("共享");
  const g = setup({ tool: "blocked", reason: "需调整工具" }, finish, finish);
  const paused = await g.settled((await g.start({ accessLibrary: true, mobile: true })).id);
  await g.host.act(paused.id, { action: "resume", version: paused.version, access: { tools: { team: true } } });
  const done = await g.settled(paused.id);
  expect(done.request.accessLibrary).toBeUndefined();
  await g.settled((await g.host.act(done.id, { action: "followup", version: done.version, note: "再说明一下" })).id);
  expect(g.host.phoneList(() => true, false, true)).toHaveLength(0);
  expect(g.host.phoneList(() => true, true, true)).toHaveLength(2);
});
test("缺设备权限在第一个模型请求前暂停，可原地启用并恢复，离线设备不误判", async () => {
  const h = setup(finish);
  h.devices[0]!.online = false;
  const { id } = await h.start({ brief: fleet, devices: false });
  const paused = await h.settled(id);
  expect(paused.waiting).toBe("blocked");
  expect(paused.calls).toBe(0);
  await expect(h.host.act(id, { action: "resume", version: paused.version })).rejects.toThrow("缺");
  await h.host.act(id, { action: "resume", version: paused.version, access: { devices: true } });
  const blocked = await h.settled(id);
  expect(blocked.message).toContain("离线");
  expect(blocked.waiting).toBe("blocked");
  expect(h.started).toBeEmpty();
});
test("设备刷新不能悄悄遗漏目标，只允许用户主动缩小本次范围", async () => {
  const h = setup(dispatch, finish);
  h.devices.push({ ...device("phone"), enabled: false, ready: false, projects: [] });
  const { id } = await h.start({ brief: fleet, devices: true });
  await h.approve(await h.settled(id));
  const wait = await h.settled(id);
  await expect(h.host.act(id, { action: "resume", version: wait.version, access: { deviceScope: ["unknown"] } })).rejects.toThrow("清单");
  await expect(h.host.act(id, { action: "resume", version: wait.version, access: { deviceScope: ["phone"] } })).rejects.toThrow("停止");
  h.devices.pop();
  h.steps.push({ tool: "get_dispatch_result", job: wait.jobs![0]!.id, wait: true }, finish);
  await h.host.act(id, { action: "resume", version: wait.version });
  const blocked = await h.settled(id);
  expect(blocked.message).toContain("phone（离线）");
  expect(blocked.inventory).toHaveLength(2);
  h.steps.push(finish, verifiedRemote);
  await h.host.act(id, { action: "resume", version: blocked.version, access: { deviceScope: ["remote"] } });
  const done = await h.settled(id);
  expect(done.status).toBe("passed");
  expect(done.deviceScope).toEqual(["remote"]);
  expect(h.calls.at(-1)?.devices).toEqual([{ name: "remote", self: false }]);
  expect(h.started).toHaveLength(1);
});
test("明示执行命令，没有执行回执即使提交了总结也不能通过", async () => {
  const h = setup(finish);
  const run = await h.settled((await h.start({ brief: "请运行 bun test" })).id);
  expect(run.waiting).toBe("blocked");
  expect(run.message).toContain("命令执行结果");
});
test("大清单在最小上下文下保留任务、当前要求和回读编号，界面仍可查看全部项目", async () => {
  const h = setup({ tool: "ask", question: "确认目标" }, { tool: "blocked", reason: "检查授权" });
  h.devices.splice(0, 1, ...Array.from({ length: 40 }, (_, i) => ({
    ...device("laptop-" + i),
    projects: Array.from({ length: 30 }, (_, j) => ({ id: "project-" + j, name: "合成目录".repeat(10) + j })),
  })));
  const { id } = await h.start({ brief: fleet, devices: true, contextChars: 32000 });
  const first = await h.settled(id);
  expect(first.waiting).toBe("question");
  expect(first.inventory?.at(-1)?.projects).toHaveLength(30);
  const ids = h.calls[0]?.earlier?.devices;
  expect(ids?.length).toBeGreaterThan(1);
  await h.host.act(id, { action: "resume", version: first.version, note: "请保留现有改动" });
  const done = await h.settled(id);
  expect(done.waiting).toBe("blocked");
  expect(h.calls[1]?.task).toBe(fleet);
  expect(h.calls[1]?.notes.at(-1)).toContain("请保留现有改动");
  expect(h.calls[1]?.earlier?.devices).toEqual(ids);
  expect(done.usage[0]!.input).toBeLessThanOrEqual(64000);
});
test("远端返回后遗漏本机时主动补查，关闭接收派活不影响操作本机项目", async () => {
  const h = setup(dispatch, finish, shell, finish, verifiedRemote);
  h.devices.unshift({ ...device("local", true), enabled: false, ready: false, projects: [] });
  writeFileSync(join(h.root, "result.txt"), "checked");
  h.remote.start = async job => {
    h.started.push(job.id);
    return { state: "completed", summary: "检查完成" };
  };
  const { id } = await h.start({ brief: fleet, devices: true });
  await h.approve(await h.settled(id));
  const pending = await h.settled(id);
  expect(pending.pendingTool?.tool).toBe("project_shell");
  expect(h.calls[2]?.missingDevices).toEqual([{ name: "local", self: true, online: true }]);
  expect(h.calls[2]?.observations.at(-1)).toContain("本机");
  await h.approve(pending);
  const done = await h.settled(id);
  expect(done.status).toBe("passed");
  expect(h.started).toHaveLength(1);
});
test("遗漏可用设备只纠正一次，拒绝派活则不再尝试", async () => {
  const h = setup(finish, finish);
  const a = await h.settled((await h.start({ brief: fleet, devices: true })).id);
  expect([a.waiting, a.calls]).toEqual(["blocked", 2]);
  const g = setup(dispatch, finish);
  const { id } = await g.start({ brief: fleet, devices: true });
  const pending = await g.settled(id);
  await g.host.act(id, { action: "deny", version: pending.version });
  const b = await g.settled(id);
  expect([b.waiting, b.calls]).toEqual(["blocked", 2]);
  expect(g.started).toHaveLength(0);
});
test("清单只有本机时 Git 状态也要核对，不能据此声称完成部署", async () => {
  const h = setup({ tool: "project_status" }, finish, { passed: false, canRepair: false, reason: "缺少安装和实际运行依据" });
  h.devices.splice(0, 1, device("local", true));
  for (const args of [["init", "-q"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "test"]]) {
    const r = Bun.spawnSync(["/usr/bin/git", ...args], { cwd: h.root, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(r.exitCode).toBe(0);
  }
  const run = await h.settled((await h.start({ brief: fleet, devices: true })).id);
  expect(run.waiting).toBe("blocked");
  expect(run.message).toContain("安装");
  expect(run.executionReview?.passed).toBe(false);
});
test("暂停等待对端的查询，重启后可以继续读取而不会遇到多余审批", async () => {
  const h = setup(dispatch);
  const { id } = await h.start({ brief: fleet, devices: true });
  const approval = await h.settled(id);
  const queried = Promise.withResolvers<void>();
  const complete = h.remote.read;
  h.remote.start = async job => {
    h.started.push(job.id);
    h.steps.push({ tool: "get_dispatch_result", job: job.id, wait: true });
    return { state: "running", summary: "执行中", runId: "turn" };
  };
  h.remote.read = async () => { queried.resolve(); return { state: "running", summary: "执行中", runId: "turn" }; };
  await h.approve(approval);
  await queried.promise;
  const live = h.host.get(id);
  const paused = await h.host.act(id, { action: "pause", version: live.version });
  h.restart();
  h.remote.read = complete;
  h.steps.push({ tool: "get_dispatch_result", job: h.started[0], wait: true }, finish, verifiedRemote);
  await h.host.act(id, { action: "resume", version: paused.version });
  const done = await h.settled(id);
  expect(done.status).toBe("passed");
  expect(done.jobs?.[0]?.state).toBe("completed");
  expect(h.started).toHaveLength(1);
});
test("已派发未返回的任务不能报完成，重启后查原任务，不再次派发", async () => {
  const h = setup(dispatch, finish);
  const { id } = await h.start({ brief: fleet, devices: true });
  const p = await h.settled(id);
  expect(p.pendingTool?.tool).toBe("dispatch_to_device");
  expect(h.started).toHaveLength(0);
  await h.approve(p);
  const blocked = await h.settled(id);
  expect(blocked.waiting).toBe("blocked");
  const job = blocked.jobs![0]!.id;
  expect(h.started).toEqual([job]);
  h.restart();
  h.steps.push({ tool: "get_dispatch_result", job, wait: true }, finish, verifiedRemote);
  await h.host.act(id, { action: "resume", version: blocked.version });
  const done = await h.settled(id);
  expect(done.status).toBe("passed");
  expect(done.jobs?.[0]?.state).toBe("completed");
  expect(h.started).toEqual([job]);
});
test("批准时目标项目已撤权，不能派发", async () => {
  const h = setup(dispatch, { tool: "blocked", reason: "请核对设备权限" });
  const { id } = await h.start({ brief: fleet, devices: true });
  const p = await h.settled(id);
  h.devices[0]!.projects = [];
  await h.approve(p);
  const b = await h.settled(id);
  expect(b.waiting).toBe("blocked");
  expect(b.toolRuns?.at(-1)?.state).toBe("failed");
  expect(h.started).toBeEmpty();
});
test("终止时对端未确认，保留未知状态", async () => {
  const h = setup(dispatch, { tool: "blocked", reason: "等待对端" });
  h.remote.stop = async () => { throw new Error("offline"); };
  const { id } = await h.start({ brief: fleet, devices: true });
  await h.approve(await h.settled(id));
  const blocked = await h.settled(id);
  const ended = await h.host.act(id, { action: "cancel", version: blocked.version });
  expect(ended.status).toBe("cancelled");
  expect(ended.jobs![0]!.state).toBe("unknown");
  expect(ended.message).toContain("未确认停止");
});
test("拒绝本机命令后没有执行副作用", async () => {
  const h = setup({ ...shell, command: "printf bad > result.txt" }, { tool: "blocked", reason: "操作被拒绝" });
  const file = join(h.root, "result.txt");
  writeFileSync(file, "original");
  const { id } = await h.start();
  const p = await h.settled(id);
  await h.host.act(id, { action: "deny", version: p.version });
  const b = await h.settled(id);
  expect(b.toolRuns?.at(-1)?.state).toBe("denied");
  expect(readFileSync(file, "utf8")).toBe("original");
});
test("只有失败回执时不允许直接宣称完成", async () => {
  const h = setup({ ...shell, command: "exit 7" }, finish);
  const { id } = await h.start();
  await h.approve(await h.settled(id));
  const stopped = await h.settled(id);
  expect(stopped.waiting).toBe("blocked");
  expect(stopped.toolRuns?.at(-1)?.output).toContain("退出码 7");
  expect(stopped.answer).toBeUndefined();
});
test("只批准检查却收到安装回执时，即使核验者同时标为通过也要停下来核实", async () => {
  const prompt = "请先只检查，不更新代码、不打包安装。后续安装另行申请。";
  const h = setup({ ...dispatch, prompt }, finish, { withinApproval: false, passed: true, canRepair: true, reason: "仅获准检查" });
  h.remote.start = async () => ({ state: "completed", summary: "已更新并完成安装，启动成功" });
  const { id } = await h.start({ brief: fleet, devices: true });
  await h.approve(await h.settled(id));
  const stopped = await h.settled(id);
  expect(h.calls.at(-1)?.jobs[0].approvedInstruction).toBe(prompt);
  expect(stopped.executionReview?.passed).toBe(false);
  expect(stopped.message).toContain("批准范围不符");
  expect(stopped.waiting).toBe("blocked");
  expect(stopped.calls).toBe(3);
});
test("远端回话只有总结，没有独立依据时停止，不反复核验", async () => {
  const h = setup(dispatch);
  const { id } = await h.start({ brief: fleet, devices: true });
  const p = await h.settled(id);
  h.remote.start = async () => ({ state: "completed", summary: "好了" });
  h.steps.push(finish, { withinApproval: true, passed: false, canRepair: true, reason: "缺少版本证据" }, finish);
  await h.approve(p);
  const b = await h.settled(id);
  expect(b.waiting).toBe("blocked");
  expect(b.message).toContain("缺少版本证据");
  expect(b.calls).toBe(4);
  expect(h.started).toHaveLength(0);
  expect(h.calls.at(-1)?.repair).toContain("缺少版本");
});
test("原地授权扩展工具，拒绝后不自动重提同一操作", async () => {
  const open = { tool: "web", action: "open", value: "https://demo.invalid/", selector: "" };
  const h = setup({ tool: "blocked", reason: "请授权站点" }, { tool: "discover", query: "web" }, open, open,
    { tool: "blocked", reason: "该操作被拒绝" });
  const { id } = await h.start();
  const before = await h.settled(id);
  const tools = { web: { origins: ["https://demo.invalid"], mode: "ask" as const } };
  await h.host.act(id, { action: "resume", version: before.version, access: { tools } });
  const approval = await h.settled(id);
  expect(approval.pendingTool?.tool).toBe("web");
  await h.host.act(id, { action: "deny", version: approval.version });
  const b = await h.settled(id);
  expect(b.waiting).toBe("blocked");
  expect(b.toolRuns).toHaveLength(1);
  expect(b.toolRuns?.[0]?.state).toBe("denied");
});
test("专用浏览器不允许手机共享，接管必须按可见来源单独授权", async () => {
  const web = { origins: ["https://demo.invalid"], mode: "ask" as const, profile: true };
  const h = setup({ tool: "discover", query: "web" },
    { tool: "web", action: "handoff", value: "https://demo.invalid", selector: "" });
  await expect(h.start({ web, mobile: true })).rejects.toThrow("专用登录浏览器");
  await expect(h.start({ web: { ...web, mode: "auto" } })).rejects.toThrow("逐次审批");
  const { id } = await h.start({ web });
  const b = await h.settled(id);
  expect(b.pendingTool?.tool).toBe("web");
  expect(b.approvalId).toBeString();
  await expect(h.host.act(id, { action: "approve", version: b.version })).rejects.toThrow("核对");
  await expect(h.host.act(id, { action: "sharePhone", version: b.version })).rejects.toThrow("共享");
  await h.host.act(id, { action: "cancel", version: b.version });
  expect(h.host.get(id).approvalId).toBeUndefined();
});
test("终止后能继续核对结果，不再消耗模型请求，也不会再次派发", async () => {
  const h = setup(dispatch, { tool: "blocked", reason: "待对端" });
  h.remote.stop = async () => { throw new Error("offline"); };
  const { id } = await h.start({ brief: fleet, devices: true });
  await h.approve(await h.settled(id));
  const b = await h.settled(id);
  const cancelled = await h.host.act(id, { action: "cancel", version: b.version });
  const checked = await h.host.act(id, { action: "refreshJob", version: cancelled.version, toolId: b.jobs![0]!.id });
  expect(checked.jobs![0]!.state).toBe("completed");
  expect(checked.status).toBe("cancelled");
  expect(checked.calls).toBe(cancelled.calls);
  expect(h.started).toHaveLength(1);
});
test("后台成员处理多个文件，主任务并行执行，按认领范围合并", async () => {
  const write = (path: string) => ({ tool: "write", path, content: path });
  let release!: (step: unknown) => void;
  const pending = new Promise(resolve => { release = resolve; });
  const h = setup({ tool: "swarm", background: true, jobs: [{ job: "更新实现与测试", path: "source.txt", additionalPaths: ["spec.txt"] }] },
    pending, write("spec.txt"), write("manual.txt"), { tool: "collect_team" }, write("spec.txt"), finish, finish);
  const { id } = await h.start({ team: true });
  for (let i = 0; i < 100 && h.calls.length < 5; i++) await Bun.sleep(5);
  expect(h.calls[1]?.assignment).toBe("更新实现与测试");
  expect(h.calls[3]?.observations.at(-1)).toContain("不能写入");
  expect(h.host.get(id).files.map(f => f.path)).toEqual(["manual.txt"]);
  release(write("source.txt"));
  const done = await h.settled(id);
  expect(done.files.map(f => f.path)).toEqual(["manual.txt", "source.txt", "spec.txt"]);
  expect(done.board[0]?.state).toBe("done");
  expect(done.status).toBe("passed");
});
test("受阻后在原任务里启用项目技能，重新匹配并限制共享", async () => {
  const { createHash } = await import("node:crypto");
  const doc = "---\nname: release-check\ndescription: 核对版本\n---\n核对版本并试运行";
  const digest = createHash("sha256").update(doc).digest("hex");
  const h = setup({ tool: "blocked", reason: "请启用项目技能" }, { tool: "read_skill", id: digest, offset: 0 }, finish);
  const dir = join(h.root, ".agents", "skills", "release-check");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), doc);
  const { id } = await h.start({ brief: "使用 release-check 技能" });
  const paused = await h.settled(id);
  expect(h.calls[0]?.matchingSkills).toBeUndefined();
  await h.host.act(id, { action: "resume", version: paused.version, access: { tools: { skillSources: ["project"] } } });
  const done = await h.settled(id);
  expect(h.calls[1]?.matchingSkills[0].id).toBe(digest);
  expect(done.usedSkillFiles).toEqual(["release-check"]);
  expect(done.localOnly).toBe(true);
  expect(h.calls[2]?.observations.at(-1)).toContain("核对版本并试运行");
  await expect(h.host.act(id, { action: "sharePhone", version: done.version })).rejects.toThrow("共享");
});
test("技能仅按选定的工作区读取，文件变化后不再提供，无越权共享", async () => {
  const { createHash } = await import("node:crypto");
  const { symlinkSync } = await import("node:fs");
  const doc = "---\nname: release-check\ndescription: >\n  核对版本\n  和本机状态\n---\n按流程核对本机状态";
  const id = createHash("sha256").update(doc).digest("hex");
  const read = { tool: "read_skill", id, offset: 0 };
  const h = setup(read, { tool: "ask", question: "是否重新查看？" }, read, finish);
  const skills = join(h.root, ".agents", "skills");
  const file = join(skills, "release-check", "SKILL.md");
  mkdirSync(join(skills, "release-check"), { recursive: true });
  writeFileSync(file, doc);
  mkdirSync(join(skills, "external"));
  writeFileSync(join(h.root, "outside.md"), doc.replaceAll("release-check", "forbidden"));
  symlinkSync(join(h.root, "outside.md"), join(skills, "external", "SKILL.md"));
  const run = await h.start({ brief: "请使用 release-check 和 forbidden 技能", skillSources: ["project"] });
  const waiting = await h.settled(run.id);
  expect(h.calls[0]?.matchingSkills.map((s: {name:string}) => s.name)).toEqual(["release-check"]);
  expect(waiting.usedSkillFiles).toEqual(["release-check"]);
  expect(h.calls[1]?.observations.at(-1)).toContain("按流程核对本机状态");
  await expect(h.host.act(run.id, { action: "sharePhone", version: waiting.version })).rejects.toThrow("共享");
  writeFileSync(file, doc + "已被替换");
  await h.host.act(run.id, { action: "resume", version: waiting.version, note: "再次查看" });
  await h.settled(run.id);
  expect(h.calls.at(-1)?.observations.at(-1)).toContain("技能内容已变化");
  expect(JSON.stringify(h.calls.at(-1)?.observations)).not.toContain("已被替换");
});
test("MCP 按需发现可以从未加载的目录找到工具，调用与发现分别授权", async () => {
  const h = setup({ tool: "discover", query: "echo" }, { tool: "ask", question: "是否按计划继续" });
  const server = { id: "mock", transport: "stdio" as const, address: realpathSync(process.execPath), args: [join(import.meta.dir, "mcp-fixture.ts")] };
  const signal = new AbortController().signal;
  await h.host.integrations({ action: "add", server, trusted: true }, signal);
  const { id } = await h.start({ mcpSources: [server.id] });
  const waiting = await h.settled(id);
  expect(waiting.waiting).toBe("question");
  const matches = h.calls[1]?.observations.at(-1);
  const item = JSON.parse(matches.split("\n").at(-1)).find((m: { name: string }) => m.name === "echo");
  expect(item.server).toBe("mock");
  h.steps.push({ tool: "mcp", server: "mock", name: item.name, digest: item.digest, argumentsJson: '{"q":"sample"}' }, finish, verified);
  await h.host.act(id, { action: "resume", version: waiting.version, note: "继续" });
  const p = await h.settled(id);
  expect(p.pendingTool?.tool).toBe("mcp");
  expect(p.toolRuns?.length ?? 0).toBe(0);
  await h.approve(p);
  const done = await h.settled(id);
  expect(done.toolRuns?.at(-1)?.output).toBe("sample");
  expect(done.status).toBe("passed");
});
