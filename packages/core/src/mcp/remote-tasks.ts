import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";
import type { RemoteCloudWakeResult, RemoteWebhookDispatcher } from "./remote-webhook.js";

const MAX_TASKS_KEPT = 200;
const DEFAULT_LEASE_MINUTES = 30;
const MAX_LEASE_MINUTES = 180;

export type RemoteWorkerTaskStatus = "queued" | "running" | "waiting" | "done" | "failed";

export interface RemoteWorkerArtifact {
  name: string;
  kind: "video" | "image" | "file" | "link" | "markdown";
  url?: string;
  driveFileId?: string;
  mimeType?: string;
}

export interface RemoteWorkerFollowup {
  message: string;
  at: string;
}

export interface RemoteWorkerTask {
  id: string;
  title: string;
  instructions: string;
  contextBundle?: string;
  agentHint?: string;
  priority: "P0" | "P1" | "P2" | "P3";
  status: RemoteWorkerTaskStatus;
  workerId?: string;
  leaseExpiresAtMs?: number;
  stage?: string;
  progressSummary?: string;
  question?: string;
  summary?: string;
  resultMarkdown?: string;
  artifacts: RemoteWorkerArtifact[];
  followups: RemoteWorkerFollowup[];
  /** VPS 侧通过 Grok Bot 云端 Webhook 触发唤醒的最近一次结果（不含任何密钥或完整 URL）。 */
  cloudWake?: RemoteCloudWakeResult;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface PersistedQueue {
  version: 1;
  seq: number;
  tasks: RemoteWorkerTask[];
}

export interface RemoteTaskQueueOptions {
  dataDir: string;
  now?: () => number;
  /** 可选：配置后在任务入队/追问时自动经 Grok Bot 云端 Webhook 秒级唤醒，完全脱离 Mac。 */
  webhooks?: RemoteWebhookDispatcher;
  onEvent?: (event: {
    kind: "enqueued" | "claimed" | "progress" | "waiting" | "completed" | "followup";
    task: RemoteWorkerTask;
  }) => void;
}

const PRIORITY_RANK: Record<RemoteWorkerTask["priority"], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

function matchesAgentHint(task: RemoteWorkerTask, hint?: string): boolean {
  if (!hint || hint.trim() === "") return true;
  if (!task.agentHint) return true;
  const a = task.agentHint.trim().toLowerCase();
  const b = hint.trim().toLowerCase();
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * VPS 侧双向任务队列：供 U-Brain 写入完整任务上下文，供 Grok Bot 云端沙盒经 Remote MCP
 * 认领（claim）、上报进度/阻塞提问（progress）并提交结构化结论与富媒体产物（complete）。
 */
export class RemoteTaskQueue {
  readonly #filePath: string;
  readonly #now: () => number;
  readonly #webhooks: RemoteWebhookDispatcher | undefined;
  readonly #onEvent: RemoteTaskQueueOptions["onEvent"];
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RemoteTaskQueueOptions) {
    this.#filePath = join(options.dataDir, "remote-mcp", "tasks.json");
    this.#now = options.now ?? Date.now;
    this.#webhooks = options.webhooks;
    this.#onEvent = options.onEvent;
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #read(): Promise<PersistedQueue> {
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedQueue>;
      return {
        version: 1,
        seq: typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      };
    } catch {
      return { version: 1, seq: 0, tasks: [] };
    }
  }

