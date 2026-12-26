import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { openTty7Terminal, type TerminalOpenOptions, type TerminalSize, type Tty7TerminalEvents, type TerminalConnection } from "./tty7-terminal.js";

/**
 * tty7 会话桥（ADR-0004）：指挥台列出 tty7 里的终端会话、往指定会话发指令、在某个目录新开会话并启动 AI CLI。
 * 列表和启动经 CLI；交互视图经 socket 直连原 pane 的实时终端数据。
 * 真正干活的仍是会话里的 CLI；这里不解析也不保存会话内容。
 */

/** 新建会话时可选的 AI CLI。命令是敲进会话 shell 的，所以用的是用户自己 shell 的 PATH。 */
export interface Tty7Harness {
  id: string;
  label: string;
  /** 空串 = 只开 shell，不启动任何 CLI。 */
  command: string;
}

export const TTY7_HARNESSES: Tty7Harness[] = [
  { id: "claude", label: "Claude Code", command: "claude" },
  { id: "codex", label: "Codex", command: "codex" },
  { id: "gemini", label: "Gemini CLI", command: "gemini" },
  { id: "opencode", label: "OpenCode", command: "opencode" },
  { id: "kimi", label: "Kimi Code", command: "kimi" },
  { id: "grok", label: "Grok", command: "grok" },
  { id: "shell", label: "Shell", command: "" },
];

export interface Tty7Workspace {
  id: string;
  name: string;
  /** 有 GUI 窗口正连着它。 */
  attached: boolean;
}

export interface Tty7Session {
  /** pane 编号，即 tty7 的 %N 地址。 */
  pane: number;
  workspaceId: string;
  workspaceName: string;
  tabId: string;
  /** tty7 给 tab 起的标题（通常是 agent 会话标题或目录名）。 */
  tabLabel: string | null;
  /** 用户手动给 tab 起过名（tty7 的 name）；起过名的标题不被本轮任务名替换。 */
  tabNamed?: boolean;
  /** 最近一轮提醒里模型概括的本轮任务（U-Brain 补上，tty7 不提供）；没有时为空。 */
  task?: string | null;
  /** agent 名（Codex、Claude…）：hooks 上报了用 pane 自己的，否则退回 tty7 在 tab 上识别出的。 */
  agent: string | null;
  cwd: string;
  hibernated: boolean;
  /**
   * 会话里 agent 的状态，由 tty7 的 agent hooks 上报；没装 hooks 或会话是装之前启动的，为 null。
   * pane 级别，比 tab 上的 agent 名更准。
   */
  status: Tty7AgentStatus | null;
  /** 状态附带的一句话（例如在等什么确认）。 */
  statusMessage: string | null;
  /** 只由 tty7 上报。目录和标题不能作为转录的身份。 */
  agentSessionId?: string;
  agentTurn?: number;
  /** agent 当前用的模型，上报了才有。 */
  model: string | null;
}

export type Tty7AgentStatus = "idle" | "working" | "waiting" | "done";
const AGENT_STATUSES: readonly string[] = ["idle", "working", "waiting", "done"];

/** tty7 自己的终端字体设置；内嵌终端默认与它保持一致。 */
export interface Tty7Appearance {
  /** 带引号、逗号分隔的 CSS 字体列表，末尾固定补 monospace。 */
  fontFamily: string;
  /** 限制在 9～24。 */
  fontSize: number;
  /** 限制在 1～2。 */
  lineHeight: number;
}

export interface Tty7SessionsView {
  available: boolean;
  homeDir?: string;
  /** 不可用时的原因（没装、服务没起）。 */
  detail: string;
  workspaces: Tty7Workspace[];
  sessions: Tty7Session[];
  harnesses: Array<Pick<Tty7Harness, "id" | "label">>;
  /** 读自 tty7 的 config.json；读不到或格式不对为 null。 */
  appearance: Tty7Appearance | null;
}

export interface Tty7ScreenView {
  pane: number;
  text: string;
}

