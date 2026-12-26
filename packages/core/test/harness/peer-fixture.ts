// Separate process and database. Only the one-shot test public key and signed frames
// cross the pipe. No access to the user's daemon, relay or device configuration.
import { createInterface } from "node:readline";
import { DispatchExecutor, type DispatchT3Port } from "../../src/dispatch/index.js";
import { MissionHarness } from "../../src/harness/service.js";
import type { LlmBackend } from "../../src/llm/types.js";

if (import.meta.main) {
  const dataDir = process.argv[2]!;
  const steps = [
    {
      tool: "plan",
      title: "独立复核",
      sprints: [{ title: "检查", objective: "核对", criteria: [{ description: "完成", threshold: 80 }] }],
    },
    { tool: "finish", answer: "已复核合成样本" },
    {
      tool: "evaluate",
      overallPassed: true,
      grades: [{ criterionId: "c1", passed: true, score: 90, feedback: "通过" }],
      feedbackSummary: "已核实",
      lesson: "",
    },
  ];
  const backend = {
    descriptor: { provider: "openai", model: "fake", baseUrl: "https://synthetic.invalid" },
    complete: async () => JSON.stringify({ step: steps.shift() }),
  } as unknown as LlmBackend;
  const create = () => new MissionHarness({
    dataDir,
    projects: async () => [],
    owner: () => "fixture-b",
    backend: async () => backend,
  });
  let host = create();
  const executor = new DispatchExecutor({
    dataDir,
    deviceId: "device-b",
    t3: {} as DispatchT3Port,
    emitEvent: () => {},
    missions: { remote: (...args) => host.remote(...args) },
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.register) {
      await executor.updatePolicy({
        enabled: true,
        allowedSenders: [{ deviceId: "device-a", name: "fixture", publicKey: message.register }],
      });
      console.log(JSON.stringify({ pid: process.pid }));
    } else if (message.restart) {
      host.stop();
      host = create();
      const current = host.list()[0]!;
      console.log(JSON.stringify({ count: host.list().length, calls: current.calls, status: current.status }));
    } else if (message.review) {
      const current = host.list()[0]!;
      const details = host.get(current.id);
      if (details.waiting !== "invitation" || details.calls || details.request.brief !== "核对合成样本") {
        throw Error("invalid invitation");
      }
      await host.act(details.id, { action: "approve", version: details.version });
      for (let i = 0; i < 100 && host.get(current.id).status === "running"; i++) await Bun.sleep(10);
      console.log(JSON.stringify({ count: host.list().length, status: host.get(current.id).status }));
    } else console.log(JSON.stringify(await executor.handle(message)));
  }
  executor.stop();
  host.stop();
}