  async #write(state: PersistedQueue): Promise<void> {
    if (state.tasks.length > MAX_TASKS_KEPT) {
      // 优先保留全部未终结任务（queued/running/waiting），仅裁剪最老的终态任务。
      const live = state.tasks.filter((t) => t.status !== "done" && t.status !== "failed");
      const settled = state.tasks.filter((t) => t.status === "done" || t.status === "failed");
      const keepSettled = Math.max(0, MAX_TASKS_KEPT - live.length);
      state.tasks = [...live, ...settled.slice(0, keepSettled)];
    }
    await mkdir(dirname(this.#filePath), { recursive: true });
    await writeFileAtomic(this.#filePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#filePath, 0o600);
  }

  /** 将租约已过期的 running 任务自动释放回 queued，防止云端沙盒回收导致任务永久卡死。 */
  #reclaimExpiredLeases(state: PersistedQueue): boolean {
    const now = this.#now();
    let changed = false;
    for (const task of state.tasks) {
      if (task.status === "running" && task.leaseExpiresAtMs !== undefined && task.leaseExpiresAtMs <= now) {
        task.status = "queued";
        delete task.workerId;
        delete task.leaseExpiresAtMs;
        task.updatedAt = new Date(now).toISOString();
        changed = true;
      }
    }
    return changed;
  }

  async create(input: {
    id?: string;
    title: string;
    instructions: string;
    contextBundle?: string;
    agentHint?: string;
    priority?: RemoteWorkerTask["priority"];
  }): Promise<RemoteWorkerTask> {
    const instructions = input.instructions.trim();
    if (instructions === "") throw new Error("任务说明不能为空");
    const title = input.title.trim() || instructions.split(/\r?\n/u)[0]?.slice(0, 60) || "Grok Bot 任务";

    const created = await this.#enqueue(async () => {
      const state = await this.#read();
      const explicitId = input.id?.trim();
      if (explicitId) {
        const existing = state.tasks.find((item) => item.id === explicitId);
        if (existing) return { task: structuredClone(existing), isNew: false };
      }
      const nowIso = new Date(this.#now()).toISOString();
      state.seq += 1;
      const id = explicitId || `GB-${String(state.seq).padStart(4, "0")}`;
      const task: RemoteWorkerTask = {
        id,
        title: title.slice(0, 120),
        instructions,
        ...(input.contextBundle && input.contextBundle.trim() !== ""
          ? { contextBundle: input.contextBundle.trim() }
          : {}),
        ...(input.agentHint && input.agentHint.trim() !== "" ? { agentHint: input.agentHint.trim() } : {}),
        priority: input.priority ?? "P2",
        status: "queued",
        artifacts: [],
        followups: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      state.tasks.unshift(task);
      await this.#write(state);
      this.#emit("enqueued", task);
      return { task: structuredClone(task), isNew: true };
    });

    if (created.isNew && this.#webhooks) {
      const wake = await this.#webhooks.triggerTask({
        event: "ubrain.task.created",
        taskId: created.task.id,
        title: created.task.title,
        priority: created.task.priority,
        ...(created.task.agentHint ? { agentHint: created.task.agentHint } : {}),
      });
      if (wake) {
        return (await this.#recordCloudWake(created.task.id, wake)) ?? { ...created.task, cloudWake: wake };
      }
    }
    return created.task;
  }

