import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { ulid } from "@you-brain/protocol";

import {
  grokBotPersistenceRoot,
  readGrokBotReplica,
  readGrokBotRoster,
  resolveGrokBotAgent,
  type GrokBotAgent,
  type GrokBotArtifact,
  type GrokBotRosterSnapshot,
  type GrokBotSection,
} from "../adapters/grok-bot.js";
import type { LlmBackend } from "../llm/types.js";
import type { RemoteWorkerArtifact, RemoteWorkerTask } from "../mcp/remote-tasks.js";
import {
  GUI_APPS,
  accessibilityGranted,
  dispatchToGuiApp,
  guiAppStatus,
  recoverGrokBotReplicaUpdate,
  type DispatchGuiAppOptions,
  type GrokBotReplicaUpdate,
  type GuiAppDef,
  type GuiAppStatus,
  type GuiDispatchResult,
} from "./gui-bridge.js";

const runExecFile = promisify(execFile);

const TASKS_FILENAME = "grok-bot-tasks.json";
const MAX_TASKS_KEPT = 100;
const WATCH_DEBOUNCE_MS = 600;
const DEFAULT_POLL_MS = 15_000;
const WAIT_POLL_MS = 2_000;
const MAX_WAIT_SECONDS = 120;
const MAX_CONTEXT_CHARS = 24_000;
const SUMMARIZE_TIMEOUT_MS = 25_000;
/** Grok Bot 一轮任务常分段发多条 send-message：进入 done 后仍在窗口内持续监听增量回复与产物。 */
const DONE_FOLLOW_WINDOW_MS = 10 * 60_000;
/** 超过 24 小时仍处于 waiting 的旧任务停止后台轮询，但仍可通过 get(id, refresh=true) 手动刷新。 */
const WAITING_POLL_TTL_MS = 24 * 60 * 60_000;

export type GrokBotTaskStatus = "queued" | "dispatched" | "running" | "waiting" | "done" | "failed";
export type GrokBotTaskMode = "direct" | "mcp-backed";

export interface GrokBotTaskFollowup {
  message: string;
  at: string;
  baselineSeq: number | null;
}

export interface GrokBotTask {
  id: string;
  mode: GrokBotTaskMode;
  remoteTaskId?: string;
  agentId: string;
  agentName: string;
  title: string;
  prompt: string;
  contextRefs?: string[];
  status: GrokBotTaskStatus;
  baselineSeq: number | null;
  sentAtMs: number;
  switchedAgent: boolean;
  replies: string[];
  artifacts: GrokBotArtifact[];
  summary?: string;
  waitingReason?: string;
  error?: string;
  followups: GrokBotTaskFollowup[];
  createdAt: string;
  updatedAt: string;
}

export interface GrokBotAgentsView {
  available: boolean;
  detail: string;
  selectedAgentId: string | null;
  sections: GrokBotSection[];
  agents: GrokBotAgent[];
}

export interface GrokBotDispatchInput {
  /** 目标专岗 ID、name 或 title；省略时使用 Grok Bot 当前选中的专岗。 */
  agent?: string | undefined;
  title?: string | undefined;
  prompt: string;
  contextRefs?: string[] | undefined;
  /** auto（默认）：VPS Remote MCP 可用时走 mcp-backed 短唤醒，否则降级 direct 本地直投。 */
  mode?: "auto" | GrokBotTaskMode | undefined;
  waitSeconds?: number | undefined;
}

export interface GrokBotRemoteBridge {
  create(input: {
    id?: string;
    title: string;
    instructions: string;
    contextBundle?: string;
    agentHint?: string;
  }): Promise<RemoteWorkerTask | null>;
  get(taskId: string): Promise<RemoteWorkerTask | null>;
  followup(taskId: string, message: string): Promise<RemoteWorkerTask | null>;
}

export interface GrokBotNoticePayload {
  task: GrokBotTask;
  kind: "waiting" | "done";
  title: string;
  body: string;
}

