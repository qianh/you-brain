import { randomUUID } from "node:crypto";

import type { NoticeSummary } from "./notice-summary.js";
import type { Tty7Session, Tty7SessionsView } from "./tty7.js";

/**
 * 终端会话提醒：某个会话从「工作中」变成「等你回复」或「已完成」时记一条。
 * 状态来自 tty7 的 agent hooks 或终端进程/屏幕活动监测（activity.ts）。
 * daemon 负责产生、收口过时条目并提供确认关闭接口；桌面壳弹系统通知并拉起置顶弹框。
 */
export interface ExternalNoticeTarget {
  appId: "grok-bot" | "mission";
  agentId: string;
  taskId: string;
}

export interface SessionNotice {
  stamp?: string;
  /** 从 1 递增；取的一方记住最大的 seq，只处理比它大的。 */
  seq: number;
  pane: number;
  kind: "waiting" | "done";
  /** open = 待处理（在置顶弹框队列里展示）；closed = 已确认、已跳转或会话状态已推进。 */
  status: "open" | "closed";
  /** 缺省为 tty7 终端会话；外部来源（如 grok-bot）不参与 tty7 pane 存活对账。 */
  source?: "tty7" | "grok-bot" | "mission";
  externalTarget?: ExternalNoticeTarget;
  sessionName: string;
  /** 这一轮在做的事（模型从屏幕概括，每轮都变）；没有时界面退回 sessionName。 */
  task?: string;
  agent: string | null;
  cwd: string;
  title: string;
  body: string;
  at: string;
}

export interface ExternalNoticeDraft {
  source: "grok-bot" | "mission";
  externalTarget: ExternalNoticeTarget;
  kind: "waiting" | "done";
  sessionName: string;
  task?: string;
  agent: string;
  title: string;
  body: string;
}

export interface SessionNoticeDismissInput {
  seq?: number | undefined;
  pane?: number | undefined;
  /** 用户点了「忽略」：这个会话之后不再提醒，直到会话关闭（daemon 重启也会恢复）。 */
  mute?: boolean | undefined;
}

export interface SessionNoticeList {
  /** 本次 daemon 运行的随机串；变了说明 daemon 重启过，seq 要从头算。 */
  epoch: string;
  latest: number;
  notices: SessionNotice[];
}

/** 偏好键：值为 "0" 表示关闭会话提醒，其余（含不存在）为开。 */
export const TERMINAL_NOTIFY_PREF_KEY = "you-brain.deck.terminal-notify";

const NOTICES_KEPT = 50;
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_DEBOUNCE_MS = 300;
/**
 * 事件触发的两次读取至少间隔这么久。AI CLI 的转圈动画每秒改十来次终端标题，每次都是一条事件；
 * 一次读取要起 5～6 个 tty7 进程，不限频就会一轮接一轮地读，daemon 和 tty7 一直忙。
 */
const DEFAULT_MIN_READ_GAP_MS = 2_000;
const DEFAULT_SUMMARIZE_TIMEOUT_MS = 45_000;
/** 网页每 5 秒报一次正在看的会话；超过这么久没更新就当没人在看。 */
const VIEWING_TTL_MS = 15_000;

function baseName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

/** 会话名：与网页的 `sessionTitle`（apps/web/src/pages/deck-tty7-sessions.ts）规则一致。 */
export function sessionTitle(session: Pick<Tty7Session, "pane" | "tabLabel" | "cwd">): string {
  return session.tabLabel ?? (session.cwd === "" ? `%${session.pane}` : baseName(session.cwd));
}

export type SessionNoticeDraft = Pick<
  SessionNotice,
  "stamp" | "pane" | "kind" | "sessionName" | "agent" | "cwd" | "title" | "body"
>;

/**
 * 比较前后两次快照，产生这一轮的提醒。
 * `previous` 为 null 是第一次快照，只建立基线、不提醒（重启后不补弹）。
 * 只有「上一次是 working、这一次是 waiting 或 done」才提醒；正在看的会话和已忽略的会话不提醒。
 */
