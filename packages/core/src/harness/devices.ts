import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { DispatchHub } from "../dispatch/hub.js";
import { containsSecrets } from "./workspace.js";
import { MissionError, type DeviceExecution, type DeviceJob, type ExecutionDevice, type JobUpdate, type MissionRecord, type Operation } from "./types.js";

type DeviceAction = Extract<Operation, { tool: "list_devices" | "dispatch_to_device" | "send_to_dispatch" | "get_dispatch_result" }>;
const stateSchema = z.object({
  state: z.enum(["running", "waiting", "completed", "failed", "stopping", "stopped"]),
  summary: z.string().max(32000), runId: z.string().max(256).optional(),
});
const dispatchId = (job: DeviceJob) => "d-mission-" + job.id;
const unknown = (summary: string): JobUpdate => ({ state: "unknown", summary });
const pending = (summary = "已交给对端，等待执行结果"): JobUpdate => ({ state: "running", summary });

// The hub is attached later during daemon startup. Always reacquire it so a
// sign-out or relay restart cannot leave a working reference to a previous hub.
export function missionDevices(current: () => DispatchHub | null): DeviceExecution {
  function hub() {
    const value = current();
    if (!value) throw new MissionError("设备服务尚未连接，请在跨设备派活中检查入网状态");
    return value;
  }
  async function existing(job: DeviceJob, connection: DispatchHub) {
    const entry = await connection.getOutbox(dispatchId(job));
    if (connection !== current()) throw new MissionError("设备连接已经变化，请刷新后重试");
    if (entry && (entry.to !== job.device || entry.projectId !== job.project)) throw new MissionError("派活记录与任务不匹配");
    return entry;
  }
  async function inspect(job: DeviceJob, stop = false): Promise<JobUpdate> {
    const connection = hub();
    const original = await existing(job, connection);
    if (stop && !job.runId) return unknown("尚未取得执行轮次，无法确认已停止，请在对端核对");
    const reply = await connection.dispatch(job.device, "missions.execution", {
      job: job.id, project: job.project, action: stop ? "stop" : "read",
      ...(job.requestId ? { requestId: job.requestId } : {}),
      ...(stop ? { runId: job.runId } : {}),
    }, { timeoutMs: 10000, canSend: () => connection === current() });
    if (reply.ok) {
      const parsed = stateSchema.safeParse(reply.result);
      if (!parsed.success) return unknown("对端未返回有效的执行状态");
      const { state, summary, runId } = parsed.data;
      return { state, summary, ...(runId ? { runId } : {}) };
    }
    if (stop) return unknown("未收到对端停止确认，请在对端核实。 " + reply.error);
    // A legacy device can execute projects but cannot acknowledge interruption.
    // Fall back only on an unsupported command, never on revoked access.
    if (!reply.error.includes("不支持的指令") || !original?.threadId) return unknown(reply.error);
    if (job.requestId) return unknown("旧版设备不能核对本次追问，请在对端会话确认结果");
    const old = await connection.read(dispatchId(job), { timeoutMs: 12000 });
    if (!old.ok) return unknown(old.error);
    if (old.state === "ready") return { state: "completed", summary: old.summary };
    if (old.state === "failed") return { state: "failed", summary: old.error || old.summary };
    const listing = await connection.dispatch(job.device, "t3.threads", {}, { timeoutMs: 8000 });
    const threads = listing.ok && z.object({ threads: z.array(z.object({ dispatchId: z.string(), status: z.string() })) }).safeParse(listing.result);
    if (threads && threads.success && threads.data.threads.some(t => t.dispatchId === original.dispatchId && t.status === "waiting")) {
      return { state: "waiting", summary: "请在对端会话处理待确认事项" };
    }
    return pending("对端执行中，旧版本需在对端停止");
  }
  return {
    async list() {
      return hub().devices().filter(d => d.enrolled).map(d => ({
        id: d.id, name: d.name, online: d.online, self: d.self, enabled: d.dispatch?.enabled === true,
        ready: d.dispatch?.t3.ready === true, maxMode: d.dispatch?.maxMode ?? "未开放",
        projects: (d.dispatch?.projects ?? []).map(({ id, name }) => ({ id, name })),
      }));
    },
    async start(job, prompt, valid) {
      const connection = hub();
      const canSend = () => connection === current() && (!valid || valid());
      if (await existing(job, connection)) return inspect(job);
      if (!canSend()) return { state: "stopped", summary: "任务已中止，未派发" };
      const response = await connection.startThread(job.device, {
        title: job.title, projectId: job.project, prompt, mode: "auto-accept-edits",
      }, { missionJob: job.id, retries: 0, canSend });
      if (!response.ok) {
        // The thread may already exist when a provider or the relay loses its receipt.
        if (/^(本机不接受这条指令|本机没有开启接收派活|参数不对|不支持的指令|任务已中止，未发送指令)/.test(response.error)) {
          return { state: "failed", summary: response.error };
        }
        return unknown("派活结果未知，请刷新已有记录，不要重复派发。" + response.error);
      }
      return { ...pending(), link: response.threadUrl };
    },
    read: job => inspect(job),
    async send(job, message, requestId, valid) {
      const connection = hub();
      const previous = await existing(job, connection);
      if (!previous?.threadId) return unknown("找不到对应会话，未发送追问");
      const response = await connection.followup(previous.dispatchId, message, { requestId,
        canSend: () => connection === current() && (!valid || valid()) });
      return response.ok ? pending("已追加指令") : unknown(response.error);
    },
    stop: job => inspect(job, true),
  };
}

