// Alma swarm/core.ts uses monotonic sequence numbers, scoped mailboxes and
// explicit recipients. The host binds the sender to the current worker.
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { type Member, MissionError, type MissionRecord } from "./types.js";

export const send = z.strictObject({
  tool: z.literal("team_post"),
  to: z.string().min(1).max(50),
  message: z.string().trim().min(1).max(2000),
});
export const waitForPost = z.strictObject({
  tool: z.literal("team_wait"),
  seconds: z.number().int().min(1).max(30),
});
function mail(run: MissionRecord, m: Member) {
  return (run.posts ?? []).filter((p) =>
    p.group === m.group && p.from !== m.id &&
    (p.to === m.id || p.to === "all") && p.seq > (m.cursor ?? 0)
  ).slice(0, 6);
}
export function teamContext(run: MissionRecord, m?: Member) {
  if (!m) return { handoffs: run.posts?.filter((p) => p.to === "lead" || p.to === "all").slice(-6) };
  return {
    me: m.id,
    peers: run.board.filter((p) => p.group === m.group).map((p) => ({
      id: p.id,
      job: p.job,
      path: p.path,
      additionalPaths: p.additionalPaths,
      state: p.state,
      delivery: p.result.slice(0, 1400),
    })),
    inbox: mail(run, m),
  };
}
export class Team {
  readonly #working = new Map<string, AbortController>();
  start(m: Member, signal: AbortSignal) {
    const ctl = new AbortController();
    this.#working.set(m.id, ctl);
    return AbortSignal.any([signal, ctl.signal, AbortSignal.timeout(240000)]);
  }
  end(id: string) {
    this.#working.delete(id);
  }
  cancel(id: string) {
    const controller = this.#working.get(id);
    if (!controller) throw new MissionError("该成员已结束");
    controller.abort(new MissionError("用户停止了该成员"));
  }
  post(run: MissionRecord, group: string, from: string, to: string, message: string) {
    if (
      to === from || (!["all", "lead"].includes(to) &&
        !run.board.some((m) => m.id === to && m.group === group && m.state === "working"))
    ) {
      throw new MissionError("请选择正在执行的同组成员、all 或 lead");
    }
    const posts = run.posts ??= [];
    if (posts.filter((p) => p.group === group && p.from === from).length >= 20) {
      throw new MissionError("已达本组发言上限");
    }
    const seq = (posts.at(-1)?.seq ?? 0) + 1;
    posts.push({ seq, at: Date.now(), from, to, message, group });
    if (posts.length > 160) posts.shift();
    return "已发送 #" + seq;
  }
  async wait(run: MissionRecord, m: Member, seconds: number, signal: AbortSignal) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (mail(run, m).length) return "已收到消息，请查看 inbox";
      if (!run.board.some((p) => p.group === m.group && p.id !== m.id && p.state === "working")) {
        return "其他成员已经结束，请核对交付";
      }
      await delay(150, undefined, { signal });
    }
    return "本次等待超时，请根据已有材料继续";
  }
}