export function diffNotices(
  previous: ReadonlyMap<number, string | null> | null,
  sessions: readonly Tty7Session[],
  viewing: number | null,
  muted: ReadonlySet<number> = new Set(),
): SessionNoticeDraft[] {
  if (previous === null) return [];
  const result: SessionNoticeDraft[] = [];
  for (const session of sessions) {
    if (previous.get(session.pane) !== "working") continue;
    if (session.status !== "waiting" && session.status !== "done") continue;
    if (session.pane === viewing || muted.has(session.pane)) continue;
    const name = sessionTitle(session);
    result.push({
      pane: session.pane,
      kind: session.status,
      sessionName: name,
      agent: session.agent,
      cwd: session.cwd,
      title: session.status === "waiting" ? `${name} 在等你回复` : `${name} 已完成`,
      body: session.statusMessage ?? "",
    });
  }
  return result;
}

/**
 * 根据最新会话快照收口已过时的待处理提醒，返回是否有状态变化：
 * - 会话已关闭（不在 sessions 里）→ 关闭
 * - 用户正在整屏看这个会话（pane === viewing）→ 关闭
 * - waiting 提醒：会话不再处于 waiting（用户已在终端回复、继续执行或已结束）→ 关闭
 * - done 提醒：会话重新进入 working（开始了新任务）→ 关闭（停在 done 或 idle 时保留，等用户确认）
 */
export function reconcileOpenNotices(
  notices: SessionNotice[],
  sessions: readonly Tty7Session[],
  viewing: number | null,
): boolean {
  const byPane = new Map(sessions.map((session) => [session.pane, session]));
  let changed = false;
  for (const notice of notices) {
    if (notice.status !== "open") continue;
    if (notice.source !== undefined && notice.source !== "tty7") continue;
    const current = byPane.get(notice.pane);
    const stale =
      current === undefined ||
      notice.pane === viewing ||
      (notice.kind === "waiting" && current.status !== "waiting") ||
      (notice.kind === "done" && current.status === "working");
    if (stale) {
      notice.status = "closed";
      changed = true;
    }
  }
  return changed;
}

export interface SessionNoticeWatcherOptions {
  sessions(): Promise<Tty7SessionsView>;
  /** 订阅 tty7 的事件流：每来一行调用一次 onLine，返回取消订阅的函数。 */
  subscribe(onLine: () => void): () => void;
  /** 总开关；为假时照常更新快照，但不产生条目（重新打开后也不补发关闭期间的变化）。 */
  enabled(): Promise<boolean>;
  /** 产生了新条目。 */
  stamp?(session: Tty7Session): Promise<string>;
  onNotice(): void;
  /**
   * 把提醒正文写成分析后的结论和建议（读屏幕交给模型）。返回 null 或抛错时用会话自报的状态兜底。
   * 提供时，提醒等分析完成（或超时）后才记下，系统通知和弹框一出来就是分析后的内容。
   */
  summarize?(draft: SessionNoticeDraft): Promise<NoticeSummary | null>;
  /** 等分析的上限，超时就用兜底正文先记下。 */
  summarizeTimeoutMs?: number;
  now?(): number;
  pollMs?: number;
  debounceMs?: number;
  /** 事件触发的两次读取的最小间隔，默认 {@link DEFAULT_MIN_READ_GAP_MS}。 */
  minReadGapMs?: number;
}