function match<T extends { id: string; name: string }>(list: T[], id: string, label: string): T {
  const matches = list.filter(d => d.id === id);
  if (!matches.length) matches.push(...list.filter(d => d.name === id));
  if (matches.length !== 1) throw new MissionError(label + "未开放或有重名，请用 list_devices 返回的唯一 ID");
  return matches[0]!;
}
export function resolveDevice(list: ExecutionDevice[], device: string, project: string) {
  const d = match(list, device, "设备");
  if (d.self) throw new MissionError("本机请使用实际项目工具，不要把任务派回本机");
  if (!d.online) throw new MissionError(d.name + " 离线");
  if (!d.enabled || !d.ready || d.maxMode === "approval-required") throw new MissionError(d.name + " 未开放项目派活或 T3 未就绪");
  const p = match(d.projects, project, "项目");
  return { device: d.id, project: p.id, name: d.name, projectName: p.name, target: d.name + " / " + p.name };
}
function jobOf(run: MissionRecord, id: string) {
  const job = run.jobs?.find(j => j.id === id);
  if (!job) throw new MissionError("找不到本任务中的派活记录");
  return job;
}

export function selectedDevices(run: MissionRecord) {
  return run.deviceScope ? run.inventory?.filter(d => run.deviceScope!.includes(d.id)) : run.inventory;
}
export function approvedInstruction(run: MissionRecord, job: DeviceJob) {
  if (job.approvedInstruction) return job.approvedInstruction;
  // Older records have only the tool log. Never pair a follow-up result with
  // the first turn's approval, even if the subsequent request was interrupted.
  const action = run.toolRuns?.find(r => r.id === (job.requestId ?? job.id) && r.state !== "denied")?.action;
  if (action?.tool === "send_to_dispatch" && action.job === job.id) return action.message;
  if (action?.tool === "dispatch_to_device" && !job.requestId && action.device === job.device && action.project === job.project) return action.prompt;
}
export function bindDevice(run: MissionRecord, action: Extract<DeviceAction, { tool: "dispatch_to_device" | "send_to_dispatch" }>) {
  const task = action.tool === "dispatch_to_device" ? action : jobOf(run, action.job);
  const target = resolveDevice(selectedDevices(run) ?? [], task.device, task.project);
  if (action.tool === "send_to_dispatch") return { ...action, target: target.target };
  if (run.jobs?.some(j => j.device === target.device && j.project === target.project && j.state !== "stopped" && j.state !== "failed")) {
    throw new MissionError("该设备和项目已有任务，请用 get_dispatch_result 查看，或 send_to_dispatch 继续已有会话");
  }
  return { ...action, device: target.device, project: target.project, target: target.target };
}