export interface Tty7SendInput {
  pane: number;
  /** 要打进去的文字；多行按粘贴整块送达。 */
  text?: string | undefined;
  /** 文字之后按回车。 */
  enter?: boolean | undefined;
  /** 单独的按键（escape、C-c、up…），在文字和回车之后发。 */
  keys?: string[] | undefined;
}

export interface Tty7StartInput {
  cwd: string;
  harness: string;
  /** 放进哪个工作区；缺省用有窗口连着的那个，没有就新建。 */
  workspace?: string | undefined;
}

export interface Tty7StartResult {
  pane: number;
  workspaceId: string;
  tabId: string;
}

export interface Tty7RunOptions {
  stdin?: string;
  timeoutMs?: number;
}

/** 跑一次 tty7 命令，返回 stdout；非零退出抛错（message 用 stderr）。测试注入假的。 */
export type Tty7Runner = (args: string[], options?: Tty7RunOptions) => Promise<string>;

export interface Tty7Options {
  env?: NodeJS.ProcessEnv | undefined;
  runner?: Tty7Runner;
  /** 粘贴图片的落盘目录（缺省系统临时目录下的 you-brain-tty7）；测试注入。 */
  tmpDir?: string | undefined;
  /** 测试用：跳过目录存在性检查和等待。 */
  dirExists?: (path: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  /** tty7 配置目录；缺省取环境变量 TTY7_CONFIG_DIR，再缺省 ~/.config/tty7。测试注入临时目录。 */
  configDir?: string | undefined;
  /** 测试用：替代 `locateTty7` 找 tty7 可执行文件。 */
  locate?: () => Promise<string | null>;
  /** 测试用：替代 `child_process.spawn` 启动事件流进程。 */
  spawnEvents?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 事件流进程退出后隔多久重启；缺省 5 秒。 */
  eventsRestartMs?: number;
  /** 会话列表快照复用多久；缺省 {@link SESSIONS_CACHE_MS}，测试可设 0 关闭。 */
  sessionsCacheMs?: number;
}

const RUN_TIMEOUT_MS = 8_000;
/**
 * 会话列表快照在这么短的时间内直接复用。提醒监视、活动监视、网页和 Telegram 都会读会话列表，
 * 每读一次要起 5～6 个 tty7 进程；共用一份快照，同一时刻的多次读取只跑一轮。
 * 本进程改了会话（新开、关闭、改名）会立即作废快照。
 */
const SESSIONS_CACHE_MS = 1_500;
/** `tty7 events` 进程退出后等这么久再拉起。 */
const EVENTS_RESTART_MS = 5_000;

/**
 * 事件行去掉终端标题后的「会话事实」键；不是 `layout.delta.pane_facts.pane` 事件时为 null。
 * AI CLI 把转圈动画写进终端标题，每秒十来条只有 `osc_title` 不同的事件，会话列表不用这个字段。
 */
function paneFactsKey(line: string): { pane: number; key: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const pane = (value as { layout?: { delta?: { pane_facts?: { pane?: unknown } } } } | null)?.layout?.delta?.pane_facts
    ?.pane;
  if (typeof pane !== "object" || pane === null) return null;
  const { id, osc_title: _title, ...rest } = pane as { id?: unknown; osc_title?: unknown };
  return typeof id === "number" ? { pane: id, key: JSON.stringify(rest) } : null;
}
/** 粘贴之后隔一下再回车：TUI（Claude Code 等）紧跟着粘贴的回车会被当成粘贴内容的一部分。 */
const ENTER_AFTER_PASTE_MS = 200;
/** 新开的 shell 要等到提示符出来再敲命令，最多等这么久。 */
const PROMPT_WAIT_MS = 6_000;
const PROMPT_POLL_MS = 250;
const SCREEN_LINES_MAX = 400;

/** `tty7 send --key` 接受的键名。 */
const KEY_PATTERN =
  /^(enter|return|escape|esc|tab|backtab|shift-tab|space|backspace|delete|up|down|left|right|home|end|pageup|pagedown|[CM]-[\x21-\x7e])$/;

/** 粘贴图片允许的类型 → 文件扩展名；CLI 里 PNG/JPEG 最稳，WebP/GIF 顺带支持。 */
const PASTE_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

/** GUI 启动的 daemon 的 PATH 里通常没有 Homebrew，所以再补几个固定位置。 */
const FALLBACK_BINARIES = [
  "/opt/homebrew/bin/tty7",
  "/usr/local/bin/tty7",
  "/Applications/tty7.app/Contents/MacOS/tty7",
];

export async function locateTty7(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const fromPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir !== "")
    .map((dir) => join(dir, "tty7"));
  for (const candidate of [...fromPath, ...FALLBACK_BINARIES]) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 换下一个位置。
    }
  }
  return null;
}

