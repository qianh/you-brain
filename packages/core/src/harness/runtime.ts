import { createHash } from "node:crypto";
import { LlmRequestError } from "../llm/errors.js";
import { MissionError, type MissionRecord, type MissionPorts, type Role } from "./types.js";

export function endpointId(url: string) {
  return createHash("sha256").update(url).digest("hex");
}

// Reserve on the shared run synchronously, before any worker starts its request.
export async function complete(run: MissionRecord, role: Role, ports: MissionPorts,
  signal: AbortSignal, record: (role: Role, message: string) => void,
  prompt: { system: string; user: string; jsonSchema: object; images?: readonly import("../llm/types.js").LlmImage[] }, attempt = 1, override?: string): Promise<string> {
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
    if (prompt.images?.length && backend.descriptor.provider === "grok-cli") {
      throw new MissionError("当前 Grok CLI 不支持图片，请切换到支持图片的模型");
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
      if (prompt.images?.length && e instanceof LlmRequestError && e.kind === "client") {
        throw new MissionError("模型拒绝了含图片的请求，请检查图片或切换到支持看图的模型");
      }
      if (name === names.at(-1) || !(e instanceof LlmRequestError && e.retryable)) throw e;
      record(role, "主模型暂时不可用，切换至指定备用模型");
    }
  }
  throw new MissionError("没有可用模型");
}

// Preserve role/member isolation when offloading context. Reuse handles for
// unchanged material such as a large device inventory across consecutive turns.
function remember(run: MissionRecord, role: Role, text: string, member?: string) {
  const existing = run.archive.findIndex(a => a.role === role && a.member === member && a.text === text);
  const item = existing >= 0 ? run.archive.splice(existing, 1)[0]! :
    { role, id: ++run.compressed, text, ...(member ? { member } : {}) };
  run.archive.push(item);
  if (run.archive.length > 20) run.archive.shift();
  return item.id;
}

// Keep the objective, current instructions, acceptance criteria and active
// assignment intact. Tool results and earlier context can be read back by ID.
export function compact(run: MissionRecord, role: Role, payload: Record<string, unknown>, observations: string[],
  overhead: number, member?: string) {
  const available = (run.request.contextChars ?? 180000) - overhead;
  const context = { ...payload };
  const earlier: Record<string, number[]> = {};
  const size = () => JSON.stringify({ ...context, earlier }).length;
  const target = available - Math.min(8500, Math.max(2500, available * .3));
  const fields = ["recentActions", "progress", "history", "research", "board", "toolHistory", "previous", "lastAttempt",
    "selectedSkills", "matchingSkills", "mcpTools", "plan", "handoffs", "lastReview", "notes", "jobs", "devices", "checks", "evidence", "delivery"];
  for (const name of fields) {
    if (size() <= target) break;
    const field = context[name];
    if (!field) continue;
    const original = JSON.stringify(field);
    if (original.length < 650) continue;
    let short: unknown;
    if (Array.isArray(field) && name === "notes") short = field.slice(-1);
    else if (Array.isArray(field) && name === "devices") short = field.map(({ projects, ...d }) => ({ ...d, projects: projects.slice(0, 2) }));
    else if (Array.isArray(field) && name === "jobs") short = field.map(j => ({ ...j, summary: j.summary.slice(-150) }));
    else if (Array.isArray(field) && name === "toolHistory") short = field.slice(-3).map(t => ({ ...t, output: t.output.slice(-500) }));
    else if (Array.isArray(field) && name === "history") short = field.slice(-1).map(t => ({ user: t.user.slice(-600), answer: t.answer.slice(-900) }));
    else if (typeof field === "string") short = field.slice(0, 400) + " … " + field.slice(-400);
    if (short !== undefined && JSON.stringify(short).length >= original.length) continue;
    const ids: number[] = [];
    for (let i = 0; i < Math.min(original.length, 48000 * 8); i += 48000) {
      ids.push(remember(run, role, original.slice(i, i + 48000), member));
    }
    earlier[name] = ids;
    context[name] = short;
    if (size() > target && (name === "devices" || name === "jobs")) {
      context[name] = (short as unknown[]).slice(0, 8);
    }
  }
  const reserved = size();
  const window = Math.min(42000, available - reserved - 2800);
  while (observations.length && JSON.stringify(observations).length > window) {
    remember(run, role, observations.shift()!.slice(0, 48000), member);
  }
  const records = run.archive.filter(a => a.role === role && a.member === member);
  for (const [name, ids] of Object.entries(earlier)) earlier[name] = ids.filter(id => records.some(a => a.id === id));
  const archive = records.filter(a => !Object.values(earlier).some(ids => ids.includes(a.id))).slice(-8).map(a => ({
    id: a.id, summary: a.text.slice(0, 220) + (a.text.length > 220 ? " … " + a.text.slice(-100) : ""),
  }));
  const compose = () => JSON.stringify({ ...context, ...(Object.keys(earlier).length ? { earlier } : {}), archive, observations });
  let body = compose();
  while (archive.length && body.length > available) { archive.shift(); body = compose(); }
  return body;
}