export function updateJob(job: DeviceJob, update: JobUpdate) {
  job.state = update.state;
  job.summary = containsSecrets(update.summary) ? "对端回复包含敏感信息，已隐藏，请在对端核实" : update.summary.slice(0, 8000);
  if (update.link && !containsSecrets(update.link)) {
    // A localhost thread link belongs to the other computer.
    const url = URL.parse(update.link);
    if (url && url.protocol === "https:" && !url.username && !url.password && !url.search &&
      !/^(?:localhost\.?|127\.|\[::1\]|0\.0\.0\.0)/i.test(url.hostname)) job.link = url.href;
  }
  if (update.runId) job.runId = update.runId;
  else if (update.state !== "unknown") delete job.runId;
  job.updatedAt = Date.now();
}
export function unresolved(job: DeviceJob) {
  return !["stopped", "completed", "failed"].includes(job.state);
}
export async function deviceOperation(port: DeviceExecution, run: MissionRecord, action: DeviceAction,
  id: string, signal: AbortSignal, log: (s: string) => void, valid: () => boolean) {
  function ensure() {
    signal.throwIfAborted();
    if (!valid()) throw new MissionError("任务或账号已发生变化");
  }
  if (action.tool === "list_devices") {
    const devices = await port.list();
    ensure();
    if (containsSecrets(JSON.stringify(devices))) throw new MissionError("设备清单包含敏感信息，已隐藏");
    // A disappearing device must not silently reduce the target set. Keep
    // it visible but revoke its project list until the next successful hello.
    const absent = (run.inventory ?? []).filter(old => !devices.some(d => d.id === old.id));
    run.inventory = [...devices, ...absent.map(d => ({ ...d, online: false, ready: false, enabled: false, projects: [] }))];
    return { ok: true, output: JSON.stringify({ devices: selectedDevices(run), observedAt: new Date().toISOString() }) };
  }
  let job: DeviceJob;
  if (action.tool === "dispatch_to_device" || action.tool === "send_to_dispatch") {
    const task = action.tool === "dispatch_to_device" ? action : jobOf(run, action.job);
    if (run.deviceScope && !run.deviceScope.includes(task.device)) throw new MissionError("该设备不在本次执行范围内");
    const target = resolveDevice(await port.list(), task.device, task.project);
    ensure();
    if (target.target !== action.target || target.device !== task.device || target.project !== task.project) {
      throw new MissionError("目标设备或项目已变化，需重新确认");
    }
    if (action.tool === "dispatch_to_device") {
      const { device, name, project, projectName } = target;
      job = { id, device, name, project, projectName, title: action.title, state: "starting", summary: "正在派发", updatedAt: Date.now() };
      (run.jobs ??= []).push(job);
    } else {
      job = jobOf(run, action.job);
      if (unresolved(job)) throw new MissionError("对端尚未结束，请先查询或在对端处理");
      job.state = "starting";
      job.requestId = id;
      job.summary = "正在提交追问，等待本轮回执";
      delete job.runId;
    }
    // The tool log is bounded; keep the current approved instruction together
    // with its request ID even when a long task evicts old tool calls.
    job.approvedInstruction = action.tool === "dispatch_to_device" ? action.prompt : action.message;
    log("正在联系 " + target.target);
    const canSend = () => !signal.aborted && valid();
    const result = await (action.tool === "dispatch_to_device" ? port.start(job, action.prompt, canSend) : port.send(job, action.message, id, canSend))
      .catch(() => unknown("未收到对端回执，请查询已有记录"));
    ensure();
    updateJob(job, result);
  } else {
    job = jobOf(run, action.job);
    const until = Date.now() + (action.wait ? 600000 : 0);
    do {
      ensure();
      const result = await port.read(job).catch(() => unknown("对端暂不可用，请检查连接"));
      ensure();
      const changed = result.state !== job.state || result.summary !== job.summary || result.runId !== job.runId;
      updateJob(job, result);
      if (changed) log(job.name + " · " + job.state);
      if (!["starting", "running", "stopping"].includes(job.state) || Date.now() >= until) break;
      await delay(2500, undefined, { signal });
    } while (true);
  }
  const { approvedInstruction: _instruction, ...receipt } = job;
  return { ok: job.state !== "failed" && job.state !== "unknown", output: JSON.stringify(receipt) };
}