function spawnRunner(binary: string, env: NodeJS.ProcessEnv): Tty7Runner {
  return (args, options) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(binary, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`tty7 ${args[0] ?? ""} 超时`));
      }, options?.timeoutMs ?? RUN_TIMEOUT_MS);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim().replace(/^tty7:\s*/, "") || `tty7 退出码 ${code}`));
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(options?.stdin ?? "");
    });
}

function parse<T>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

function assertPane(pane: number): string {
  if (!Number.isInteger(pane) || pane < 0) throw new Error("会话编号不正确");
  return `%${pane}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 字体名放进 CSS 引号串前去掉引号和反斜杠，避免破坏字体列表。 */
function quoteFont(name: string): string {
  return `"${name.replace(/["\\]/g, "").trim()}"`;
}

/** 解析 tty7 的 config.json 文本；任何字段缺失或类型不对都返回 null，不猜默认值。 */
export function parseTty7Appearance(text: string): Tty7Appearance | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const config = raw as Record<string, unknown>;
  const family = config.font_family;
  const size = config.font_size;
  const line = config.line_height;
  if (typeof family !== "string" || family.trim() === "") return null;
  if (typeof size !== "number" || !Number.isFinite(size)) return null;
  if (typeof line !== "number" || !Number.isFinite(line)) return null;
  const fallbacks = config.font_fallbacks;
  if (fallbacks !== undefined && !(Array.isArray(fallbacks) && fallbacks.every((item) => typeof item === "string"))) return null;
  const names = [family, ...((fallbacks as string[] | undefined) ?? [])]
    .map((name) => name.replace(/["\\]/g, "").trim())
    .filter((name) => name !== "");
  return {
    fontFamily: [...names.map(quoteFont), "monospace"].join(", "),
    fontSize: clamp(size, 9, 24),
    lineHeight: clamp(line, 1, 2),
  };
}

interface RawWorkspace { id: string; name: string | null; attached: string | null }
interface RawPane { pane: number; workspace: string; tab: string; cwd: string | null; live: boolean; hibernated: boolean }
interface RawAgent {
  pane_id: number;
  agent: string | null;
  state?: { session_id?: string; turns?: number; status?: string; message?: string | null; readout?: { model?: string | null } | null } | null;
}
interface RawTab { id: string; name: string | null; label: string | null; agent: string | null; panes: number[] }

/** `tty7 procs` 里一个进程（只取判断是否在执行用得到的字段）。 */
interface RawProc { pid: number; depth: number; foreground: boolean; cpu_ns: number }
interface RawPort { pid: number }

export type Tty7ActivityValue = Tty7AgentStatus | { status: Tty7AgentStatus; message?: string | null } | null;

interface RawSessionsSnapshot {
  workspaces: Tty7Workspace[];
  panes: RawPane[];
  agents: Map<number, RawAgent>;
  tabs: Map<string, RawTab>;
}

export class Tty7 {
  readonly #options: Tty7Options;
  #runner: Tty7Runner | null;
  #runnerInit: Promise<Tty7Runner> | null = null;
  #inflightSessions: Promise<RawSessionsSnapshot> | null = null;
  #sessionsCache: { at: number; snapshot: RawSessionsSnapshot } | null = null;
  /** 没有 hooks 状态的会话，状态改由终端活动判断（见 activity.ts）；daemon 启动监视时接上。 */
  #activity: ((pane: number) => Tty7ActivityValue) | null = null;

  constructor(options: Tty7Options = {}) {
    this.#options = options;
    this.#runner = options.runner ?? null;
  }

  openTerminal(
    pane: number,
    size: TerminalSize,
    events: Tty7TerminalEvents,
    options?: TerminalOpenOptions,
  ): TerminalConnection {
    return openTty7Terminal({
      pane,
      size,
      events,
      maxReplayBytes: options?.maxReplayBytes,
      reflow: options?.reflow,
      deskHolds: () => this.#deskHolds(pane),
      env: this.#options.env,
    });
  }

  /** 这个会话所在的工作区现在是否开在某个 tty7 窗口里（窗口关掉或退出后 tty7 会清掉这个标记）。 */
  async #deskHolds(pane: number): Promise<boolean> {
    const [workspaces, panes] = await Promise.all([
      this.#workspaces(),
      this.#run(["pane", "ls", "--json"]).then((out) => parse<{ panes: RawPane[] }>(out).panes),
    ]);
    const owner = panes.find((item) => item.pane === pane)?.workspace;
    return workspaces.some((workspace) => workspace.id === owner && workspace.attached);
  }

  /**
   * 订阅 tty7 的事件流（`tty7 events --json`）：每来一行调用一次 `onLine`，只当作「有变化了，
   * 去重读一次会话」的触发；某个会话只改了终端标题的事件（转圈动画）不算变化，不调用。进程退出后隔几秒重启；找不到 tty7 就不启动、不重试。
   * 返回停止函数：不再重启，并杀掉进程。
   */
  events(onLine: () => void): () => void {
    const env = this.#options.env ?? process.env;
    const restartMs = this.#options.eventsRestartMs ?? EVENTS_RESTART_MS;
    let stopped = false;
    let child: ChildProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = (): void => {
      if (stopped) return;
      timer = setTimeout(() => void launch(), restartMs);
      timer.unref?.();
    };

    const launch = async (): Promise<void> => {
      timer = null;
      if (stopped) return;
      let binary: string | null;
      try {
        binary = await (this.#options.locate ?? (() => locateTty7(env)))();
      } catch {
        binary = null;
      }
      if (binary === null || stopped) return;
      let current: ChildProcess;
      try {
        current = (this.#options.spawnEvents ?? ((bin, args, spawnEnv) => spawn(bin, args, { env: spawnEnv, stdio: ["ignore", "pipe", "ignore"] })))(
          binary,
          ["events", "--json"],
          env,
        );
      } catch {
        schedule();
        return;
      }
      child = current;
      current.unref?.();
      let buffer = "";
      /** 每个会话上一次的事实键（见 paneFactsKey）；进程重启后从头记。 */
      const lastFacts = new Map<number, string>();
      current.stdout?.setEncoding?.("utf8");
      current.stdout?.on("data", (chunk: string | Buffer) => {
        buffer += chunk.toString();
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== "") {
            const facts = paneFactsKey(line);
            if (facts === null) {
              onLine();
            } else if (lastFacts.get(facts.pane) !== facts.key) {
              lastFacts.set(facts.pane, facts.key);
              onLine();
            }
          }
          newline = buffer.indexOf("\n");
        }
      });
      let ended = false;
      const onEnd = (): void => {
        if (ended) return;
        ended = true;
        if (child === current) child = null;
        schedule();
      };
      current.on("error", onEnd);
      current.on("close", onEnd);
    };

    void launch();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      child?.kill("SIGTERM");
      child = null;
    };
  }

  async #run(args: string[], options?: Tty7RunOptions): Promise<string> {
    if (!this.#runner) {
      this.#runnerInit ??= (async () => {
        const env = this.#options.env ?? process.env;
        const binary = await locateTty7(env);
        if (!binary) throw new Tty7MissingError();
        this.#runner = spawnRunner(binary, env);
        return this.#runner;
      })().finally(() => {
        this.#runnerInit = null;
      });
      const runner = await this.#runnerInit;
      return runner(args, options);
    }
    return this.#runner(args, options);
  }

  #sleep(ms: number): Promise<void> {
    return (this.#options.sleep ?? ((wait) => new Promise((resolve) => setTimeout(resolve, wait))))(ms);
  }

  async #workspaces(): Promise<Tty7Workspace[]> {
    const raw = parse<{ workspaces: RawWorkspace[] }>(await this.#run(["ws", "ls", "--json"]));
    return raw.workspaces.map((item) => ({ id: item.id, name: item.name ?? item.id.slice(0, 8), attached: item.attached !== null }));
  }

  #querySessionsSnapshot(): Promise<RawSessionsSnapshot> {
    if (this.#inflightSessions) return this.#inflightSessions;
    const cacheMs = this.#options.sessionsCacheMs ?? SESSIONS_CACHE_MS;
    const cached = this.#sessionsCache;
    if (cached !== null && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.snapshot);
    const task = (async (): Promise<RawSessionsSnapshot> => {
      const [workspaces, panes, agentList] = await Promise.all([
        this.#workspaces(),
        this.#run(["pane", "ls", "--json"]).then((out) => parse<{ panes: RawPane[] }>(out).panes),
        // 状态是锦上添花：拿不到不影响列会话。
        this.#run(["agents", "--json"])
          .then((out) => parse<{ agents: RawAgent[] }>(out).agents)
          .catch(() => [] as RawAgent[]),
      ]);
      const liveWorkspaces = new Set<string>();
      for (const pane of panes) {
        if (pane.live) liveWorkspaces.add(pane.workspace);
      }
      const tabLists = await Promise.all(
        workspaces
          .filter((workspace) => liveWorkspaces.has(workspace.id))
          .map((workspace) =>
            this.#run(["tab", "ls", workspace.id, "--json"])
              .then((out) => parse<{ tabs: RawTab[] }>(out).tabs)
              .catch(() => [] as RawTab[]),
          ),
      );
      const tabs = new Map<string, RawTab>();
      for (const tab of tabLists.flat()) tabs.set(tab.id, tab);
      const agents = new Map(agentList.map((agent) => [agent.pane_id, agent]));
      return { workspaces, panes, agents, tabs };
    })();
    this.#inflightSessions = task;
    void task
      .then((snapshot) => {
        if (this.#inflightSessions === task) this.#sessionsCache = { at: Date.now(), snapshot };
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#inflightSessions === task) this.#inflightSessions = null;
      });
    return task;
  }

  /** 本进程改了会话之后调用：下次读取不复用旧快照，也不复用正在进行、可能早于改动的那一轮。 */
  #invalidateSessions(): void {
    this.#sessionsCache = null;
    this.#inflightSessions = null;
  }

  setActivity(provider: ((pane: number) => Tty7ActivityValue) | null): void {
    this.#activity = provider;
  }

  /** 一个会话的进程树，用来判断它是不是在执行。 */
  async procs(pane: number): Promise<{
    atPrompt: boolean;
    procs: Array<{ pid: number; depth: number; foreground: boolean; cpuNs: number; server: boolean }>;
  }> {
    const out = await this.#run(["procs", assertPane(pane), "--json"]);
    const raw = parse<{ procs: RawProc[]; ports?: RawPort[] | null; context?: { at_prompt?: boolean } | null }>(out);
    // 监听端口的进程是会话里跑着的服务（开发服务器、后端应用），活动判断要把它和 AI CLI 本身分开。
    const servers = new Set((raw.ports ?? []).map((port) => port.pid));
    return {
      atPrompt: raw.context?.at_prompt === true,
      procs: raw.procs.map((proc) => ({
        pid: proc.pid,
        depth: proc.depth,
        foreground: proc.foreground,
        cpuNs: proc.cpu_ns,
        server: servers.has(proc.pid),
      })),
    };
  }

  /**
   * 全部会话。tty7 没装或服务没起时 available=false，不抛错（面板要能显示原因）。
   * `withActivity: false` 只给 hooks 上报的状态（活动监视自己用，避免自己读自己）。
   */
  async sessions(options: { withActivity?: boolean; fresh?: boolean } = {}): Promise<Tty7SessionsView> {
    if (options.fresh) this.#invalidateSessions();
    const activity = options.withActivity === false ? null : this.#activity;
    const harnesses = TTY7_HARNESSES.map(({ id, label }) => ({ id, label }));
    const appearanceTask = this.#appearance();
    try {
      const [{ workspaces, panes, agents, tabs }, appearance] = await Promise.all([
        this.#querySessionsSnapshot(),
        appearanceTask,
      ]);
      const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
      const sessions = panes
        .filter((pane) => pane.live)
        .map((pane): Tty7Session => {
          const tab = tabs.get(pane.tab);
          const agent = agents.get(pane.pane);
          const status = agent?.state?.status;
          const hasHookStatus = status !== undefined && AGENT_STATUSES.includes(status);
          const derived = !hasHookStatus && !pane.hibernated ? (activity?.(pane.pane) ?? null) : null;
          const derivedStatus = typeof derived === "string" ? derived : (derived?.status ?? null);
          const derivedMessage = typeof derived === "object" && derived !== null ? (derived.message ?? null) : null;
          return {
            pane: pane.pane,
            workspaceId: pane.workspace,
            workspaceName: names.get(pane.workspace) ?? "",
            tabId: pane.tab,
            tabLabel: tab?.name ?? tab?.label ?? null,
            tabNamed: typeof tab?.name === "string" && tab.name !== "",
            agent: agent?.agent ?? tab?.agent ?? null,
            cwd: pane.cwd ?? "",
            hibernated: pane.hibernated,
            status: hasHookStatus ? (status as Tty7AgentStatus) : derivedStatus,
            ...(agent?.state?.session_id ? { agentSessionId: agent.state.session_id } : {}),
            ...(typeof agent?.state?.turns === "number" ? { agentTurn: agent.state.turns } : {}),
            statusMessage: agent?.state?.message ?? derivedMessage,
            model: agent?.state?.readout?.model ?? null,
          };
        });
      return { available: true, detail: "", homeDir: homedir(), workspaces, sessions, harnesses, appearance };
    } catch (error) {
      const appearance = await appearanceTask;
      const detail =
        error instanceof Tty7MissingError ? "没有找到 tty7 命令" : error instanceof Error ? error.message : String(error);
      return { available: false, detail, workspaces: [], sessions: [], harnesses, appearance };
    }
  }

  async #appearance(): Promise<Tty7Appearance | null> {
    const env = this.#options.env ?? process.env;
    const dir = this.#options.configDir ?? (env.TTY7_CONFIG_DIR ? env.TTY7_CONFIG_DIR : join(homedir(), ".config", "tty7"));
    try {
      return parseTty7Appearance(await readFile(join(dir, "config.json"), "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * 改 pane 所在 tab 的名字（tty7 里的名字是 tab 级的）。
   * 名字放在 `--` 之后，以 - 开头也不会被当成选项。
   */
  async rename(pane: number, name: string): Promise<void> {
    assertPane(pane);
    if (name.trim() === "") throw new Error("名字不能为空");
    const view = await this.sessions();
    if (!view.available) throw new Error(view.detail);
    const session = view.sessions.find((item) => item.pane === pane);
    if (!session) throw new Error(`找不到会话 %${pane}`);
    await this.#run(["tab", "rename", session.tabId, "--json", "--", name]);
    this.#invalidateSessions();
  }

  /** 会话当前屏幕的纯文本（最后 lines 行）。capture 是 tty7 里最贵的命令（~300ms），只跑一次。 */
  async screen(pane: number, lines = 120): Promise<Tty7ScreenView> {
    const tail = Math.max(1, Math.min(SCREEN_LINES_MAX, Math.floor(lines)));
    const out = await this.#run(["capture", assertPane(pane), "--plain", "--tail", String(tail), "--json"]);
    return { pane, text: parse<{ text: string }>(out).text };
  }

  /** 只关闭指定 pane，挂断其中的 shell；同一 tab 的其他 pane 保留。 */
  async delete(pane: number): Promise<void> {
    await this.#run(["pane", "close", assertPane(pane), "--json"]);
    this.#invalidateSessions();
  }

  async send(input: Tty7SendInput): Promise<void> {
    const target = assertPane(input.pane);
    const keys = input.keys ?? [];
    for (const key of keys) {
      if (!KEY_PATTERN.test(key)) throw new Error(`不支持的按键：${key}`);
    }
    const text = input.text ?? "";
    if (text === "" && input.enter !== true && keys.length === 0) throw new Error("没有要发送的内容");
    if (text !== "") {
      // 文字走 stdin：不出现在 ps 里，也不用考虑 shell 转义；--paste 让多行整块到达而不是逐行执行。
      await this.#run(["send", target, "--paste", "--stdin", "--json"], { stdin: text });
    }
    if (input.enter === true) {
      if (text !== "") await this.#sleep(ENTER_AFTER_PASTE_MS);
      await this.#run(["send", target, "--enter", "--json"]);
    }
    if (keys.length > 0) {
      await this.#run(["send", target, ...keys.flatMap((key) => ["--key", key]), "--json"]);
    }
  }

  /** 在 cwd 新开一个 tab，等 shell 提示符出来后敲入所选 CLI 的启动命令。 */
  async start(input: Tty7StartInput): Promise<Tty7StartResult> {
    const harness = TTY7_HARNESSES.find((item) => item.id === input.harness);
    if (!harness) throw new Error(`未知的 AI CLI：${input.harness}`);
    const cwd = input.cwd.trim();
    if (!isAbsolute(cwd)) throw new Error("路径要写绝对路径");
    const exists = this.#options.dirExists ?? defaultDirExists;
    if (!(await exists(cwd))) throw new Error(`目录不存在：${cwd}`);

    const workspaceId = input.workspace ?? (await this.#defaultWorkspace());
    const created = parse<{ tab: string; pane: number }>(
      await this.#run(["tab", "new", workspaceId, "--cwd", cwd, "--json"]),
    );
    this.#invalidateSessions();
    if (harness.command !== "") {
      await this.#waitForPrompt(created.pane);
      await this.#run(["send", assertPane(created.pane), "--stdin", "--json"], { stdin: harness.command });
      await this.#run(["send", assertPane(created.pane), "--enter", "--json"]);
    }
    return { pane: created.pane, workspaceId, tabId: created.tab };
  }

  async #defaultWorkspace(): Promise<string> {
    const workspaces = await this.#workspaces();
    const picked = workspaces.find((workspace) => workspace.attached) ?? workspaces[0];
    if (picked) return picked.id;
    const id = parse<{ id: string }>(await this.#run(["ws", "new", "--json"])).id;
    this.#invalidateSessions();
    return id;
  }

  /**
   * 把粘贴的图片写成本机文件，返回绝对路径：tty7 只能发文本，
   * 图片以路径的形式进指令，会话里的 CLI（Claude Code、Codex 等）自己按路径读图。
   */
  async saveImagePaste(data: Uint8Array, contentType: string): Promise<string> {
    const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const ext = PASTE_IMAGE_EXTENSIONS[type];
    if (ext === undefined) throw new Error(`不支持的图片类型：${contentType}`);
    const dir = this.#options.tmpDir ?? join(tmpdir(), "you-brain-tty7");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}${ext}`);
    await writeFile(file, data);
    return file;
  }

  /** 等不到也照发：输入会留在 pty 缓冲里，shell 起来后照样执行。 */
  async #waitForPrompt(pane: number): Promise<void> {
    const deadline = Date.now() + PROMPT_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        const procs = parse<{ context?: { at_prompt?: boolean } }>(await this.#run(["procs", assertPane(pane), "--json"]));
        if (procs.context?.at_prompt === true) return;
      } catch {
        // pane 刚建好时探测可能失败，继续等。
      }
      await this.#sleep(PROMPT_POLL_MS);
    }
  }
}

class Tty7MissingError extends Error {
  constructor() {
    super("没有找到 tty7 命令");
  }
}

async function defaultDirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
