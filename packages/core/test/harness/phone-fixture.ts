// The Android JVM test launches this host with a temporary home. Its only transport
// is stdin/stdout. The fixture simulates the desktop user granting/revoking access.
import { join } from "node:path";
import { createInterface } from "node:readline";
import { generateKeyPair, signTunnelTranscript } from "@you-brain/protocol";
import { DispatchExecutor, type DispatchT3Port } from "../../src/dispatch/index.js";
import { TunnelHost } from "../../src/dispatch/tunnel.js";
import { phoneMission } from "../../src/harness/phone.js";
import { MissionHarness } from "../../src/harness/service.js";
import type { LlmBackend } from "../../src/llm/types.js";

if (import.meta.main) {
  const dataDir = process.argv[2]!;
  const phone = "android-fixture", desktop = "desktop-fixture";
  const keys = generateKeyPair();
  const queue = [
    {
      tool: "plan",
      title: "手机联调",
      sprints: [{ title: "校对", objective: "确认结果", criteria: [{ description: "符合预期", threshold: 80 }] }],
    },
    { tool: "discover", query: "web" },
    { tool: "web", action: "open", selector: "", value: "https://demo.invalid" },
    { tool: "write", path: "proof.txt", content: "合成内容" },
    { tool: "finish", answer: "合成任务已完成" },
    { tool: "read", path: "proof.txt", offset: 0 },
    {
      tool: "evaluate",
      overallPassed: true,
      grades: [{ criterionId: "c1", passed: true, score: 95, feedback: "核对完毕" }],
      feedbackSummary: "通过",
      lesson: "先查看原文",
    },
    { tool: "project_shell", purpose: "检查刚写入的文件", command: "cat proof.txt", timeout: 10, background: false },
    { tool: "finish", answer: "读取到合成内容" },
    { tool: "finish", answer: "收到合成附件" },
  ];
  const backend = {
    descriptor: { provider: "openai", model: "test", baseUrl: "https://synthetic.invalid" },
    complete: async (request: { system: string }) => JSON.stringify(request.system.includes("只读核验者")
      ? { passed: true, canRepair: false, reason: "已对照命令输出" } : { step: queue.shift() }),
  } as unknown as LlmBackend;
  const harness = new MissionHarness({
    dataDir,
    owner: () => "synthetic",
    backend: async () => backend,
    projects: async () => [{ id: "sample", name: "合成项目", cwd: join(dataDir, "project") }],
  });
  const executor = new DispatchExecutor({
    dataDir,
    deviceId: desktop,
    t3: {} as DispatchT3Port,
    emitEvent: () => {},
    phoneMissionPort: (sender, allowed, method, path, bytes) =>
      phoneMission(harness, sender, allowed, method, path, bytes),
  });
  const write = (obj: unknown) => console.log(JSON.stringify(obj));
  const tunnel = new TunnelHost({
    deviceId: desktop,
    authorize: (frame) => executor.authorizeView(frame),
    signTranscript: async (text) => signTunnelTranscript(keys.privateKey, text),
    localUrl: async () => {
      throw Error("unexpected T3 access");
    },
    pairCredential: async () => null,
    phoneMission: (...args) => executor.phoneMission(...args),
    send: async (_, sid, data) => write({ sid, data }),
  });
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.register) {
        await executor.updatePolicy({
          viewT3: true,
          allowedProjects: ["sample"],
          allowedSenders: [{ deviceId: phone, name: "隔离测试", publicKey: msg.register }],
        });
        write({ key: keys.publicKey, pid: process.pid });
      } else if (msg.open) write(await tunnel.open(msg.open));
      else if (msg.sid) tunnel.onFrame(phone, msg.sid, msg.data);
      else if (msg.share !== undefined) {
        await harness.act(msg.id, {
          action: msg.share ? "sharePhone" : "unsharePhone",
          version: harness.get(msg.id).version,
        });
        write({ ok: true });
      } else if (msg.grant !== undefined) {
        const device = (await harness.options()).phones![0]!;
        if (msg.code !== device.id.slice(0, 8)) throw Error("check code mismatch");
        await harness.integrations(
          { action: "phone", id: device.id, enabled: msg.grant, memory: false, execute: msg.execute === true },
          new AbortController().signal,
        );
        write({ ok: true });
      }
    }
  } finally {
    tunnel.closeAll();
    executor.stop();
    harness.stop();
  }
}
