import { randomUUID } from "node:crypto";

export interface ExternalNoticeTarget {
  appId: "grok-bot";
  agentId: string;
  taskId: string;
}

export interface ExternalNoticeDraft {
  source: "grok-bot";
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
