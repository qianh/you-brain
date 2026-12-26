import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { redactText } from "../capture/redact.js";
import type { SessionSource } from "../domain/session.js";
import { moveKeys, parsePrompt, rowOfOption, type PendingPrompt } from "./alma/prompt.js";
import { extractWaitingPrompt } from "./activity.js";
import type { Tty7, Tty7Session } from "./tty7.js";

const pane = z.number().int().nonnegative();
const stamp = z.string().regex(/^[a-f0-9]{64}$/);
const message = z.string().trim().min(1).max(32000).refine(s => !/[\x00-\x08\x0b-\x1f\x7f]/u.test(s));
export const ConversationRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ pane, action: z.literal("read"), brief: z.boolean().optional() }),
  z.strictObject({ pane, action: z.literal("send"), stamp, text: message }),
  z.strictObject({ pane, action: z.literal("choose"), stamp, index: z.number().int().min(0).max(99) }),
  z.strictObject({ pane, action: z.literal("queue"), stamp, text: message }),
  z.strictObject({ pane, action: z.literal("cancel"), id: z.string().uuid(), session: stamp }),
]);
export type ConversationRequest = z.infer<typeof ConversationRequestSchema>;
export interface ConversationTranscript {
  turns: Array<{ role: "user" | "assistant"; text: string }>;
  updatedAt: string;
  truncated: boolean;
  sessionKey?: string;
  topicId?: string;
  topic?: string;
  next?: string;
}
export interface ConversationView {
  pane: number;
  session: string;
  stamp: string;
  status: Tty7Session["status"];
  title: string;
  agent: string | null;
  choices: Array<{ label: string; checked: boolean | null; index: number; disabled: boolean }>;
  questionId: string | null;
  question: string | null;
  command: string | null;
  transcript: ConversationTranscript | null;
  recap: string | null;
  pending: { id: string; text: string; error: string | null } | null;
  canQueue: boolean;
  canSend: boolean;
}
export type ConversationResult = { ok: true; view?: ConversationView } | { ok: false; error: string };
export interface ConversationOptions {
  tty: Pick<Tty7, "sessions" | "screen" | "send" | "procs">;
  transcript?: ((source: SessionSource, id: string) => Promise<ConversationTranscript | null>) | undefined;
  summarize?: (text: string) => Promise<string | null>;
  onAnswered?: (pane: number, stamp: string) => void;
  now?: () => number;
}
function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function sourceOf(agent: string | null): SessionSource | null {
  switch (agent?.toLowerCase().replace(/[-_ ]/g, "")) {
    case "claude": case "claudecode": return "claude-code";
    case "codex": return "codex";
    case "grok": case "grokbuild": return "grok-build";
    case "gemini": case "geminicli": return "gemini-cli";
    case "pi": return "pi";
    default: return null;
  }
}

export function conversationIdentity(s: Tty7Session): string {
  return hash([s.workspaceId, s.tabId, s.pane, s.cwd, s.agent, s.agentSessionId]);
}

/** Adapt unframed Codex approvals and agy's Enter-to-submit multi-select. */
type ScreenPrompt = PendingPrompt & { directSubmit?: boolean };
function readPrompt(screen: string): ScreenPrompt | null {
  const prompt = parsePrompt(screen);
  if (!prompt) return null;
  if (prompt.context?.clipped && prompt.question?.startsWith("$ ")) {
    const title = "Would you like to run the following command?";
    const lines = screen.split("\n").map(s => s.trim()).filter(Boolean);
    const header = lines.lastIndexOf(title);
    const command = lines.lastIndexOf(prompt.question);
    const detail = lines.slice(header + 1, command);
    if (header >= 0 && command > header && detail.every(line => /^(Environment|Reason):/.test(line))
      && /^[›❯>]?\s*1[.)]\s/u.test(lines[command + 1] ?? "") && !/…|\.{3}/u.test(prompt.question)) {
      prompt.context = { title: "", detail, command: prompt.question, notes: [] };
      prompt.question = title;
    }
  }
  if (!prompt.submit && prompt.cursor !== null && prompt.options.some(o => o.checked != null)
    && /space\s+toggle[^\n]*enter\s+submit/i.test(screen.split("\n").slice(-5).join("\n"))) {
    // Enter submits directly from a checkbox. There is no separate cursor row.
    prompt.submit = { label: "Submit", row: prompt.options.length };
    return { ...prompt, directSubmit: true };
  }
  return prompt;
}