export interface GrokBotTaskManagerOptions {
  dataDir: string;
  homeDir: string;
  /** 将 U-Brain 引用 URI 解析为内联文本片段；未提供时忽略 contextRefs。 */
  resolveContextRef?: (uri: string) => Promise<{ title: string; content: string } | null>;
  /** 用于把回复压缩成置顶弹框的中文结论与建议；不可用时退回截断摘要。 */
  noticeLlm?: () => Promise<Pick<LlmBackend, "complete"> | null>;
  /** 任务进入 waiting 或 done 时回调，由 DeckService 注入置顶提醒队列。 */
  onNotice?: (payload: GrokBotNoticePayload) => void;
  /** 任务被追问重新开始执行时回调，用于收口旧的未处理提醒。 */
  onTaskReopened?: (taskId: string) => void;
  /** 可选 P2 远程任务桥（VPS Remote MCP 双向队列）：提供时优先走短唤醒 + MCP 吞吐。 */
  remoteBridge?: GrokBotRemoteBridge;
  /** 仅测试注入：替换底层状态、名录、投递与回收依赖。 */
  deps?: {
    appStatus?: () => Promise<GuiAppStatus>;
    readRoster?: () => Promise<GrokBotRosterSnapshot | null>;
    readBaselineSeq?: (agentId: string) => Promise<number | null>;
    dispatch?: (prompt: string, options: DispatchGuiAppOptions) => Promise<GuiDispatchResult>;
    recover?: (
      agentId: string,
      baselineSeq: number | null,
      sinceMs: number,
    ) => Promise<GrokBotReplicaUpdate | null>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    watchDir?: boolean;
  };
}

function grokAppDef(): GuiAppDef {
  const found = GUI_APPS.find((app) => app.id === "grok-bot");
  if (!found) throw new Error("未注册 grok-bot GUI App 定义");
  return found;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deriveTitle(prompt: string, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed.slice(0, 80);
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "Grok Bot 任务").slice(0, 60);
}

function artifactLines(artifacts: readonly GrokBotArtifact[]): string {
  if (artifacts.length === 0) return "";
  const items = artifacts.map((art) => {
    if (art.kind === "widget") return `[卡片] ${art.summary ?? "交互卡片"}`;
    const label = art.fileName ?? art.alt ?? (art.kind === "image" ? "图片" : "附件");
    const target = art.url ?? art.sourcePath;
    return target ? `[${label}] ${target}` : `[${label}]`;
  });
  return items.join("\n");
}

function fallbackSummary(task: GrokBotTask, kind: "waiting" | "done"): string {
  if (kind === "waiting") {
    return task.waitingReason ?? "Grok Bot 需要你的确认或输入后才能继续。";
  }
  const latest = task.replies[task.replies.length - 1]?.trim() ?? "";
  const parts: string[] = [];
  if (latest !== "") parts.push(latest.length > 220 ? `${latest.slice(0, 220)}…` : latest);
  if (task.artifacts.length > 0) {
    parts.push(`附带 ${task.artifacts.length} 项产物：${artifactLines(task.artifacts).slice(0, 140)}`);
  }
  return parts.join("\n") || "Grok Bot 已返回新内容。";
}

function mapRemoteArtifacts(items: readonly RemoteWorkerArtifact[]): GrokBotArtifact[] {
  return items.map((art) => ({
    kind: art.kind === "image" ? "image" : "attachment",
    fileName: art.name,
    ...(art.url ? { url: art.url } : {}),
    ...(art.driveFileId ? { sourcePath: `drive:${art.driveFileId}` } : {}),
  }));
}

function isActiveStatus(status: GrokBotTaskStatus): boolean {
  return status === "queued" || status === "dispatched" || status === "running";
}

/**
 * 管理派给本机 Grok Bot 的任务台账：
 * - 专岗列表查询与精确解析；
 * - 投递前记录精确 baselineSeq，投递后事件驱动（fs.watch + 兜底轮询）回收文本/富媒体/等待态；
 * - 状态进入 waiting / done 时生成总结并触发置顶弹框提醒。
 */
export class GrokBotTaskManager {
  readonly #options: GrokBotTaskManagerOptions;
  readonly #filePath: string;
  #tasks: GrokBotTask[] = [];
  #loadPromise: Promise<void> | null = null;
  #writeChain: Promise<void> = Promise.resolve();
  #watcher: FSWatcher | null = null;
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #checking = false;
  #checkAgain = false;
  #started = false;
  readonly #notified = new Map<string, string>();
  /** 缓存每个 agentId 对应的 replica 文件路径与上次 mtime:size，未变化时跳过重复读盘解析。 */
  readonly #replicaStat = new Map<string, { path: string; sig: string }>();

  constructor(options: GrokBotTaskManagerOptions) {
    this.#options = options;
    this.#filePath = join(options.dataDir, "deck", TASKS_FILENAME);
  }

