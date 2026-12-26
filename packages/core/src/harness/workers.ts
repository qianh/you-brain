import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MissionError, type Member, type MissionRecord, type Proposal, type Role } from "./types.js";
import { Workspace } from "./workspace.js";
import type { Team } from "./team.js";

export const swarm = z.strictObject({
  tool: z.literal("swarm"), background: z.boolean().optional(),
  jobs: z.array(z.strictObject({
    job: z.string().trim().min(1).max(1000), path: z.string().trim().max(500),
    additionalPaths: z.array(z.string().trim().min(1).max(500)).max(7).optional(),
  })).min(1).max(4),
});
export const collectTeam = z.strictObject({ tool: z.literal("collect_team") });
export const cancelWorker = z.strictObject({ tool: z.literal("stop_worker"), id: z.string().uuid() });
type Assignment = z.infer<typeof swarm>["jobs"][number];
type Work = (job: Member, workspace: Workspace, signal: AbortSignal) => Promise<string>;
const paths = (job: Assignment) => [job.path, ...job.additionalPaths ?? []].filter(Boolean);
const normalize = (p: string) => p.normalize("NFC").toLowerCase();

// Results stay private to the worker until the lead collects them. The lead
// can make unrelated edits concurrently. Merge each assignment as a unit.
export class Workers {
  readonly id = randomUUID();
  readonly members: Member[];
  readonly #snapshot: Proposal[];
  readonly #revision: number;
  readonly #jobs: Promise<{ job: Member; proposals: Proposal[]; answer: string } | undefined>[];
  readonly #lifetime = new AbortController();
  readonly #owned: string[];
  constructor(private run: MissionRecord, spec: Assignment[], private team: Team, private signal: AbortSignal,
    private record: (role: Role, message: string) => void, work: Work) {
    this.#owned = spec.flatMap(paths).map(normalize);
    if (this.#owned.some((p, i) => this.#owned.some((q, j) => i !== j && (p === q || p.startsWith(q + "/"))))) {
      throw new MissionError("成员的写入范围重叠，请重新分配");
    }
    if (spec.some(j => !j.path && j.additionalPaths?.length)) throw new MissionError("只读成员不能分配额外写入文件");
    this.#revision = run.notes.length;
    this.#snapshot = structuredClone(run.files);
    this.members = spec.map(j => ({
      ...j, group: this.id, heartbeat: Date.now(), id: randomUUID(), device: null, result: "", state: "working",
    }));
    run.board.push(...this.members);
    record("generator", "已委派 " + spec.length + " 个成员");
    const parent = AbortSignal.any([signal, this.#lifetime.signal]);
    this.#jobs = this.members.map(async job => {
      const local = { ...run, files: structuredClone(this.#snapshot) };
      const child = team.start(job, parent);
      try {
        const answer = await work(job, new Workspace(local), child);
        child.throwIfAborted();
        const proposals = paths(job).map(path => {
          const proposal = local.files.find(f => f.path === path);
          if (!proposal) throw new MissionError("未提交认领的文件 " + path);
          return proposal;
        });
        job.result = answer.slice(0, 5000);
        job.state = "waiting";
        return { job, proposals, answer };
      } catch (e) {
        if (parent.aborted) return;
        job.state = "blocked";
        job.result = child.reason instanceof MissionError ? child.reason.message : child.aborted ?
          "成员超时，请重新分派" : e instanceof MissionError ? e.message : "成员未完成，请重新分派";
      } finally { team.end(job.id); }
    });
  }
  owns(path: string) {
    const name = normalize(path);
    return this.#owned.some(p => name === p || p.startsWith(name + "/") || name.startsWith(p + "/"));
  }
  stop(id: string) {
    if (!this.members.some(m => m.id === id && m.state === "working")) throw new MissionError("成员已结束或不属于本组");
    this.team.cancel(id);
  }
  abort() {
    this.#lifetime.abort();
    for (const m of this.members) if (m.state === "working" || m.state === "waiting") {
      m.state = "blocked";
      m.result = "协作中断，未合并此次变更";
    }
  }
  async collect() {
    const items = await Promise.all(this.#jobs);
    this.signal.throwIfAborted();
    for (const item of items) {
      if (!item) continue;
      const { job, proposals } = item;
      try {
        const staged = { ...this.run, files: structuredClone(this.run.files) };
        const workspace = new Workspace(staged);
        for (const proposal of proposals) {
          if (this.#snapshot.find(f => f.path === proposal.path)?.content !== staged.files.find(f => f.path === proposal.path)?.content) {
            throw new MissionError("暂存内容已变更，未覆盖");
          }
          await workspace.accept(proposal);
        }
        this.signal.throwIfAborted();
        if (this.#revision !== this.run.notes.length) throw new MissionError("用户要求已改变，未合并此前的交付");
        this.run.files = staged.files;
        job.state = "done";
        this.record("generator", "已接收成员成果 · " + job.job.slice(0, 50));
      } catch (e) {
        this.signal.throwIfAborted();
        job.state = "blocked";
        job.result = e instanceof MissionError ? e.message : "成员交付合并失败";
      }
    }
    return JSON.stringify(this.members);
  }
}