export class SessionNoticeWatcher {
  readonly #options: SessionNoticeWatcherOptions;
  readonly #epoch = randomUUID();
  #snapshot: Map<number, string | null> | null = null;
  #notices: SessionNotice[] = [];
  #seq = 0;
  readonly #pendingMissions = new Map<string, { version: number; timer: ReturnType<typeof setTimeout> }>();
  #viewing: { pane: number; at: number } | null = null;
  #started = false;
  #unsubscribe: (() => void) | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #debounceTimer: ReturnType<typeof setTimeout> | null = null;
  #reading = false;
  #again = false;
  /** 上一次开始读取的时刻；没读过为 null。 */
  #lastReadAt: number | null = null;
  /** 正在分析、还没记下的会话；同一会话分析期间再次触发不重复分析。 */
  readonly #summarizing = new Set<number>();
  /** 用户点了「忽略」的会话；会话关闭后移除（pane 编号可能被新会话复用）。 */
  readonly #muted = new Set<number>();
  /** 用户点了「忽略」的外部任务（按 taskId 屏蔽，避免永久静音整个专岗）。 */
  readonly #mutedExternal = new Set<string>();
  /** 每个会话最近一轮的任务名（来自提醒分析），会话列表用它做标题。 */
  readonly #tasks = new Map<number, string>();

