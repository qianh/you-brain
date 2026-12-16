import { execFile } from "node:child_process";
import { platform } from "node:os";
import { promisify } from "node:util";

import {
  readGrokBotReplica,
  readGrokBotSelectedAgentId,
  readGrokBotTranscripts,
  type GrokBotArtifact,
  type GrokBotWaitingSignal,
} from "../adapters/grok-bot.js";
import { runAxScript, type AxFailureCode, type AxRunner } from "./gui-ax.js";

const run = promisify(execFile);

/** 探测类命令一律带超时，osascript 首次唤起 System Events 可能卡住。 */
const PROBE_TIMEOUT_MS = 4_000;
/** 探测要遍历一次界面结构；投递还要等发送按钮和输入框清空。 */
const AX_PROBE_TIMEOUT_MS = 8_000;
const AX_SELECT_TIMEOUT_MS = 10_000;
const AX_SEND_TIMEOUT_MS = 30_000;
const DEFAULT_SWITCH_WAIT_MS = 3_000;
const SWITCH_POLL_MS = 150;

/** 同一个 GUI App 的投递严格串行，避免并发派活互相覆盖草稿或抢占侧栏切换。 */
const dispatchLocks = new Map<string, Promise<void>>();

async function withAppLock<T>(appId: string, task: () => Promise<T>): Promise<T> {
  const previous = dispatchLocks.get(appId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  dispatchLocks.set(appId, chained);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (dispatchLocks.get(appId) === chained) dispatchLocks.delete(appId);
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe(cmd: string, args: string[]): ReturnType<typeof run> {
  return run(cmd, args, { timeout: PROBE_TIMEOUT_MS }) as ReturnType<typeof run>;
}

/**
 * GUI App 通用桥（ADR-0002）：辅助功能 API 投递任务 + 采集适配器回收结果。
 * 一座桥管所有本机 GUI App；每个 App 只需要一份定义。
 */
export interface GuiAppDef {
  id: string;
  displayName: string;
  /** pgrep -x 的名字。 */
  processName: string;
  bundleId: string;
  recoverable: boolean;
}

export const GUI_APPS: GuiAppDef[] = [
  {
    id: "grok-bot",
    displayName: "Grok Bot",
    processName: "Grok Bot",
    bundleId: "com.anysphere.sand",
    recoverable: true,
  },
  {
    id: "muse",
    displayName: "Muse",
    processName: "Muse",
    bundleId: "com.meta.endo",
    // Muse 的会话落盘格式未逆，投递后暂无自动回收。
    recoverable: false,
  },
];

function axFailureMessage(app: GuiAppDef, code: AxFailureCode, detail?: string): string {
  const name = app.displayName;
  switch (code) {
    case "not_running":
      return "App 未运行";
    case "no_permission":
      return "需要授予 U-Brain「辅助功能」权限（系统设置 → 隐私与安全性）";
    case "no_window":
      return `没能打开 ${name} 的窗口，请手动打开后再试`;
    case "no_composer":
      return `${name} 当前版本的输入框没有开放给辅助功能，无法静默投递`;
    case "agent_not_found":
      return `没能在 ${name} 侧栏找到指定专岗（可能被折叠在分组里或名称已变更），已停止投递`;
    case "agent_switch_failed":
      return `尝试切换 ${name} 专岗失败，为避免发错对话已停止投递`;
    case "draft":
      return `${name} 的输入框里有未发送的内容，为避免覆盖已停止投递`;
    case "no_focus":
      return `没能把 ${name} 窗口内的光标移到输入框（可能开着弹窗或其他页面），任务没有发出`;
    case "write_failed":
      return `${name} 的输入框不接受写入，任务没有发出`;
    case "not_cleared":
      return `已触发发送，但 ${name} 没有确认收到（输入框没有变空），任务可能没有发出；请到 App 里确认后再决定是否重发`;
    case "script":
      return `投递失败：${detail ?? "未知错误"}`;
  }
}

export function guiAppById(id: string): GuiAppDef | undefined {
  return GUI_APPS.find((app) => app.id === id);
}

function isMac(): boolean {
  return platform() === "darwin";
}

/** 进程是否在跑(一次 pgrep,毫秒级)。 */
export async function appRunning(app: GuiAppDef): Promise<boolean> {
  try {
    await probe("pgrep", ["-x", app.processName]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 辅助功能权限探测。不能用“读 System Events 进程列表”判断：
 * 那只需要自动化权限，没有辅助功能时也会成功。
 */
export async function accessibilityGranted(): Promise<boolean> {
  if (!isMac()) return false;
  try {
    const { stdout } = await probe("osascript", [
      "-l",
      "JavaScript",
      "-e",
      'ObjC.import("ApplicationServices"); $.AXIsProcessTrusted()',
    ]);
    return String(stdout).trim() === "true";
  } catch {
    return false;
  }
}

export interface GuiAppStatus {
  id: string;
  displayName: string;
  available: boolean;
  detail: string;
}

export async function guiAppStatus(
  app: GuiAppDef,
  /** 多个 App 一起探测时共用同一次辅助功能权限检测(osascript 要几百毫秒)。 */
  accessibility: () => Promise<boolean> = accessibilityGranted,
  deps: { running?: (app: GuiAppDef) => Promise<boolean>; ax?: AxRunner } = {},
): Promise<GuiAppStatus> {
  const view = (available: boolean, detail: string): GuiAppStatus => ({
    id: app.id,
    displayName: app.displayName,
    available,
    detail,
  });
  if (!isMac()) return view(false, "仅支持 macOS");
  if (!(await (deps.running ?? appRunning)(app))) return view(false, axFailureMessage(app, "not_running"));
  if (!(await accessibility())) return view(false, axFailureMessage(app, "no_permission"));
  const probed = await (deps.ax ?? runAxScript)(
    { action: "probe", bundleId: app.bundleId, windowTitle: app.displayName },
    AX_PROBE_TIMEOUT_MS,
  );
  if (!probed.ok) return view(false, axFailureMessage(app, probed.code, probed.detail));
  if (!probed.hasWindow) return view(true, "就绪（窗口未打开，发送时会自动打开）");
  if (!probed.hasComposer) return view(false, axFailureMessage(app, "no_composer"));
  return view(true, "就绪");
}

export interface GuiDispatchResult {
  sentAtMs: number;
  switchedAgent?: boolean;
}

export interface DispatchGuiAppOptions {
  /** 指定目标专岗 ID（仅对支持多专岗的 App 生效，如 grok-bot）。 */
  agentId?: string;
  /** 侧栏切换时用于匹配目标专岗的候选标签（name / title）。 */
  agentLabels?: string[];
  /** 即使落盘选区已是目标专岗，也在发送前通过侧栏幂等点选做一次界面核对，防落盘滞后。 */
  verifySelectionOnMatch?: boolean;
  homeDir?: string;
  waitSwitchMs?: number;
  readSelected?: () => Promise<string | null>;
}

/**
 * 静默投递：直接写 App 的输入框，再把回车只发给该进程（见 gui-ax.ts）。
 * 指定 agentId 时先校验当前选中专岗；未命中则切侧栏并确认落盘选区变更后才发送，
 * 绝不盲发给错的对话。同一 App 内严格串行互斥。
 */
export async function dispatchToGuiApp(
  app: GuiAppDef,
  prompt: string,
  ax: AxRunner = runAxScript,
  options: DispatchGuiAppOptions = {},
): Promise<GuiDispatchResult> {
  if (!isMac()) throw new Error("GUI App 桥仅支持 macOS");
  return withAppLock(app.id, async () => {
    let switchedAgent = false;
    if (options.agentId && app.id === "grok-bot") {
      const readSelected = options.readSelected ?? (() => readGrokBotSelectedAgentId(options.homeDir));
      const labels = (options.agentLabels ?? []).map((item) => item.trim()).filter((item) => item !== "");
      const current = await readSelected();
      // 落盘 selection.last-agent 可能落后于用户刚切过的界面，也可能因刚切过去尚未落盘：
      // 用 Cmd+K 快速切换（若当前界面标题已是目标专岗则会瞬间直接返回 ok + activeTitle），
      // 并在切换后用 activeTitle 或落盘 selection.last-agent 双重确认。
      const needSelect = current !== options.agentId || (labels.length > 0 && options.verifySelectionOnMatch === true);
      if (needSelect) {
        if (labels.length === 0) {
          throw new Error(axFailureMessage(app, "agent_not_found"));
        }
        const selected = await ax(
          {
            action: "select-agent",
            bundleId: app.bundleId,
            windowTitle: app.displayName,
            selectLabels: labels,
          },
          AX_SELECT_TIMEOUT_MS,
        );
        if (!selected.ok) {
          throw new Error(axFailureMessage(app, selected.code, selected.detail));
        }
        const titleConfirmed =
          typeof selected.activeTitle === "string" &&
          labels.some((label) => label.trim().toLowerCase() === selected.activeTitle!.trim().toLowerCase());
        if (!titleConfirmed) {
          const deadline = Date.now() + (options.waitSwitchMs ?? DEFAULT_SWITCH_WAIT_MS);
          let confirmed = (await readSelected()) === options.agentId;
          while (!confirmed && Date.now() < deadline) {
            await sleepMs(SWITCH_POLL_MS);
            confirmed = (await readSelected()) === options.agentId;
          }
          if (!confirmed) {
            throw new Error(axFailureMessage(app, "agent_switch_failed"));
          }
        }
        if (current !== options.agentId) switchedAgent = true;
      }
    }
    const sentAtMs = Date.now();
    const sendLabels =
      options.agentId && app.id === "grok-bot"
        ? (options.agentLabels ?? []).map((item) => item.trim()).filter((item) => item !== "")
        : [];
    const result = await ax(
      {
        action: "send",
        bundleId: app.bundleId,
        windowTitle: app.displayName,
        text: prompt,
        ...(sendLabels.length > 0 ? { selectLabels: sendLabels } : {}),
      },
      AX_SEND_TIMEOUT_MS,
    );
    if (!result.ok) throw new Error(axFailureMessage(app, result.code, result.detail));
    return switchedAgent ? { sentAtMs, switchedAgent } : { sentAtMs };
  });
}

export interface GrokBotReplicaUpdate {
  replies: string[];
  artifacts: GrokBotArtifact[];
  waiting: GrokBotWaitingSignal | null;
  streaming: boolean;
  latestSeq: number;
  hasUserEcho: boolean;
}

/**
 * 按 agentId + baselineSeq 精确回收某一轮任务的回复、富媒体产物与等待阻塞信号。
 * 相比全目录时间戳扫描，避免多专岗并发时的跨对话串扰，也不会把未完成的流式输出误判为结束。
 */
export async function recoverGrokBotReplicaUpdate(
  agentId: string,
  baselineSeq: number | null,
  sinceMs: number,
  homeDir?: string,
): Promise<GrokBotReplicaUpdate | null> {
  const replica = await readGrokBotReplica(agentId, homeDir);
  if (replica === null) return null;

  const afterBaseline = replica.entries.filter((entry) => {
    if (baselineSeq !== null && entry.seq !== null) return entry.seq > baselineSeq;
    return entry.atMs !== null && entry.atMs >= sinceMs - 5_000;
  });

  const userIndex = afterBaseline.findIndex((entry) => entry.role === "user");
  const tail = userIndex >= 0 ? afterBaseline.slice(userIndex + 1) : afterBaseline;
  // 遇到用户后续又发出的下一条消息即截断，不把下一轮手动对话混进本次任务。
  const nextUserOffset = tail.findIndex((entry) => entry.role === "user");
  const slice = nextUserOffset >= 0 ? tail.slice(0, nextUserOffset) : tail;

  const replies: string[] = [];
  const artifacts: GrokBotArtifact[] = [];
  let waiting: GrokBotWaitingSignal | null = null;
  let streaming = false;

  for (const entry of slice) {
    if (entry.role !== "assistant") continue;
    if (entry.isStreaming) streaming = true;
    if (entry.text !== null && !entry.isStreaming) replies.push(entry.text);
    if (entry.artifacts.length > 0) artifacts.push(...entry.artifacts);
    if (entry.waiting !== null) waiting = entry.waiting;
  }

  return {
    replies,
    artifacts,
    waiting,
    streaming,
    latestSeq: replica.maxSeq,
    hasUserEcho: userIndex >= 0,
  };
}

/**
 * 投递后回收 App 里的新回复（grok-bot：读本地落盘转录）。
 * 只看 sinceMs 之后收到过用户消息的对话，且只取那条消息之后的回复：
 * 其它 Bot 会自动发消息，不能当成这次任务的回复。返回按时间正序的 assistant 文本。
 */
export async function recoverGuiAppReplies(
  app: GuiAppDef,
  sinceMs: number,
  homeDir?: string,
): Promise<string[]> {
  if (!app.recoverable) return [];
  if (app.id === "grok-bot") {
    const transcripts = await readGrokBotTranscripts(homeDir);
    const replies: Array<{ atMs: number; text: string }> = [];
    for (const transcript of transcripts) {
      const asked = transcript.turns.findIndex(
        (turn) => turn.role === "user" && turn.atMs !== null && turn.atMs >= sinceMs - 5_000,
      );
      if (asked < 0) continue;
      for (const turn of transcript.turns.slice(asked + 1)) {
        if (turn.role !== "assistant" || turn.atMs === null) continue;
        replies.push({ atMs: turn.atMs, text: turn.text });
      }
    }
    replies.sort((left, right) => left.atMs - right.atMs);
    return replies.map((reply) => reply.text);
  }
  return [];
}