  async #recordCloudWake(taskId: string, wake: RemoteCloudWakeResult): Promise<RemoteWorkerTask | null> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      const target = state.tasks.find((item) => item.id === taskId);
      if (!target) return null;
      target.cloudWake = wake;
      await this.#write(state);
      return structuredClone(target);
    });
  }

  async list(options?: {
    agentHint?: string;
    status?: RemoteWorkerTaskStatus | "pending";
    limit?: number;
  }): Promise<RemoteWorkerTask[]> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      if (this.#reclaimExpiredLeases(state)) {
        await this.#write(state);
      }
      const limit = Math.max(1, Math.min(options?.limit ?? 30, MAX_TASKS_KEPT));
      const filtered = state.tasks.filter((task) => {
        if (!matchesAgentHint(task, options?.agentHint)) return false;
        if (!options?.status) return true;
        if (options.status === "pending") return task.status === "queued" || task.status === "running" || task.status === "waiting";
        return task.status === options.status;
      });
      return filtered.slice(0, limit).map((task) => structuredClone(task));
    });
  }

  async get(taskId: string): Promise<RemoteWorkerTask | null> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      if (this.#reclaimExpiredLeases(state)) {
        await this.#write(state);
      }
      const found = state.tasks.find((item) => item.id === taskId);
      return found ? structuredClone(found) : null;
    });
  }

  async claim(input?: {
    taskId?: string;
    agentHint?: string;
    workerId?: string;
    leaseMinutes?: number;
  }): Promise<RemoteWorkerTask | null> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      this.#reclaimExpiredLeases(state);
      const now = this.#now();
      const leaseMs =
        Math.min(Math.max(input?.leaseMinutes ?? DEFAULT_LEASE_MINUTES, 1), MAX_LEASE_MINUTES) * 60_000;

      const workerId = input?.workerId?.trim() || "grok-bot";
      let target: RemoteWorkerTask | undefined;
      if (input?.taskId && input.taskId.trim() !== "") {
        const needle = input.taskId.trim();
        target = state.tasks.find((item) => item.id === needle);
        if (!target) return null;
        if (target.status === "done" || target.status === "failed") {
          return structuredClone(target);
        }
        if (target.status === "waiting") {
          throw new Error(`任务 ${needle} 正在等待用户确认，暂不可重新认领`);
        }
        if (target.status === "running" && target.workerId && target.workerId !== workerId) {
          throw new Error(`任务 ${needle} 正由其他 worker（${target.workerId}）执行中，租约未过期`);
        }
      } else {
        const candidates = state.tasks.filter(
          (item) => item.status === "queued" && matchesAgentHint(item, input?.agentHint),
        );
        candidates.sort(
          (a, b) =>
            PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
            a.createdAt.localeCompare(b.createdAt),
        );
        target = candidates[0];
      }
      if (!target) return null;

      target.status = "running";
      target.workerId = workerId;
      target.leaseExpiresAtMs = now + leaseMs;
      delete target.question;
      target.updatedAt = new Date(now).toISOString();
      await this.#write(state);
      this.#emit("claimed", target);
      return structuredClone(target);
    });
  }

  async progress(input: {
    taskId: string;
    workerId?: string;
    stage?: string;
    summary: string;
    needsInput?: boolean;
    question?: string;
    leaseMinutes?: number;
  }): Promise<RemoteWorkerTask> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      this.#reclaimExpiredLeases(state);
      const task = state.tasks.find((item) => item.id === input.taskId);
      if (!task) throw new Error(`找不到任务：${input.taskId}`);
      if (task.status !== "running" && task.status !== "waiting") {
        throw new Error(`任务 ${input.taskId} 当前状态为 ${task.status}，请先认领（claim）再上报进度`);
      }
      if (input.workerId && task.workerId && task.workerId !== input.workerId) {
        throw new Error(`任务 ${input.taskId} 归属其他 worker，拒绝覆盖进度`);
      }
      const now = this.#now();
      const leaseMs =
        Math.min(Math.max(input.leaseMinutes ?? DEFAULT_LEASE_MINUTES, 1), MAX_LEASE_MINUTES) * 60_000;
      if (input.stage !== undefined) task.stage = input.stage.trim();
      task.progressSummary = input.summary.trim();
      if (input.needsInput === true) {
        task.status = "waiting";
        task.question = (input.question?.trim() || input.summary.trim()).slice(0, 1_000);
        delete task.leaseExpiresAtMs;
      } else {
        task.status = "running";
        delete task.question;
        task.leaseExpiresAtMs = now + leaseMs;
      }
      task.updatedAt = new Date(now).toISOString();
      await this.#write(state);
      this.#emit(task.status === "waiting" ? "waiting" : "progress", task);
      return structuredClone(task);
    });
  }

  async complete(input: {
    taskId: string;
    workerId?: string;
    status: "done" | "failed";
    summary: string;
    resultMarkdown?: string;
    artifacts?: RemoteWorkerArtifact[];
  }): Promise<RemoteWorkerTask> {
    return this.#enqueue(async () => {
      const state = await this.#read();
      this.#reclaimExpiredLeases(state);
      const task = state.tasks.find((item) => item.id === input.taskId);
      if (!task) throw new Error(`找不到任务：${input.taskId}`);
      if (task.status !== "running" && task.status !== "waiting") {
        throw new Error(`任务 ${input.taskId} 当前状态为 ${task.status}（可能已重新排队或租约已过期），请重新认领后再提交`);
      }
      if (input.workerId && task.workerId && task.workerId !== input.workerId) {
        throw new Error(`任务 ${input.taskId} 归属其他 worker，拒绝提交结果`);
      }
      const nowIso = new Date(this.#now()).toISOString();
      task.status = input.status;
      task.summary = input.summary.trim();
      if (input.resultMarkdown !== undefined) task.resultMarkdown = input.resultMarkdown;
      if (input.artifacts && input.artifacts.length > 0) task.artifacts = input.artifacts;
      delete task.question;
      delete task.leaseExpiresAtMs;
      task.completedAt = nowIso;
      task.updatedAt = nowIso;
      await this.#write(state);
      this.#emit("completed", task);
      return structuredClone(task);
    });
  }

  async followup(taskId: string, message: string): Promise<RemoteWorkerTask> {
    const clean = message.trim();
    if (clean === "") throw new Error("追问内容不能为空");
    const result = await this.#enqueue(async () => {
      const state = await this.#read();
      this.#reclaimExpiredLeases(state);
      const task = state.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error(`找不到任务：${taskId}`);
      const nowIso = new Date(this.#now()).toISOString();
      task.followups.push({ message: clean, at: nowIso });
      // 清除上一轮唤醒记录，避免删除 Webhook 后残留旧的 cloudWake.ok=true 导致误跳过兜底唤醒。
      delete task.cloudWake;
      // 正在执行且租约有效的任务不降回 queued 且不再发云端 Webhook，避免同一任务被并行执行两次。
      const shouldWake = task.status !== "running";
      if (shouldWake) {
        task.status = "queued";
        delete task.workerId;
        delete task.leaseExpiresAtMs;
      }
      delete task.question;
      delete task.completedAt;
      task.updatedAt = nowIso;
      await this.#write(state);
      this.#emit("followup", task);
      return { task: structuredClone(task), shouldWake };
    });

    if (result.shouldWake && this.#webhooks) {
      const wake = await this.#webhooks.triggerTask({
        event: "ubrain.task.followup",
        taskId: result.task.id,
        title: result.task.title,
        priority: result.task.priority,
        ...(result.task.agentHint ? { agentHint: result.task.agentHint } : {}),
        followupMessage: clean,
      });
      if (wake) {
        return (await this.#recordCloudWake(result.task.id, wake)) ?? { ...result.task, cloudWake: wake };
      }
    }
    return result.task;
  }

  #emit(
    kind: "enqueued" | "claimed" | "progress" | "waiting" | "completed" | "followup",
    task: RemoteWorkerTask,
  ): void {
    try {
      this.#onEvent?.({ kind, task: structuredClone(task) });
    } catch {
      // 通知钩子异常不影响任务持久化。
    }
  }
}
