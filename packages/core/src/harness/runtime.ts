import { createHash } from "node:crypto";
import { LlmRequestError } from "../llm/errors.js";
import { MissionError, type MissionRecord, type MissionPorts, type Role } from "./types.js";

export function endpointId(url: string) {
  return createHash("sha256").update(url).digest("hex");
}

// Reserve on the shared run synchronously, before any worker starts its request.
export async function complete(run: MissionRecord, role: Role, ports: MissionPorts,
  signal: AbortSignal, record: (role: Role, message: string) => void,
  prompt: { system: string; user: string; jsonSchema: object }, attempt = 1, override?: string): Promise<string> {
  const choice = run.request.choice;
  const selected = override ?? run.request.models[role] ?? run.model;
  const names = [...new Set([selected, ...(run.request.fallback ? [run.request.fallback] : [])])];
  for (const name of names) {
    signal.throwIfAborted();
    if (choice !== run.request.choice) return complete(run, role, ports, signal, record, prompt, attempt, override);
    const backend = await ports.backend(name || undefined, choice);
    if (choice !== run.request.choice) return complete(run, role, ports, signal, record, prompt, attempt, override);
    signal.throwIfAborted();
    if (!backend || backend.descriptor.provider !== run.provider || endpointId(backend.descriptor.baseUrl) !== run.endpoint) {
      throw new MissionError("请恢复任务创建时的模型服务配置");
    }
    if (run.expiresAt && (ports.now?.() ?? Date.now()) >= run.expiresAt) throw new MissionError("持续目标已到期");
    const limit = run.request.maxCalls ?? 600;
    if (run.calls >= limit) throw new MissionError("任务已达到 " + limit + " 次模型调用上限，请拆分任务");
    // Character counts are deterministic across CLI and API providers. No invented token prices.
    const input = prompt.user.length + prompt.system.length + JSON.stringify(prompt.jsonSchema).length;
    if (input > (run.request.contextChars ?? 180000)) throw new MissionError("已超过上下文容量，请精简目标或缩小工具范围");
    if (run.request.maxInput && run.usage.reduce((n, v) => n + v.input, 0) + input > run.request.maxInput) {
      throw new MissionError("任务达到输入字符预算，请拆分任务");
    }
    const model = backend.descriptor.model || run.provider;
    let charge = run.usage.find(u => u.role === role && u.model === model);
    if (!charge) { charge = { model, role, calls: 0, input: 0, output: 0 }; run.usage.push(charge); }
    charge.input += input;
    charge.calls++;
    run.calls++;
    record(role, "第 " + attempt + " 步 · " + (name === selected ? "" : "备用 ") + model);
    try {
      const output = await backend.complete({ ...prompt, signal, timeoutMs: 180000,
        ...(choice?.effort ? { reasoningEffort: choice.effort } : {}) });
      signal.throwIfAborted();
      if (run.expiresAt && (ports.now?.() ?? Date.now()) >= run.expiresAt) throw new MissionError("持续目标已到期，未采用迟到的结果");
      charge.output += output.length;
      return output;
    } catch (e) {
      signal.throwIfAborted();
      if (name === names.at(-1) || !(e instanceof LlmRequestError && e.retryable)) throw e;
      record(role, "主模型暂时不可用，切换至指定备用模型");
    }
  }
  throw new MissionError("没有可用模型");
}

// Like Alma's compaction archive, retain handles to evicted tool results.
// The original objective, the contract and the current handoff stay outside this window.
export function compact(run: MissionRecord, role: Role, observations: string[], reserved = 0, member?: string) {
  const available = Math.min(42000, (run.request.contextChars ?? 180000) - reserved - 4200);
  while (observations.length && JSON.stringify(observations).length > available) {
    const text = observations.shift()!;
    const id = ++run.compressed;
    run.archive.push({ role, id, text: text.slice(0, 48000), ...(member ? { member } : {}) });
    if (run.archive.length > 20) run.archive.shift();
  }
  return run.archive.filter(a => a.role === role && a.member === member).slice(-8).map(a => ({
    id: a.id, summary: a.text.slice(0, 220) + (a.text.length > 220 ? " … " + a.text.slice(-100) : ""),
  }));
}