  #now(): number {
    return (this.#options.deps?.now ?? Date.now)();
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loadPromise !== null) return this.#loadPromise;
    this.#loadPromise = (async () => {
      try {
        const raw = await readFile(this.#filePath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.#tasks = parsed.filter(
            (item): item is GrokBotTask =>
              typeof item === "object" &&
              item !== null &&
              typeof (item as GrokBotTask).id === "string" &&
              typeof (item as GrokBotTask).agentId === "string" &&
              (item as GrokBotTask).agentId !== "current",
          );
        }
      } catch {
        this.#tasks = [];
      }
    })();
    return this.#loadPromise;
  }

  async #save(): Promise<void> {
    if (this.#tasks.length > MAX_TASKS_KEPT) {
      this.#tasks = this.#tasks.slice(0, MAX_TASKS_KEPT);
    }
    const snapshot = JSON.stringify(this.#tasks, null, 2);
    const write = async (): Promise<void> => {
      await mkdir(dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, this.#filePath);
    };
    this.#writeChain = this.#writeChain.then(write, write);
    await this.#writeChain;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    if (this.#options.deps?.watchDir !== false) {
      const root = grokBotPersistenceRoot(this.#options.homeDir);
      if (root !== null) {
        try {
          this.#watcher = watch(root, { persistent: false }, (_event, filename) => {
            if (typeof filename === "string" && filename !== "" && !filename.endsWith(".blob")) return;
            this.#scheduleCheck();
          });
          this.#watcher.on("error", () => {
            this.#watcher?.close();
            this.#watcher = null;
          });
        } catch {
          this.#watcher = null;
        }
      }
    }
    const pollMs = this.#options.deps?.pollMs ?? DEFAULT_POLL_MS;
    this.#pollTimer = setInterval(() => void this.pollActiveTasks(), pollMs);
    this.#pollTimer.unref?.();
    void this.#ensureLoaded().then(() => {
      if (this.#tasks.some((task) => this.#shouldPoll(task))) {
        void this.pollActiveTasks();
      }
    });
  }

  stop(): void {
    this.#started = false;
    this.#watcher?.close();
    this.#watcher = null;
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = null;
    if (this.#pollTimer !== null) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
  }

  #scheduleCheck(): void {
    if (!this.#started || this.#debounceTimer !== null) return;
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      void this.pollActiveTasks();
    }, WATCH_DEBOUNCE_MS);
    this.#debounceTimer.unref?.();
  }

  async agents(): Promise<GrokBotAgentsView> {
    const app = grokAppDef();
    const [status, roster] = await Promise.all([
      this.#options.deps?.appStatus
        ? this.#options.deps.appStatus()
        : guiAppStatus(app, accessibilityGranted),
      this.#options.deps?.readRoster
        ? this.#options.deps.readRoster()
        : readGrokBotRoster(this.#options.homeDir),
    ]);
    return {
      available: status.available,
      detail: status.detail,
      selectedAgentId: roster?.selectedAgentId ?? null,
      sections: roster?.sections ?? [],
      agents: roster?.agents ?? [],
    };
  }

  async #buildContextBundle(contextRefs?: string[]): Promise<string> {
    if (!contextRefs || contextRefs.length === 0 || !this.#options.resolveContextRef) {
      return "";
    }
    const blocks: string[] = [];
    let budget = MAX_CONTEXT_CHARS;
    for (const uri of contextRefs) {
      const resolved = await this.#options.resolveContextRef(uri).catch(() => null);
      if (!resolved || resolved.content.trim() === "") continue;
      const body = resolved.content.trim().slice(0, budget);
      budget -= body.length;
      blocks.push(`【参考上下文：${resolved.title}】\n${body}`);
      if (budget <= 500) break;
    }
    return blocks.join("\n\n");
  }

  async #composePrompt(prompt: string, contextRefs?: string[]): Promise<string> {
    const clean = prompt.trim();
    const bundle = await this.#buildContextBundle(contextRefs);
    if (bundle === "") return clean;
    return `${bundle}\n\n---\n\n${clean}`;
  }

  async dispatch(input: GrokBotDispatchInput): Promise<GrokBotTask> {
    await this.#ensureLoaded();
    const promptText = input.prompt.trim();
    if (promptText === "") throw new Error("派发给 Grok Bot 的任务内容不能为空");

    const roster = this.#options.deps?.readRoster
      ? await this.#options.deps.readRoster()
      : await readGrokBotRoster(this.#options.homeDir);

    let targetAgent: GrokBotAgent | null = null;
    if (input.agent !== undefined && input.agent.trim() !== "") {
      if (roster && roster.agents.length > 0) {
        const resolved = resolveGrokBotAgent(input.agent, roster);
        if (!resolved.ok) throw new Error(resolved.reason);
        targetAgent = resolved.agent;
      } else if (!this.#options.remoteBridge || input.mode === "direct") {
        throw new Error("未读取到本机 Grok Bot 专岗列表（请先运行一次 Grok Bot.app）");
      }
    } else if (roster?.selectedAgentId) {
      targetAgent = roster.agents.find((item) => item.id === roster.selectedAgentId) ?? null;
    }

    const title = deriveTitle(promptText, input.title);
    const wantedMode = input.mode ?? "auto";

    // P2 联动路径：有 VPS Remote MCP 队列时优先写入完整上下文到 VPS，再用 18 字短语唤醒本机 Grok Bot；
    // 若本机 Grok Bot 离线，任务仍留在 VPS 队列等待控制面定时看门狗领活。
    if (wantedMode !== "direct" && this.#options.remoteBridge) {
      const contextBundle = await this.#buildContextBundle(input.contextRefs);
      const agentHint = targetAgent?.name ?? input.agent?.trim();
      const rawUlid = ulid().toUpperCase();
      // ULID 前 10 位仅含毫秒时间戳，必须拼接尾部随机位避免 1 秒内连续派活发生 ID 碰撞。
      const idempotentId = `GB-${rawUlid.slice(0, 6)}${rawUlid.slice(-6)}`;
      const remoteTask = await this.#options.remoteBridge.create({
        id: idempotentId,
        title,
        instructions: promptText,
        ...(contextBundle !== "" ? { contextBundle } : {}),
        ...(agentHint ? { agentHint } : {}),
      });

      if (remoteTask) {
        const agentId = targetAgent?.id ?? roster?.selectedAgentId ?? `remote:${agentHint ?? "default"}`;
        const agentName = targetAgent?.name ?? agentHint ?? "Grok Bot";
        const labels = targetAgent
          ? [...new Set([targetAgent.name, targetAgent.title].filter((v) => v.trim() !== ""))]
          : [];
        const wakePrompt = `请用 u-brain MCP 认领并执行任务 ${remoteTask.id}`;
        let status: GrokBotTaskStatus = remoteTask.cloudWake?.ok ? "dispatched" : "queued";
        let sentAtMs = this.#now();
        let switchedAgent = false;
        // VPS 已通过 Grok Bot 云端 Webhook 完成秒级唤醒时，跳过本机 AX 唤醒避免重复发消息。
        if (!remoteTask.cloudWake?.ok && !agentId.startsWith("remote:")) {
          const dispatchOptions: DispatchGuiAppOptions = {
            homeDir: this.#options.homeDir,
            agentId,
            agentLabels: labels,
            verifySelectionOnMatch: labels.length > 0,
          };
          const app = grokAppDef();
          try {
            const sent = this.#options.deps?.dispatch
              ? await this.#options.deps.dispatch(wakePrompt, dispatchOptions)
              : await dispatchToGuiApp(app, wakePrompt, undefined, dispatchOptions);
            status = "dispatched";
            sentAtMs = sent.sentAtMs;
            switchedAgent = sent.switchedAgent === true;
          } catch {
            // 本机 Grok Bot 离线或有未发送草稿时保留在 VPS 队列，等待控制面定时任务兜底认领。
            status = "queued";
          }
        }
        const nowIso = new Date(this.#now()).toISOString();
        const task: GrokBotTask = {
          id: remoteTask.id,
          mode: "mcp-backed",
          remoteTaskId: remoteTask.id,
          agentId,
          agentName,
          title,
          prompt: promptText,
          ...(input.contextRefs && input.contextRefs.length > 0 ? { contextRefs: [...input.contextRefs] } : {}),
          status,
          baselineSeq: null,
          sentAtMs,
          switchedAgent,
          replies: [],
          artifacts: [],
          followups: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.#tasks.unshift(task);
        await this.#save().catch(() => undefined);
        const waitSeconds = Math.min(Math.max(Number(input.waitSeconds ?? 0), 0), MAX_WAIT_SECONDS);
        if (waitSeconds > 0) return this.#waitUntilSettled(task.id, waitSeconds * 1000);
        return structuredClone(task);
      }
      if (wantedMode === "mcp-backed") {
        throw new Error("VPS Remote MCP 任务队列当前不可用");
      }
    }

    const agentId = targetAgent?.id ?? roster?.selectedAgentId ?? null;
    if (agentId === null) {
      throw new Error("未识别到当前选中的 Grok Bot 专岗，请先打开 Grok Bot 选择一个对话或显式传入 agent 参数");
    }
    const agentName = targetAgent?.name ?? agentId;
    const labels = targetAgent
      ? [...new Set([targetAgent.name, targetAgent.title].filter((v) => v.trim() !== ""))]
      : [];

    const baselineSeq = await (this.#options.deps?.readBaselineSeq
      ? this.#options.deps.readBaselineSeq(agentId)
      : readGrokBotReplica(agentId, this.#options.homeDir).then((r) => r?.maxSeq ?? 0));

    const fullPrompt = await this.#composePrompt(promptText, input.contextRefs);
    const dispatchOptions: DispatchGuiAppOptions = {
      homeDir: this.#options.homeDir,
      agentId,
      agentLabels: labels,
      verifySelectionOnMatch: labels.length > 0,
    };
    const app = grokAppDef();
    const sent = this.#options.deps?.dispatch
      ? await this.#options.deps.dispatch(fullPrompt, dispatchOptions)
      : await dispatchToGuiApp(app, fullPrompt, undefined, dispatchOptions);

    const directUlid = ulid().toLowerCase();
    const nowIso = new Date(this.#now()).toISOString();
    const task: GrokBotTask = {
      id: `gb-${directUlid.slice(0, 6)}${directUlid.slice(-6)}`,
      mode: "direct",
      agentId,
      agentName,
      title,
      prompt: promptText,
      ...(input.contextRefs && input.contextRefs.length > 0 ? { contextRefs: [...input.contextRefs] } : {}),
      status: "dispatched",
      baselineSeq,
      sentAtMs: sent.sentAtMs,
      switchedAgent: sent.switchedAgent === true,
      replies: [],
      artifacts: [],
      followups: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.#tasks.unshift(task);
    this.#replicaStat.delete(agentId);
    // 投递已经发生：持久化偶发失败不向调用方抛错，防止误重试导致重复投递。
    await this.#save().catch(() => undefined);

    const waitSeconds = Math.min(Math.max(Number(input.waitSeconds ?? 0), 0), MAX_WAIT_SECONDS);
    if (waitSeconds > 0) {
      return this.#waitUntilSettled(task.id, waitSeconds * 1000);
    }
    return structuredClone(task);
  }

  async followup(taskId: string, message: string, waitSeconds = 0): Promise<GrokBotTask> {
    await this.#ensureLoaded();
    const clean = message.trim();
    if (clean === "") throw new Error("追问内容不能为空");
    const task = this.#tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`未找到 Grok Bot 任务：${taskId}`);

    if (task.mode === "mcp-backed" && task.remoteTaskId && this.#options.remoteBridge) {
      const updatedRemote = await this.#options.remoteBridge.followup(task.remoteTaskId, clean);
      if (!updatedRemote) throw new Error(`VPS 远程任务队列不可用，无法追问 ${task.remoteTaskId}`);
      const nowIso = new Date(this.#now()).toISOString();
      task.followups.push({ message: clean, at: nowIso, baselineSeq: null });
      task.status =
        updatedRemote.status === "running"
          ? "running"
          : updatedRemote.cloudWake?.ok
            ? "dispatched"
            : "queued";
      delete task.waitingReason;
      delete task.error;
      task.updatedAt = nowIso;
      if (updatedRemote.status !== "running" && !updatedRemote.cloudWake?.ok && !task.agentId.startsWith("remote:")) {
        const roster = this.#options.deps?.readRoster
          ? await this.#options.deps.readRoster()
          : await readGrokBotRoster(this.#options.homeDir);
        const agent = roster?.agents.find((item) => item.id === task.agentId) ?? null;
        const labels = agent
          ? [...new Set([agent.name, agent.title].filter((v) => v.trim() !== ""))]
          : [task.agentName];
        const wakePrompt = `请用 u-brain MCP 查看任务 ${task.remoteTaskId} 的新回复并继续`;
        const dispatchOptions: DispatchGuiAppOptions = {
          homeDir: this.#options.homeDir,
          agentId: task.agentId,
          agentLabels: labels,
          verifySelectionOnMatch: labels.length > 0,
        };
        const app = grokAppDef();
        try {
          const sent = this.#options.deps?.dispatch
            ? await this.#options.deps.dispatch(wakePrompt, dispatchOptions)
            : await dispatchToGuiApp(app, wakePrompt, undefined, dispatchOptions);
          task.sentAtMs = sent.sentAtMs;
          task.status = "dispatched";
        } catch {
          task.status = "queued";
        }
      }
      this.#notified.delete(task.id);
      this.#options.onTaskReopened?.(task.id);
      await this.#save().catch(() => undefined);
      const clamped = Math.min(Math.max(Number(waitSeconds), 0), MAX_WAIT_SECONDS);
      if (clamped > 0) return this.#waitUntilSettled(task.id, clamped * 1000);
      return structuredClone(task);
    }

    if (!task.agentId || task.agentId === "current") {
      throw new Error(`任务 ${taskId} 缺少明确的专岗 ID，无法安全追问`);
    }

    const roster = this.#options.deps?.readRoster
      ? await this.#options.deps.readRoster()
      : await readGrokBotRoster(this.#options.homeDir);
    const agent = roster?.agents.find((item) => item.id === task.agentId) ?? null;
    const labels = agent
      ? [...new Set([agent.name, agent.title].filter((v) => v.trim() !== ""))]
      : [task.agentName];

    const baselineSeq = await (this.#options.deps?.readBaselineSeq
      ? this.#options.deps.readBaselineSeq(task.agentId)
      : readGrokBotReplica(task.agentId, this.#options.homeDir).then((r) => r?.maxSeq ?? 0));

    const dispatchOptions: DispatchGuiAppOptions = {
      homeDir: this.#options.homeDir,
      agentId: task.agentId,
      agentLabels: labels,
      verifySelectionOnMatch: labels.length > 0,
    };
    const app = grokAppDef();
    const sent = this.#options.deps?.dispatch
      ? await this.#options.deps.dispatch(clean, dispatchOptions)
      : await dispatchToGuiApp(app, clean, undefined, dispatchOptions);

    const nowIso = new Date(this.#now()).toISOString();
    task.followups.push({ message: clean, at: nowIso, baselineSeq });
    task.baselineSeq = baselineSeq;
    task.sentAtMs = sent.sentAtMs;
    task.status = "dispatched";
    delete task.waitingReason;
    delete task.error;
    task.updatedAt = nowIso;
    this.#notified.delete(task.id);
    this.#replicaStat.delete(task.agentId);
    this.#options.onTaskReopened?.(task.id);
    await this.#save().catch(() => undefined);

    const clamped = Math.min(Math.max(Number(waitSeconds), 0), MAX_WAIT_SECONDS);
    if (clamped > 0) {
      return this.#waitUntilSettled(task.id, clamped * 1000);
    }
    return structuredClone(task);
  }

  async list(limit = 30): Promise<GrokBotTask[]> {
    await this.#ensureLoaded();
    return this.#tasks.slice(0, Math.max(1, Math.min(limit, MAX_TASKS_KEPT))).map((task) => structuredClone(task));
  }

  async get(taskId: string, refresh = false): Promise<GrokBotTask | null> {
    await this.#ensureLoaded();
    const task = this.#tasks.find((item) => item.id === taskId);
    if (!task) return null;
    // 即使已是 done，refresh=true 时仍允许拉取后续新增的多段回复与富媒体产物。
    if (refresh && task.status !== "failed") {
      await this.#refreshOne(task, { force: true });
    }
    return structuredClone(task);
  }

  #shouldPoll(task: GrokBotTask): boolean {
    const updatedMs = Date.parse(task.updatedAt);
    const ageMs = Number.isFinite(updatedMs) ? Math.max(0, this.#now() - updatedMs) : 0;
    if (isActiveStatus(task.status)) {
      // mcp-backed 任务停在 queued/dispatched 超过 24h 后停止后台轮询，仍可手动 get(id, refresh=true)。
      if (task.mode === "mcp-backed" && ageMs > WAITING_POLL_TTL_MS) return false;
      return true;
    }
    if (task.status === "waiting") return ageMs <= WAITING_POLL_TTL_MS;
    if (task.status === "done") return ageMs <= DONE_FOLLOW_WINDOW_MS;
    return false;
  }

  async #waitUntilSettled(taskId: string, budgetMs: number): Promise<GrokBotTask> {
    const sleep = this.#options.deps?.sleep ?? sleepDefault;
    const deadline = this.#now() + budgetMs;
    while (this.#now() < deadline) {
      await sleep(Math.min(WAIT_POLL_MS, Math.max(deadline - this.#now(), 0)));
      const task = this.#tasks.find((item) => item.id === taskId);
      if (!task) throw new Error(`未找到 Grok Bot 任务：${taskId}`);
      await this.#refreshOne(task, { force: true });
      if (task.status === "done" || task.status === "waiting" || task.status === "failed") {
        return structuredClone(task);
      }
    }
    const latest = this.#tasks.find((item) => item.id === taskId);
    if (!latest) throw new Error(`未找到 Grok Bot 任务：${taskId}`);
    return structuredClone(latest);
  }

  /** 刷新所有活跃任务（含观察窗内的 done 任务）的状态并在有新进展时触发置顶提醒。 */
  async pollActiveTasks(): Promise<void> {
    await this.#ensureLoaded();
    const targets = this.#tasks.filter((task) => this.#shouldPoll(task));
    if (targets.length === 0) return;
    if (this.#checking) {
      this.#checkAgain = true;
      return;
    }
    this.#checking = true;
    try {
      for (const task of targets) {
        await this.#refreshOne(task, { force: false });
      }
    } finally {
      this.#checking = false;
      if (this.#checkAgain) {
        this.#checkAgain = false;
        this.#scheduleCheck();
      }
    }
  }

  async #refreshOne(task: GrokBotTask, options: { force: boolean }): Promise<void> {
    if (task.mode === "mcp-backed" && task.remoteTaskId && this.#options.remoteBridge) {
      const remote = await this.#options.remoteBridge.get(task.remoteTaskId).catch(() => null);
      if (!remote) return;
      const previousStatus = task.status;
      let changed = false;
      const nextStatus: GrokBotTaskStatus =
        remote.status === "queued" && task.status === "dispatched" ? "dispatched" : remote.status;
      if (task.status !== nextStatus) {
        task.status = nextStatus;
        changed = true;
      }
      if (remote.question && task.waitingReason !== remote.question) {
        task.waitingReason = remote.question;
        changed = true;
      } else if (remote.status !== "waiting" && task.waitingReason !== undefined) {
        delete task.waitingReason;
        changed = true;
      }
      const nextReplies =
        remote.resultMarkdown && remote.resultMarkdown.trim() !== ""
          ? [remote.resultMarkdown.trim()]
          : remote.summary && remote.summary.trim() !== ""
            ? [remote.summary.trim()]
            : [];
      if (nextReplies.length > 0 && JSON.stringify(nextReplies) !== JSON.stringify(task.replies)) {
        task.replies = nextReplies;
        changed = true;
      }
      const nextArtifacts = mapRemoteArtifacts(remote.artifacts);
      if (nextArtifacts.length > 0 && JSON.stringify(nextArtifacts) !== JSON.stringify(task.artifacts)) {
        task.artifacts = nextArtifacts;
        changed = true;
      }
      if (remote.summary && task.summary !== remote.summary) {
        task.summary = remote.summary;
        changed = true;
      }
      if (!changed) return;
      task.updatedAt = remote.updatedAt || new Date(this.#now()).toISOString();
      const notifyKind =
        task.status === "waiting" ? "waiting" : task.status === "done" || task.status === "failed" ? "done" : null;
      if (notifyKind !== null && previousStatus !== task.status) {
        const fingerprint = `remote:${task.status}:${task.updatedAt}`;
        if (this.#notified.get(task.id) !== fingerprint) {
          this.#notified.set(task.id, fingerprint);
          const body =
            task.status === "waiting"
              ? task.waitingReason ?? "Grok Bot 需要你的确认。"
              : task.summary ?? fallbackSummary(task, "done");
          await this.#save().catch(() => undefined);
          const title =
            task.status === "waiting"
              ? `${task.agentName} 在等你确认`
              : task.status === "failed"
                ? `${task.agentName} 执行失败：${task.title}`
                : `${task.agentName} 已完成：${task.title}`;
          this.#options.onNotice?.({
            task: structuredClone(task),
            kind: notifyKind,
            title: title.slice(0, 80),
            body,
          });
          return;
        }
      }
      await this.#save().catch(() => undefined);
      return;
    }

    if (!task.agentId || task.agentId === "current") return;

    // 真实磁盘模式下按 mtime+size 短路，避免流式写入期对未变化的其它大 blob 反复 JSON.parse。
    if (!options.force && !this.#options.deps?.recover) {
      const cached = this.#replicaStat.get(task.agentId);
      if (cached) {
        try {
          const info = await stat(cached.path);
          if (`${info.mtimeMs}:${info.size}` === cached.sig) return;
        } catch {
          this.#replicaStat.delete(task.agentId);
        }
      }
    }

    let update: GrokBotReplicaUpdate | null;
    if (this.#options.deps?.recover) {
      update = await this.#options.deps.recover(task.agentId, task.baselineSeq, task.sentAtMs);
    } else {
      const replica = await readGrokBotReplica(task.agentId, this.#options.homeDir);
      if (replica) {
        try {
          const info = await stat(replica.path);
          this.#replicaStat.set(task.agentId, { path: replica.path, sig: `${info.mtimeMs}:${info.size}` });
        } catch {
          this.#replicaStat.delete(task.agentId);
        }
      }
      update = await recoverGrokBotReplicaUpdate(
        task.agentId,
        task.baselineSeq,
        task.sentAtMs,
        this.#options.homeDir,
      );
    }
    if (update === null) return;

    const prevReplyCount = task.replies.length;
    const prevArtifactCount = task.artifacts.length;
    const previousStatus = task.status;
    let changed = false;

    if (update.replies.length > 0 && JSON.stringify(update.replies) !== JSON.stringify(task.replies)) {
      task.replies = update.replies;
      changed = true;
    }
    if (update.artifacts.length > 0 && JSON.stringify(update.artifacts) !== JSON.stringify(task.artifacts)) {
      task.artifacts = update.artifacts;
      changed = true;
    }

    if (update.waiting !== null) {
      if (task.status !== "waiting" || task.waitingReason !== update.waiting.summary) {
        task.status = "waiting";
        task.waitingReason = update.waiting.summary;
        changed = true;
      }
    } else if (update.streaming) {
      if (task.status !== "running") {
        task.status = "running";
        delete task.waitingReason;
        changed = true;
      }
    } else if (update.replies.length > 0 || update.artifacts.length > 0) {
      if (task.status !== "done") {
        task.status = "done";
        delete task.waitingReason;
        changed = true;
      }
    } else if (update.hasUserEcho && task.status === "dispatched") {
      task.status = "running";
      changed = true;
    }

    if (!changed) return;
    task.updatedAt = new Date(this.#now()).toISOString();

    const notifyKind =
      task.status === "waiting" ? "waiting" : task.status === "done" ? "done" : null;
    const hasNewOutput =
      task.replies.length > prevReplyCount || task.artifacts.length > prevArtifactCount;
    if (notifyKind !== null && (previousStatus !== task.status || hasNewOutput)) {
      const fingerprint = `${notifyKind}:${update.latestSeq}:${task.replies.length}:${task.artifacts.length}`;
      if (this.#notified.get(task.id) !== fingerprint) {
        this.#notified.set(task.id, fingerprint);
        const body = await this.#summarizeTask(task, notifyKind);
        task.summary = body;
        await this.#save().catch(() => undefined);
        const title =
          notifyKind === "waiting"
            ? `${task.agentName} 在等你确认`
            : `${task.agentName} 已完成：${task.title}`;
        this.#options.onNotice?.({
          task: structuredClone(task),
          kind: notifyKind,
          title: title.slice(0, 80),
          body,
        });
        return;
      }
    }

    await this.#save().catch(() => undefined);
  }

  async #summarizeTask(task: GrokBotTask, kind: "waiting" | "done"): Promise<string> {
    const fallback = fallbackSummary(task, kind);
    const getLlm = this.#options.noticeLlm;
    if (!getLlm) return fallback;
    let llm: Pick<LlmBackend, "complete"> | null = null;
    try {
      llm = await getLlm();
    } catch {
      return fallback;
    }
    if (!llm) return fallback;

    const rawParts = [
      `专岗：${task.agentName}`,
      `原任务：${task.title}`,
      kind === "waiting" && task.waitingReason ? `阻塞原因：${task.waitingReason}` : "",
      task.replies.length > 0 ? `最新回复：\n${task.replies.join("\n\n").slice(0, 3000)}` : "",
      task.artifacts.length > 0 ? `产物清单：\n${artifactLines(task.artifacts).slice(0, 1000)}` : "",
    ].filter((part) => part !== "");

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SUMMARIZE_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      const result = await Promise.race([
        llm
          .complete({
            system:
              "你是 U-Brain 提醒摘要助手。把 Grok Bot 的回复压缩成 1~3 句简洁中文结论（以及下一步建议或需要用户确认的事项），禁止照搬原文，不超过 180 字。",
            user: rawParts.join("\n\n"),
            timeoutMs: SUMMARIZE_TIMEOUT_MS,
            reasoningEffort: "low",
          })
          .catch(() => null),
        timeout,
      ]);
      const text = result?.trim();
      return text && text.length > 0 ? text : fallback;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** 在本机唤起 Grok Bot 窗口（供置顶弹框「打开」按钮调用）。 */
  async openApp(): Promise<void> {
    if (platform() !== "darwin") throw new Error("仅 macOS 支持打开本机 Grok Bot");
    await runExecFile("open", ["-a", "Grok Bot"], { timeout: 5_000 });
  }
}