const expired = "会话或问题已经变化，未发送。请查看最新内容。";
type Pending = { id: string; text: string; session: string; turn: number; error: string | null; since: number };
type State = { s: Tty7Session; session: string; stamp: string; fingerprint: string; prompt: ScreenPrompt | null; screen: string };
const blocked = (prompt: PendingPrompt, i: number) =>
  prompt.cursor === null || !!prompt.context?.clipped || !!prompt.options[i]?.keys ||
  !prompt.question || !prompt.options[i]?.label.trim() ||
  /^(type (something|your)|write-in|other[. …(]|其他[（(]|自定义|自行输入)/i.test(prompt.options[i]!.label);

// Only the device owning the pane translates a choice into keys. Never accept client-supplied keys.
export class Conversations {
  readonly #versions = new Map<number, { fingerprint: string; stamp: string }>();
  readonly #busy = new Set<number>();
  readonly #pending = new Map<number, Pending>();
  readonly #spent = new Map<string, number>();
  readonly #recaps = new Map<string, Promise<string | null>>();
  readonly #opts: ConversationOptions;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #stopped = false;
  constructor(opts: ConversationOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
  }

  async #session(pane: number, fresh: boolean) {
    const view = await this.#opts.tty.sessions({ fresh });
    const s = view.sessions.find(item => item.pane === pane && !item.hibernated);
    if (!s || !view.available) {
      this.#versions.delete(pane);
      throw new Error("终端已关闭或暂时不可用");
    }
    return s;
  }

  async #state(pane: number, fresh: boolean): Promise<State> {
    const s = await this.#session(pane, fresh);
    const session = conversationIdentity(s);
    const screen = s.status === "waiting" ? (await this.#opts.tty.screen(pane, 100)).text.slice(-24000).trimEnd() : "";
    const prompt = screen ? readPrompt(screen) : null;
    // Compare the actual screen too. Different commands can have identical Yes / No rows.
    const fingerprint = hash([session, s.agentTurn, s.status, s.statusMessage, screen]);
    const previous = this.#versions.get(pane);
    const stamp = previous?.fingerprint === fingerprint ? previous.stamp : hash([randomUUID(), fingerprint]);
    this.#versions.set(pane, { fingerprint, stamp });
    if (this.#versions.size > 512) this.#versions.delete(this.#versions.keys().next().value!);
    return { s, session, stamp, fingerprint, screen, prompt };
  }

  async noticeStamp(s: Tty7Session): Promise<string> {
    // Even an identical screen can be a new approval after an intervening turn.
    this.#versions.delete(s.pane);
    const current = await this.#state(s.pane, true);
    if (current.session !== conversationIdentity(s) || s.status !== current.s.status || s.agentTurn !== current.s.agentTurn) throw new Error(expired);
    return current.stamp;
  }

  #recap(session: string, t: ConversationTranscript): Promise<string | null> | null {
    if (this.#now() - Date.parse(t.updatedAt) < 300000 || !t.turns.some(turn => turn.role === "assistant")) return null;
    const key = hash([session, t.updatedAt, t.turns.at(-1)]);
    const cached = this.#recaps.get(key);
    if (cached) return cached;
    const summary = t.turns.slice(-10).map(turn => turn.role + " " + turn.text).join("\n").slice(-10000);
    const result = this.#opts.summarize?.(summary).catch(() => null) ?? Promise.resolve(null);
    this.#recaps.set(key, result);
    if (this.#recaps.size > 100) this.#recaps.delete(this.#recaps.keys().next().value!);
    return result;
  }

  async #view(state: State, brief = false): Promise<ConversationView> {
    const { s, session, stamp, prompt, screen } = state;
    const resolving = (this.#spent.get(state.fingerprint) ?? 0) > this.#now();
    const choices = prompt?.options.map((o, index) => ({
      index, label: redactText(o.label).text, checked: o.checked, disabled: resolving || blocked(prompt, index),
    })) ?? [];
    if (prompt?.submit) choices.push({
      index: choices.length, label: prompt.submit.label, checked: null, disabled: resolving || prompt.cursor === null || !prompt.question || !!prompt.context?.clipped,
    });
    const source = sourceOf(s.agent);
    const transcript = !brief && s.agentSessionId && source
      ? await this.#opts.transcript?.(source, s.agentSessionId).catch(() => null) ?? null : null;
    const previous = this.#pending.get(s.pane);
    const queued = previous?.session === session ? previous : undefined;
    const recap = transcript && s.status !== "working" ? this.#recap(session, transcript) : null;
    const question = prompt?.question ?? extractWaitingPrompt(screen);
    const sensitive = /pass(word|phrase|code)|verification code|验证码|密码|口令/i.test(question ?? "");
    return {
      pane: s.pane, session, stamp, title: s.tabLabel || s.agent || "%" + s.pane, agent: s.agent,
      status: s.status, choices,
      questionId: prompt ? hash([session, s.agentTurn, prompt.question, prompt.context, prompt.submit,
        prompt.options.map(o => [o.number, o.label, o.checked !== null])]) : null,
      command: prompt?.context ? redactText([prompt.context.title, ...prompt.context.detail,
        prompt.context.command, ...prompt.context.notes, prompt.context.raw].filter(Boolean).join("\n")).text || null : null,
      question: question ? redactText(question).text : null,
      pending: !brief && queued ? { id: queued.id, text: queued.text, error: queued.error } : null,
      canQueue: s.status === "working" && !!s.agentSessionId && s.agentTurn != null && !!source && !queued,
      canSend: !resolving && this.#canType(state) && !sensitive,
      transcript, recap: recap ? await Promise.race([recap, Promise.resolve(null)]) : null,
    };
  }

  #canType({ s, session, screen, prompt }: State) {
    const queued = this.#pending.get(s.pane);
    if (queued?.session === session && !queued.error) return false;
    if (s.status === "waiting") return !!screen && !prompt && !/password|passphrase|passcode|verification code|auth code|\botp\b|验证码|密码|口令/i.test(screen.slice(-400));
    return (s.status === "idle" || s.status === "done") && !!s.agent;
  }

  async #assertForeground(pane: number) {
    const current = await this.#opts.tty.procs(pane);
    if (current.atPrompt || !current.procs.some(proc => proc.depth > 0 && proc.foreground)) {
      throw new Error("原程序已退出或不在前台，请查看原终端");
    }
  }

  async replyToNotice(pane: number, stamp: string, text: string): Promise<ConversationResult> {
    // A phone keyboard may only have a text-reply field. Interpret a number only on
    // a verified single-choice menu. A multi-select always needs a separate submit.
    if (/^[1-9]\d?$/.test(text.trim())) {
      const result = await this.request({ pane, action: "read", brief: true });
      if (!result.ok || result.view?.stamp !== stamp) return { ok: false, error: expired };
      const choices = result.view.choices;
      if (choices.length && choices.every(o => o.checked === null)) {
        return this.request({ pane, action: "choose", stamp, index: Number(text) - 1 });
      }
    }
    return this.request({ pane, action: "send", stamp, text });
  }

  async request(input: ConversationRequest): Promise<ConversationResult> {
    const parsed = ConversationRequestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "请求格式无效" };
    input = parsed.data;
    const { pane } = input;
    if (this.#stopped) return { ok: false, error: "服务已关闭" };
    const writing = input.action !== "read";
    if (writing && this.#busy.has(pane)) return { ok: false, error: "此会话正在处理另一条回复" };
    if (writing) this.#busy.add(pane);
    try {
      const state = await this.#state(pane, writing);
      if (input.action === "read") return { ok: true, view: await this.#view(state, input.brief) };
      const { session, s, stamp, prompt } = state;
      if (input.action === "cancel") {
        if (session !== input.session || this.#pending.get(pane)?.id !== input.id) throw new Error(expired);
        this.#pending.delete(pane);
        return { ok: true };
      }
      if (stamp !== input.stamp) throw new Error(expired);
      if (input.action === "queue") {
        if (s.status !== "working" || !s.agentSessionId || s.agentTurn == null || !sourceOf(s.agent) || this.#pending.get(pane)?.session === session) throw new Error("暂时不能排队");
        this.#pending.set(pane, { session, text: input.text, id: randomUUID(), error: null, since: this.#now(), turn: s.agentTurn });
        this.#timer ??= setInterval(() => void this.flush(), 3000);
        this.#timer.unref?.();
        return { ok: true };
      }
      const keys: string[] = [];
      let toggle = false;
      if (input.action === "choose") {
        if (!prompt || prompt.cursor === null || !prompt.question || prompt.context?.clipped) throw new Error(expired);
        const i = input.index;
        const option = prompt.options[i];
        if (option ? blocked(prompt, i) : !prompt.submit || i !== prompt.options.length) throw new Error(expired);
        const row = option ? rowOfOption(prompt, i)
          : prompt.directSubmit ? (prompt.options[prompt.cursor]?.checked != null ? prompt.cursor : prompt.options.findIndex(o => o.checked != null))
          : prompt.submit!.row;
        toggle = option?.checked != null;
        keys.push(...moveKeys(row - prompt.cursor), toggle ? "space" : "enter");
      } else if (!this.#canType(state)) {
        throw new Error("请使用当前选项或在原终端中操作");
      }
      if (input.action === "send" && s.status !== "waiting") {
        const screen = (await this.#opts.tty.screen(pane, 60)).text;
        if (!screen.trim() || extractWaitingPrompt(screen) || parsePrompt(screen)) throw new Error(expired);
      }
      await this.#assertForeground(pane);
      if (this.#versions.get(pane)?.stamp !== stamp) throw new Error(expired);
      const until = this.#spent.get(state.fingerprint) ?? 0;
      if (until > this.#now() || this.#stopped) throw new Error(expired);
      this.#spent.set(state.fingerprint, this.#now() + (toggle ? 1200 : 5000));
      for (const [key, expiry] of this.#spent) if (expiry <= this.#now()) this.#spent.delete(key);
      await this.#opts.tty.send(input.action === "send" ? { pane, text: input.text, enter: true } : { pane, keys });
      if (!toggle) {
        this.#opts.onAnswered?.(pane, stamp);
        if (s.status === "waiting") this.#versions.delete(pane);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "读取终端失败" };
    } finally {
      if (writing) this.#busy.delete(pane);
    }
  }

  // Never replay keystrokes after a disconnect. A queued message is eligible only in the original CLI.
  async flush() {
    for (const [pane, queued] of this.#pending) {
      if (this.#busy.has(pane) || queued.error || this.#stopped) continue;
      this.#busy.add(pane);
      try {
        const s = await this.#session(pane, true);
        if (conversationIdentity(s) !== queued.session) { this.#pending.delete(pane); continue; }
        if (this.#now() - queued.since > 3600000 || s.agentTurn !== queued.turn || s.status === "waiting") {
          queued.error = "轮次已变化或需要确认，未自动发送";
          continue;
        }
        if (s.status !== "done" && s.status !== "idle") continue;
        const screen = (await this.#opts.tty.screen(pane, 60)).text;
        if (!screen.trim() || extractWaitingPrompt(screen) || parsePrompt(screen)) {
          queued.error = "请确认当前终端可以接收消息";
          continue;
        }
        await this.#assertForeground(pane);
        const latest = await this.#session(pane, true);
        if (this.#stopped || conversationIdentity(latest) !== queued.session || latest.agentTurn !== queued.turn || latest.status !== s.status) continue;
        await this.#opts.tty.send({ pane, text: queued.text, enter: true });
        this.#pending.delete(pane);
      } catch {
        queued.error = "无法确认送达，请检查原终端";
      } finally { this.#busy.delete(pane); }
    }
    if (![...this.#pending.values()].some(q => !q.error) && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#versions.clear();
    this.#pending.clear();
    this.#spent.clear();
    this.#recaps.clear();
  }
}