  constructor(options: SessionNoticeWatcherOptions) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#unsubscribe = this.#options.subscribe(() => this.#schedule());
    this.#pollTimer = setInterval(() => void this.#read(), this.#options.pollMs ?? DEFAULT_POLL_MS);
    this.#pollTimer.unref?.();
    // 马上读一次建立基线，之后的变化才能和它比较。
    void this.#read();
  }

  stop(): void {
    for (const entry of this.#pendingMissions.values()) clearTimeout(entry.timer);
    this.#pendingMissions.clear();
    this.#started = false;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#pollTimer !== null) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
    if (this.#debounceTimer !== null) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = null;
  }

  /** 外部（终端活动监视）发现状态变了，尽快读一次。 */
  poke(): void {
    this.#schedule();
  }

  /** 网页上报正在整屏看的会话；null 表示没在看。15 秒不更新自动失效，并立即收口该会话的待处理提醒。 */
  setViewing(pane: number | null): void {
    this.#viewing = pane === null ? null : { pane, at: this.#now() };
    if (pane !== null) {
      this.dismiss({ pane });
    }
  }

  /** 用户在置顶弹框里确认、忽略或跳转到终端后关闭对应提醒；忽略（mute）时这个会话之后也不再提醒。 */
  dismiss(input: SessionNoticeDismissInput): boolean {
    if (input.mute === true) {
      if (input.pane !== undefined) this.#muted.add(input.pane);
      const bySeq = input.seq === undefined ? undefined : this.#notices.find((notice) => notice.seq === input.seq);
      if (bySeq !== undefined) {
        if (bySeq.externalTarget) {
          this.#mutedExternal.add(bySeq.externalTarget.taskId);
        } else {
          this.#muted.add(bySeq.pane);
        }
      }
    }
    let changed = false;
    for (const notice of this.#notices) {
      if (notice.status !== "open") continue;
      const isExternal = notice.source !== undefined && notice.source !== "tty7";
      const matchSeq = input.seq !== undefined && notice.seq === input.seq;
      const matchPane = !isExternal && input.pane !== undefined && notice.pane === input.pane;
      const matchMuted =
        input.mute === true &&
        (isExternal
          ? notice.externalTarget !== undefined && this.#mutedExternal.has(notice.externalTarget.taskId)
          : this.#muted.has(notice.pane));
      if (matchSeq || matchPane || matchMuted) {
        notice.status = "closed";
        changed = true;
      }
    }
    if (changed) {
      try {
        this.#options.onNotice();
      } catch {
        // 通知其他部分失败不影响状态更新。
      }
    }
    return changed;
  }

  /** 外部来源（如 Grok Bot 任务）直接推入置顶提醒队列，复用既有推送与弹窗通道。 */
  pushExternal(draft: ExternalNoticeDraft): boolean {
    if (this.#mutedExternal.has(draft.externalTarget.taskId)) return false;
    for (const existing of this.#notices) {
      if (
        existing.status === "open" &&
        existing.source === draft.source &&
        existing.externalTarget?.taskId === draft.externalTarget.taskId
      ) {
        existing.status = "closed";
      }
    }
    const at = new Date(this.#now()).toISOString();
    this.#notices.push({
      seq: ++this.#seq,
      pane: -1,
      status: "open",
      source: draft.source,
      externalTarget: draft.externalTarget,
      kind: draft.kind,
      sessionName: draft.sessionName,
      ...(draft.task !== undefined ? { task: draft.task } : {}),
      agent: draft.agent,
      cwd: "",
      title: draft.title,
      body: draft.body,
      at,
    });
    if (this.#notices.length > NOTICES_KEPT) this.#notices.splice(0, this.#notices.length - NOTICES_KEPT);
    try {
      this.#options.onNotice();
    } catch {
      // 通知其他部分失败不影响状态更新。
    }
    return true;
  }

  /** Give the foreground task one poll to render this exact revision. No acknowledgement means notify. */
  queueMission(draft: ExternalNoticeDraft, version: number, delayMs = 2800): void {
    const key = draft.externalTarget.taskId;
    this.closeExternal(key);
    const timer = setTimeout(() => {
      this.#pendingMissions.delete(key);
      this.pushExternal(draft);
    }, delayMs);
    timer.unref?.();
    this.#pendingMissions.set(key, { version, timer });
  }

  missionSeen(id: string, version: number): void {
    const key = "mission:" + id;
    const pending = this.#pendingMissions.get(key);
    if (pending?.version === version) this.closeExternal(key);
    for (const item of this.#notices) {
      if (item.status === "open" && item.source === "mission" && item.externalTarget?.taskId === key &&
          item.externalTarget.agentId.endsWith(":" + version)) this.dismiss({ seq: item.seq });
    }
  }

  /** 外部任务被用户追问或重新进入执行时收口旧的未处理提醒。 */
  closeExternal(taskId: string): boolean {
    const pending = this.#pendingMissions.get(taskId);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingMissions.delete(taskId);
    }
    let changed = false;
    for (const notice of this.#notices) {
      if (notice.status === "open" && notice.externalTarget?.taskId === taskId) {
        notice.status = "closed";
        changed = true;
      }
    }
    if (changed) {
      try {
        this.#options.onNotice();
      } catch {
        // 通知其他部分失败不影响状态更新。
      }
    }
    return changed;
  }

  list(): SessionNoticeList {
    return { epoch: this.#epoch, latest: this.#seq, notices: [...this.#notices] };
  }

  #viewingPane(): number | null {
    if (this.#viewing === null) return null;
    return this.#now() - this.#viewing.at > VIEWING_TTL_MS ? null : this.#viewing.pane;
  }

  #schedule(): void {
    if (!this.#started) return;
    // 已经排上的读取不再往后推：别的会话会不停发事件（转圈动画几十毫秒一条），
    // 每来一条都重新计时的话永远读不到，短的一轮就会漏掉提醒。
    if (this.#debounceTimer !== null) return;
    const debounce = this.#options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    const gap = this.#options.minReadGapMs ?? DEFAULT_MIN_READ_GAP_MS;
    const sinceLast = this.#lastReadAt === null ? Infinity : this.#now() - this.#lastReadAt;
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null;
      void this.#read();
    }, Math.max(debounce, gap - sinceLast));
    this.#debounceTimer.unref?.();
  }

  /** 会话最近一轮的任务名；没分析过时为 null。 */
  taskOf(pane: number): string | null {
    return this.#tasks.get(pane) ?? null;
  }

  async #summarizeThenPush(item: SessionNoticeDraft, session: Tty7Session): Promise<void> {
    const stamp = await this.#options.stamp?.(session).catch(() => undefined);
    if (stamp) item.stamp = stamp;
    const summarize = this.#options.summarize;
    let summary: NoticeSummary | null = null;
    if (summarize !== undefined) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.#options.summarizeTimeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      try {
        summary = await Promise.race([summarize(item).catch(() => null), timeout]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    if (!this.#started) return;
    if (summary?.task) this.#tasks.set(item.pane, summary.task);
    // 分析期间会话状态变了（又开始工作、已关闭）或被忽略，这条就不用记了；用户正在看时仍记下（见 #push）。
    if (this.#snapshot?.get(item.pane) !== item.kind || this.#muted.has(item.pane)) return;
    const text = summary?.body.trim() ?? "";
    const task = summary?.task ?? null;
    this.#push([
      {
        ...item,
        ...(text === "" ? {} : { body: text }),
        ...(task === null ? {} : { task, title: item.kind === "waiting" ? `${task} 在等你回复` : `${task} 已完成` }),
      },
    ]);
  }

  #push(found: readonly SessionNoticeDraft[]): void {
    const at = new Date(this.#now()).toISOString();
    const replacedPanes = new Set(found.map((item) => item.pane));
    for (const existing of this.#notices) {
      if (existing.status === "open" && replacedPanes.has(existing.pane)) {
        existing.status = "closed";
      }
    }
    const viewing = this.#viewingPane();
    for (const item of found) {
      // 用户正在整屏看的会话：桌面不用弹（直接已关闭），但 Telegram 照样推送。
      this.#notices.push({ seq: ++this.#seq, status: item.pane === viewing ? "closed" : "open", ...item, at });
    }
    if (this.#notices.length > NOTICES_KEPT) this.#notices.splice(0, this.#notices.length - NOTICES_KEPT);
    try {
      this.#options.onNotice();
    } catch {
      // 通知其他部分失败不影响监视。
    }
  }

  /** 读一次会话并和上次快照比较。同一时刻只有一次在跑，跑的时候来的请求合并成再读一次。 */
  async #read(): Promise<void> {
    if (!this.#started) return;
    if (this.#reading) {
      this.#again = true;
      return;
    }
    this.#reading = true;
    this.#lastReadAt = this.#now();
    try {
      let view: Tty7SessionsView;
      try {
        view = await this.#options.sessions();
      } catch {
        return; // 本轮跳过，保留上一次快照。
      }
      // tty7 暂时不可用时列表是空的；不能拿空列表当快照，否则恢复后所有会话都像「新出现」。
      if (!view.available || !this.#started) return;
      let enabled = false;
      try {
        enabled = await this.#options.enabled();
      } catch {
        enabled = false;
      }
      const viewing = this.#viewingPane();
      const live = new Set(view.sessions.map((session) => session.pane));
      for (const pane of [...this.#muted]) if (!live.has(pane)) this.#muted.delete(pane);
      for (const pane of [...this.#tasks.keys()]) if (!live.has(pane)) this.#tasks.delete(pane);
      const reconciled = reconcileOpenNotices(this.#notices, view.sessions, viewing);
      // 正在看的会话也记下（Telegram 照样推送），由 #push 直接标为已关闭，桌面不弹。
      const found = enabled ? diffNotices(this.#snapshot, view.sessions, null, this.#muted) : [];
      this.#snapshot = new Map(view.sessions.map((session) => [session.pane, session.status]));
      if (found.length === 0) {
        if (reconciled) {
          try {
            this.#options.onNotice();
          } catch {
            // 通知其他部分失败不影响监视。
          }
        }
        return;
      }
      if (this.#options.summarize === undefined && this.#options.stamp === undefined) {
        this.#push(found);
        return;
      }
      if (reconciled) {
        try {
          this.#options.onNotice();
        } catch {
          // 通知其他部分失败不影响监视。
        }
      }
      for (const item of found) {
        if (this.#summarizing.has(item.pane)) continue;
        this.#summarizing.add(item.pane);
        const session = view.sessions.find(s => s.pane === item.pane)!;
        void this.#summarizeThenPush(item, session).finally(() => this.#summarizing.delete(item.pane));
      }
    } finally {
      this.#reading = false;
      if (this.#again) {
        this.#again = false;
        // 读取期间又有变化：按限频排下一轮，不紧接着再读。
        this.#schedule();
      }
    }
  }
}
