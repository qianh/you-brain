import type { HerdrNoticeBody } from "../http/types.js";
import { randomUUID } from "node:crypto";

export interface ExternalNoticeTarget {
  appId: "grok-bot" | "herdr";
  agentId: string;
  taskId: string;
}

export interface ExternalNoticeDraft {
  source: "grok-bot" | "herdr";
  canReply?: boolean;
  externalTarget: ExternalNoticeTarget;
  kind: "waiting" | "done";
  sessionName: string;
  task?: string;
  agent: string;
  title: string;
  body: string;
}

export interface SessionNotice extends ExternalNoticeDraft {
  seq: number;
  status: "open" | "closed";
  at: string;
}

export interface SessionNoticeDismissInput {
  seq: number;
  /** 用户点了「忽略」：本次运行期间不再提醒这个任务。 */
  mute?: boolean | undefined;
}

export interface SessionNoticeList {
  /** 本次 daemon 运行的随机串；变了说明 daemon 重启过，seq 要从头算。 */
  epoch: string;
  latest: number;
  notices: SessionNotice[];
}

const NOTICES_KEPT = 50;

/** 任务管理器主动上报状态变更，桌面壳按 epoch 和 seq 读取提醒。 */
export class SessionNoticeWatcher {
  readonly #epoch = randomUUID();
  readonly #notices: SessionNotice[] = [];
  readonly #muted = new Set<string>();
  readonly #onNotice: () => void;
  #seq = 0;

  constructor(options: { onNotice: () => void }) {
    this.#onNotice = options.onNotice;
  }

  #changed(): void {
    try {
      this.#onNotice();
    } catch {
      // 通知订阅者失败不影响队列。
    }
  }

  list(): SessionNoticeList {
    return { epoch: this.#epoch, latest: this.#seq, notices: [...this.#notices] };
  }

  dismiss(input: SessionNoticeDismissInput): boolean {
    const notice = this.#notices.find((item) => item.seq === input.seq);
    if (!notice) return false;
    if (input.mute) {
      this.#muted.add(notice.externalTarget.taskId);
      return this.closeExternal(notice.externalTarget.taskId);
    }
    if (notice.status !== "open") return false;
    notice.status = "closed";
    this.#changed();
    return true;
  }

  herdr(event: HerdrNoticeBody): void {
    // An event identifies a single prompt. A late close must never dismiss the next one.
    const previous = this.#notices.find((n) => n.source === "herdr" && n.externalTarget.agentId === event.eventId);
    if (event.status === "closed") {
      if (previous) this.dismiss({ seq: previous.seq });
      return;
    }
    if (previous) return;
    const done = event.status === "done";
    const body = {
      ask: "需要你补充信息。可以直接回复，或打开 Herdr 查看上下文。",
      approve: "有操作等待授权，请打开 Herdr 核对后再决定。",
      usage_limit: "已达到使用额度，请打开 Herdr 检查额度或切换模型。",
      disconnected: "会话已断开，请打开 Herdr 检查并恢复连接。",
      sleeping: "会话已休眠，请打开 Herdr 查看并唤醒。",
      blocked: "任务已暂停，请打开 Herdr 查看并处理。",
      done: "本轮已结束。可以打开 Herdr 查看结果，或直接发送下一条指令。",
    }[event.status];
    const taskId = "herdr:" + event.sessionId;
    const open = this.#open(taskId);
    // Multiple views may observe the same transition. Keep the original handle.
    if (open?.source === "herdr" && open.body === body && Date.now() - Date.parse(open.at) < 5_000) return;
    this.pushExternal({
      source: "herdr",
      externalTarget: { appId: "herdr", agentId: event.eventId, taskId },
      kind: done ? "done" : "waiting",
      canReply: done || event.status === "ask",
      agent: event.agent,
      sessionName: event.name,
      title: `Herdr · ${event.name} ${done ? "已完成" : "需要处理"}`,
      body,
    });
  }

  pushExternal(draft: ExternalNoticeDraft): boolean {
    const taskId = draft.externalTarget.taskId;
    if (this.#muted.has(taskId)) return false;
    const previous = this.#open(taskId);
    if (previous) previous.status = "closed";
    this.#notices.push({ ...draft, seq: ++this.#seq, status: "open", at: new Date().toISOString() });
    if (this.#notices.length > NOTICES_KEPT) this.#notices.shift();
    this.#changed();
    return true;
  }

  closeExternal(taskId: string): boolean {
    const notice = this.#open(taskId);
    if (!notice) return false;
    notice.status = "closed";
    this.#changed();
    return true;
  }

  #open(taskId: string): SessionNotice | undefined {
    return this.#notices.find((item) => item.status === "open" && item.externalTarget.taskId === taskId);
  }
}
