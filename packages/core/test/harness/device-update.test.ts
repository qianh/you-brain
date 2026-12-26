import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemorySecretStore } from "../../src/auth/secret-store.js";
import { T3Automation } from "../../src/deck/t3/automation.js";
import { DeviceIdentity, DispatchExecutor, DispatchHub } from "../../src/dispatch/index.js";
import { missionDevices } from "../../src/harness/devices.js";
import { MissionHarness } from "../../src/harness/service.js";
import { MissionStartSchema } from "../../src/harness/types.js";
import type { LlmBackend } from "../../src/llm/types.js";
import { fakeT3 } from "../deck/t3-mcp-fake.js";
import { FakeRelay } from "../dispatch/fake-relay.js";
import { command } from "./update-app.fixture.js";

const update = "bun --no-env-file verify.ts";
const git = (cwd: string, ...args: string[]) => command(cwd, "/usr/bin/git", ...args);
const verify = (cwd: string, ...args: string[]) => JSON.parse(command(cwd, process.execPath, "--no-env-file", "verify.ts", ...args));
const change = "按检查结果更新、打包安装并启动，运行 " + update;

function checkout(dir: string) {
  const source = join(dir, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  copyFileSync(join(import.meta.dir, "update-app.fixture.ts"), join(source, "verify.ts"));
  writeFileSync(join(source, "draft.txt"), "clean");
  function release(version: string) {
    writeFileSync(join(source, "version.txt"), version);
    writeFileSync(join(source, "app.js"), "console.log(process.argv[2] === '--version' ? '" + version + "' : 'pong-" + version + "')");
    git(source, "add", ".");
    git(source, "commit", "-qm", version);
    return git(source, "rev-parse", "HEAD");
  }
  const before = release("1.0.0");
  const roots = ["a", "b"].map(name => {
    const root = join(dir, name, "repo");
    git(dir, "clone", "-q", source, root);
    writeFileSync(join(root, "draft.txt"), "uncommitted " + name);
    expect(verify(root).current).toBe("1.0.0");
    return root;
  });
  return { roots, before, target: release("2.0.0") };
}

// Production mission, dispatch, and T3 adapters. The relay and MCP host stay
// local. The receiving fixture executes only the audited script above.
async function machine(relay: FakeRelay, root: string, name: string) {
  const dataDir = join(root, "..", "data");
  mkdirSync(dataDir);
  const projectId = "project-" + name;
  const server = fakeT3({ projects: [{ id: projectId, title: "样本程序", workspaceRoot: root,
    defaultModelSelection: { instanceId: "codex", model: "configured-model" } }] });
  const t3 = new T3Automation({ getUrl: async () => "http://127.0.0.1:3773/", getToken: async () => server.token, fetch: server.fetch });
  const launch = t3.launchThread.bind(t3);
  t3.launchThread = async input => {
    if (input.projectId !== projectId || !input.prompt.includes(update + " --check")) throw new Error("Unexpected project or command");
    const thread = await launch(input);
    server.complete(thread.threadId, JSON.stringify(verify(root, "--check")));
    return thread;
  };
  const follow = t3.missionFollowup.bind(t3);
  t3.missionFollowup = async (thread, message, id) => {
    if (message !== change) throw new Error("Unexpected update instruction");
    const run = await follow(thread, message, id);
    server.complete(thread, JSON.stringify(verify(root)));
    return run;
  };
  const deviceId = "fixture-" + name + "-1111";
  const identity = new DeviceIdentity({ store: new MemorySecretStore(null) });
  const { publicKey } = await identity.ensure();
  const executor = new DispatchExecutor({ dataDir, deviceId, t3, emitEvent: (to, frame) => hub.emitEvent(to, frame) });
  const hub: DispatchHub = new DispatchHub({ dataDir, deviceId, deviceName: name, identity, executor });
  const sender = { deviceId, name, publicKey };
  relay.connect({ ...sender, hub });
  return { projectId, t3, sender, executor, hub, server };
}

test("两份落后代码经本机命令和跨设备派活快进、打包、安装、启动，保留修改且不重复安装", async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "mission-fleet-")));
  const machines: Awaited<ReturnType<typeof machine>>[] = [];
  let host: MissionHarness | undefined;
  try {
    const { roots, before, target } = checkout(dataDir);
    const relay = new FakeRelay();
    const a = await machine(relay, roots[0]!, "a");
    machines.push(a);
    const b = await machine(relay, roots[1]!, "b");
    machines.push(b);
    await b.executor.updatePolicy({ enabled: true, maxMode: "auto", allowedSenders: [a.sender], allowedProjects: [b.projectId] });
    await b.hub.refreshHello();
    await a.hub.refreshHello();
    const devices = missionDevices(() => a.hub);
    expect(await devices.list()).toHaveLength(2);
    const receipts: string[] = [];
    const backend = {
      descriptor: { provider: "openai", model: "test", baseUrl: "https://example.invalid" },
      async complete({ user, system }) {
        const input = JSON.parse(user);
        if (system.includes("只读核验者")) {
          receipts.push(input.toolHistory[0].output, input.jobs[0].summary);
          return JSON.stringify({ withinApproval: input.jobs[0].approvedInstruction === change, passed: true, canRepair: false, reason: "已核对回执" });
        }
        const step = (value: object) => JSON.stringify({ step: value });
        if (!input.toolHistory?.some((item: { action: string }) => JSON.parse(item.action).tool === "project_shell")) {
          return step({ tool: "project_shell", purpose: "本机核对更新", command: update, timeout: 30, background: false });
        }
        if (!input.jobs?.length) return step({ tool: "dispatch_to_device", device: b.sender.deviceId, project: b.projectId,
          title: "核对更新", prompt: "只检查版本，运行 " + update + " --check 并返回完整结果" });
        if (input.jobs[0].state !== "completed") return step({ tool: "get_dispatch_result", job: input.jobs[0].id, wait: true });
        if (JSON.parse(input.jobs[0].summary).needsUpdate) return step({ tool: "send_to_dispatch", job: input.jobs[0].id, message: change });
        return step({ tool: "finish", answer: "两台测试机均已更新" });
      },
    } as LlmBackend;
    host = new MissionHarness({ dataDir, owner: () => "test", projects: () => a.t3.projects(), backend: async () => backend, devices });
    const { id } = await host.start(MissionStartSchema.parse({ brief: "各设备检查是否是最新代码，如不是，请更新最新代码，并进行重新打包安装",
      flow: "agent", workspace: "project", devices: true, projectId: a.projectId }));
    const deadline = Date.now() + 23000;
    for (const expected of ["project_shell", "dispatch_to_device", "send_to_dispatch", "passed"] as const) {
      while (host.get(id).status === "running" && Date.now() < deadline) await Bun.sleep(10);
      const m = host.get(id);
      if (expected === "passed") {
        expect(m.status).toBe("passed");
        expect(m.executionReview?.passed).toBe(true);
        expect(m.files).toHaveLength(0);
        break;
      }
      expect(m.pendingTool?.tool).toBe(expected);
      if (expected === "project_shell") {
        expect(m.pendingTool).toMatchObject({ command: update });
        expect(git(roots[0]!, "rev-parse", "HEAD")).toBe(before);
      } else {
        if (expected === "dispatch_to_device") expect(m.pendingTool).toMatchObject({ device: b.sender.deviceId, project: b.projectId });
        else {
          expect(m.pendingTool).toMatchObject({ job: m.jobs?.[0]?.id, message: change });
          expect(m.jobs?.[0]?.approvedInstruction).toContain("--check");
          expect(verify(roots[1]!, "--check").previous).toBe("1.0.0");
        }
        expect(git(roots[1]!, "rev-parse", "HEAD")).toBe(before);
      }
      await host.act(id, { action: "approve", version: m.version, approvalId: m.approvalId });
    }
    expect(b.server.calls.filter(c => c.name === "t3_thread_launch")).toHaveLength(1);
    expect(b.server.calls.filter(c => c.name === "t3_thread_send")).toHaveLength(1);
    expect(receipts).toHaveLength(2);
    for (const [i, root] of roots.entries()) {
      expect(receipts[i]).toContain(target);
      expect(receipts[i]).toContain("pong-2.0.0");
      expect(git(root, "rev-parse", "HEAD")).toBe(target);
      expect(readFileSync(join(root, "draft.txt"), "utf8")).toBe(i ? "uncommitted b" : "uncommitted a");
      expect(verify(root)).toMatchObject({ previous: "2.0.0", current: "2.0.0", smoke: "pong-2.0.0", updated: false });
    }
  } finally {
    host?.stop();
    for (const m of machines) { m.hub.shutdown(); m.executor.stop(); await m.t3.close(); }
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);
