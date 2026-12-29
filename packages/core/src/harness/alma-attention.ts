import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../domain/atomic.js";

const labels = {
  approval: "Alma 有操作等待授权",
  personal: "Alma 后台任务等待审批",
  question: "Alma 有问题等你回答",
  ask: "Herdr 需要你补充信息",
  approve: "Herdr 有操作等待授权",
  usage_limit: "Herdr 额度已用尽",
  disconnected: "Herdr 会话已断开",
  sleeping: "Herdr 会话等待唤醒",
  blocked: "Herdr 任务等待处理",
};
type Reason = keyof typeof labels;
type Pending = Map<string, Reason>;
export type AlmaPush = { link: string; status: "waiting" | "done"; title: string; body: string };
export interface AttentionPort {
  connected(): boolean;
  recipients(): string[];
  send(push: AlmaPush): Promise<void>;
}

// The mobile queue is shared by enrolled devices. Keep prompts, command lines,
// request IDs and session names inside Alma, even for non-secret questions.
function linkFor(...parts: string[]) {
  return "ubrain://alma/" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

type Pane = {
  pane_id: string; workspace_id: string; tab_id: string; agent?: string;
  agent_session?: { value?: string }; agent_status?: string; blocked_kind?: string;
  disconnected?: unknown; usage_limit?: unknown; sleeping?: boolean;
  scheduled_resume?: { send_at?: number };
};

function blockedPanes(panes: Pane[], muted: Set<string>): Pending {
  const pending: Pending = new Map();
  for (const p of panes) {
    if (!p?.pane_id || !p.agent || p.agent_status !== "blocked" ||
        muted.has(p.workspace_id) || muted.has(p.tab_id) ||
        (p.scheduled_resume?.send_at ?? 0) > Date.now()) continue;
    const kind = p.blocked_kind;
    const reason = p.disconnected ? "disconnected" : p.usage_limit ? "usage_limit" : p.sleeping ? "sleeping" :
      kind === "approve" || kind === "ask" || kind === "disconnected" || kind === "usage_limit" ? kind : "blocked";
    pending.set(linkFor("herdr", p.pane_id, p.agent, p.agent_session?.value ?? ""), reason);
  }
  return pending;
}

// A failed read is not an empty queue. Compare only successful snapshots with
// acknowledged deliveries so reconnects retry pending work without replaying it.
export class AlmaAttention {
  private readonly sent = new Map<string, Pending>();
  private recipients: string[] = [];
  private dirty = false;
  private readonly abort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private socket: WebSocket | undefined;
  private panes: Pane[] | undefined;

  constructor(private origin: string, private port: AttentionPort, private current: () => boolean,
    private stateFile?: string) {
    if (!stateFile) return;
    try {
      const rows = JSON.parse(readFileSync(stateFile, "utf8"));
      for (const [source, link, reason] of rows) {
        if (!/^ubrain:\/\/alma\/[a-f0-9]{64}\?to=[\w-]{8,64}$/.test(link) || !Object.hasOwn(labels, reason)) continue;
        if (!this.sent.has(source)) this.sent.set(source, new Map());
        this.sent.get(source)!.set(link, reason);
      }
    } catch { /* No acknowledged notifications on the first run. */ }
  }

  private live() {
    return !this.abort.signal.aborted && this.current() && this.port.connected();
  }

  private async sync(source: string, requests: Pending) {
    if (!this.live()) return;
    const pending: Pending = new Map();
    for (const device of this.recipients) {
      for (const [link, reason] of requests) pending.set(link + "?to=" + device, reason);
    }
    const sent = this.sent.get(source) ?? new Map<string, Reason>();
    this.sent.set(source, sent);
    for (const link of new Set([...pending.keys(), ...sent.keys()])) {
      if (!this.live()) return;
      const reason = pending.get(link);
      if (reason === sent.get(link)) continue;
      if (reason && !this.port.recipients().includes(link.split("?to=")[1]!)) continue;
      try {
        await this.port.send(reason
          ? { link, status: "waiting", title: labels[reason], body: "打开 Alma 查看并处理。" }
          : { link, status: "done", title: "Alma 已结束等待", body: "" });
        if (reason) sent.set(link, reason);
        else sent.delete(link);
        this.dirty = true;
      } catch { /* Retry against the next live snapshot. */ }
    }
  }

  private async read(path: string) {
    const res = await fetch(this.origin + "/api/" + path, {
      redirect: "error", signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(2500)]),
    });
    if (!res.ok) { await res.body?.cancel(); return null; }
    return res.json();
  }

  private async requests(reason: "approval" | "question" | "personal", path: string) {
    const data = await this.read(path);
    const list = reason === "personal" ? (data as { approvals?: unknown } | null)?.approvals : data;
    if (!Array.isArray(list)) return;
    const pending: Pending = new Map();
    for (const item of list) {
      const id = reason === "personal" ? item?.id : item?.requestId;
      if (typeof id !== "string" || !id) return;
      if (reason === "personal" && item.status !== "pending") continue;
      pending.set(linkFor(reason, id), reason);
    }
    await this.sync(reason, pending);
  }

  private async herdr() {
    if (!this.socket) {
      // Without delta=1 the backend supplies whole snapshots, including on reconnect.
      const ws = new WebSocket(this.origin.replace(/^http:/, "ws:") + "/ws/herdr?client=desktop");
      this.socket = ws;
      ws.onmessage = e => {
        if (this.socket !== ws) return;
        try {
          const msg = JSON.parse(String(e.data));
          if (msg.type === "snapshot") this.panes = Array.isArray(msg.snapshot?.panes) ? msg.snapshot.panes : undefined;
          if (msg.type === "herdr" && msg.online === false) this.panes = undefined;
        } catch { this.panes = undefined; }
      };
      ws.onclose = () => { if (this.socket === ws) this.disconnect(); };
      return;
    }
    if (!this.panes) return;
    const mutes = await this.read("herdr/mutes") as { workspaces?: string[]; tabs?: string[] } | null;
    if (!this.panes || !Array.isArray(mutes?.workspaces) || !Array.isArray(mutes.tabs)) return;
    await this.sync("herdr", blockedPanes(this.panes, new Set([...mutes.workspaces, ...mutes.tabs])));
  }

  async poll() {
    if (!this.live()) { this.disconnect(); return; }
    this.recipients = this.port.recipients();
    if (!this.recipients.length) {
      this.disconnect();
      for (const source of this.sent.keys()) await this.sync(source, new Map());
    } else {
      await Promise.allSettled([
        this.requests("approval", "handoff/tool-approvals"),
        this.requests("question", "handoff/user-questions"),
        this.requests("personal", "personal/approvals"),
        this.herdr(),
      ]);
    }
    if (this.dirty && this.stateFile && this.current()) {
      const rows = [...this.sent].flatMap(([source, map]) => [...map].map(([link, reason]) => [source, link, reason]));
      try {
        await writeFileAtomic(this.stateFile, JSON.stringify(rows));
        this.dirty = false;
      } catch { /* Retry persistence at the next poll. */ }
    }
  }

  start() {
    const tick = async () => {
      await this.poll().catch(() => { /* Recheck grants after a temporary storage failure. */ });
      if (!this.abort.signal.aborted) {
        this.timer = setTimeout(tick, 3000);
        this.timer.unref();
      }
    };
    void tick();
  }

  private disconnect() {
    const ws = this.socket;
    this.socket = undefined;
    this.panes = undefined;
    ws?.close();
  }

  stop() {
    this.abort.abort();
    clearTimeout(this.timer);
    this.disconnect();
  }
}
