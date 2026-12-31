import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../domain/atomic.js";
import { BuildError, DpaasClient, PendingTicketError, PrecheckError } from "./client.js";
import { DpaasAction, DpaasError, Release, type Environment, type ReleaseBoard } from "./types.js";

type Port = Pick<DpaasClient, "connection" | "login" | "projects" | "project" | "build" | "buildStatus" |
  "checkImage" | "checkTransition" | "create" | "status" | "operate" | "approved" | "wait">;
const interrupted = "操作结果不确定，请先在平台核实，系统不会自动重试。";

/** 变更前持久化意图。只串行化本机记录，打包与审批不占用 HTTP 请求，也不依赖页面保持打开。 */
export class DpaasService {
  readonly #path: string;
  readonly #client: Port;
  #history?: Release[];
  #queue = Promise.resolve();
  #pending = new Set<Promise<void>>();

  constructor(options: ConstructorParameters<typeof DpaasClient>[0] & { dataDir: string }, client?: Port) {
    this.#path = join(options.dataDir, "dpaas-releases.json");
    this.#client = client ?? new DpaasClient(options);
  }

  async #requireSession() {
    const state = await this.#client.connection();
    if (state === "missing") throw new DpaasError("请安装完整的 dpass-ops 技能。", 503);
    if (state !== "ready") throw new DpaasError("请检查本机 DPaas 配置并登录。", 503);
  }

  async login() {
    await this.#client.login();
    return this.board();
  }

  async projects(env: Environment) {
    await this.#requireSession();
    return this.#client.projects(env);
  }

  async project(env: Environment, app: string) {
    await this.#requireSession();
    return this.#client.project(env, app);
  }

  async #read(): Promise<Release[]> {
    if (this.#history) return this.#history;
    try {
      const saved = Release.array().parse(JSON.parse(await readFile(this.#path, "utf8")));
      for (const item of saved) {
        if (!item.busy) continue;
        item.busy = false;
        if (item.phase === "packaged" && !item.pending && item.image && !item.pid) {
          item.error = "打包已完成，尚未创建工单。核对镜像后可继续。";
          item.revision++;
          continue;
        }
        item.phase = "uncertain";
        item.error = interrupted;
        item.revision++;
      }
      return this.#history = saved;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return this.#history = [];
      throw new DpaasError("发布历史无法读取，已保留原文件。", 500);
    }
  }

  #serial<T>(fn: (rows: Release[]) => Promise<T>): Promise<T> {
    const work = this.#queue.then(async () => fn(await this.#read()));
    this.#queue = work.then(() => undefined, () => undefined);
    return work;
  }

  async board(): Promise<ReleaseBoard> {
    const connection = await this.#client.connection();
    return this.#serial(async rows => ({ connection, releases: [...rows] }));
  }

  async #save(rows: Release[], item: Release) {
    const next = Release.parse({ ...item, revision: item.revision + 1, updatedAt: new Date().toISOString() });
    const history = [next, ...rows.filter(row => row.id !== next.id)];
    try { await writeFileAtomic(this.#path, JSON.stringify(history)); }
    catch { throw new DpaasError("无法保存发布进度，请核对平台记录。", 500); }
    this.#history = history;
    return next;
  }

  async action(input: DpaasAction): Promise<ReleaseBoard> {
    const cmd = DpaasAction.parse(input);
    const job = await this.#serial(async rows => {
      const previous = rows.find(row => row.id === cmd.id);
      if (cmd.action === "build" && previous) {
        if (previous.name !== cmd.name || previous.app !== cmd.app || previous.branch !== cmd.branch ||
            previous.sha !== cmd.sha || previous.git !== cmd.git || (previous.prePid ? "prod_advance" : previous.env) !== cmd.env) {
          throw new DpaasError("此请求编号已经用于其他发布任务。");
        }
        return null;
      }
      await this.#requireSession();
      const time = new Date().toISOString();
      let item: Release;
      if (cmd.action === "build") {
        const { action: _, ...target } = cmd;
        item = Release.parse({
          ...target, pending: null, verified: false,
          revision: 0, createdAt: time, updatedAt: time, phase: "checking", busy: true,
          pid: null, prePid: null, image: null, error: null,
        });
      } else {
        if (!previous || previous.revision !== cmd.revision || previous.pid !== cmd.pid || previous.busy) {
          throw new DpaasError("记录已变化，请刷新后核对。");
        }
        const { phase, env, pid, image } = previous;
        const allowed = cmd.action === "attach" ? !!image && ((!pid && previous.pending === "create") ||
            (previous.pending === "promote" && !previous.prePid && pid !== cmd.ticket))
          : cmd.action === "refresh" ? !!pid || (previous.pending === "build" && !!previous.taskId)
          : previous.pending ? false
          : cmd.action === "publish" || cmd.action === "apply" ? phase === "packaged" && !!image && !pid
          : cmd.action === "start" ? phase === "ready"
          : cmd.action === "confirm" ? phase === "online" && env !== "prod_advance"
          : phase === "online" && env === "prod_advance";
        if (!allowed) throw new DpaasError("当前发布阶段不允许该操作。");
        item = { ...previous, busy: true, error: null };
      }
      if (cmd.action !== "refresh" && rows.some(row => row.app === item.app && row.busy)) {
        throw new DpaasError("该项目正在执行操作，请等待结果。");
      }
      return this.#save(rows, item);
    });
    if (job) {
      const pending = this.#execute(job, cmd);
      this.#pending.add(pending);
      void pending.finally(() => this.#pending.delete(pending));
    }
    return this.board();
  }

  async settled() { await Promise.all(this.#pending); }

  async #execute(item: Release, cmd: DpaasAction): Promise<void> {
    let current = item;
    const save = async (changes: Partial<Release>) => {
      const next = { ...current, ...changes };
      try { current = await this.#serial(rows => this.#save(rows, next)); }
      catch (error) { current = next; throw error; }
    };
    const finish = async (phase: Release["phase"]) => {
      const pending = current.pending;
      if (pending === "promote") {
        if (!current.prePid || !current.pid || current.env !== "prod") throw new DpaasError("需先核实关联的生产工单。");
        const source = { ...current, pid: current.prePid, env: "prod_advance" as const, linked: true };
        await this.#client.checkTransition(current.prePid);
        if (await this.#client.status(source) !== "cancelled") throw new DpaasError("源预发尚未核实取消。");
      }
      if ((pending === "confirm" && phase !== "confirmed") || (pending === "cancel" && phase !== "cancelled") ||
          (pending === "start" && !["publishing", "online", "confirmed", "failed", "cancelled"].includes(phase))) {
        throw new DpaasError("尚未观察到操作后的状态变化。");
      }
      if (["confirmed", "cancelled", "failed"].includes(item.phase) && phase !== item.phase) {
        throw new DpaasError("平台状态与已记录的终态冲突。");
      }
      await save({ phase, pending: null, busy: false, linked: true });
    };
    const track = async (phase: Release["phase"]) => {
      if (phase === "publishing" && current.pid) {
        await save({ phase, pending: null });
        // wait-publish 在发布失败时同样以非零值退出，需回查实际终态。
        try { await this.#client.wait(current.pid!); }
        catch (error) {
          const observed = await this.#client.status(current);
          if (!["failed", "cancelled", "confirmed", "online"].includes(observed)) throw error;
          await finish(observed);
          return;
        }
        phase = await this.#client.status(current);
      }
      await finish(phase);
    };
    const start = async () => {
      if (!current.pid) throw new DpaasError("缺少待发布工单号。");
      const pid = current.pid;
      const check = await this.#client.checkImage(current, false);
      if (check === "mismatch") throw new DpaasError("审批期间镜像提交发生变化，已停止发布。");
      if (await this.#client.status(current) !== "ready") throw new DpaasError("工单状态变化，请先更新工单。");
      await save({ phase: "publishing", pending: "start", verified: check === "verified" });
      await this.#client.operate("start", pid);
      await track(await this.#client.status(current));
    };

    try {
      if (cmd.action === "attach") {
        const link = item.pending === "promote"
          ? { ...item, env: "prod" as const, pid: cmd.ticket, prePid: item.pid }
          : { ...item, pid: cmd.ticket };
        const phase = await this.#client.status(link, true);
        await save({ env: link.env, pid: link.pid, prePid: link.prePid, linked: true });
        await finish(phase);
        return;
      }
      if (cmd.action === "refresh") {
        if (item.pending === "build" && item.taskId) {
          const result = await this.#client.buildStatus(item.taskId);
          if (result.sha && result.sha !== item.sha) {
            await save({ phase: "failed", pending: null, busy: false, error: "打包提交与选择的版本不一致，已停止发布。" });
            return;
          }
          await save({ phase: "packaged", image: result.image, verified: !!result.sha, pending: null, busy: false });
          return;
        }
        await finish(await this.#client.status(item));
        return;
      }
      if (cmd.action === "build") {
        const target = await this.project(item.env, item.app);
        if (target.git !== item.git || target.prod !== item.prod || target.platform !== item.platform ||
            !target.branches.some(b => b.branch === item.branch && b.sha === item.sha)) {
          throw new DpaasError("项目配置或远端分支已更新，请刷新后重新选择。");
        }
        await save({ phase: "building", pending: "build" });
        const result = await this.#client.build(current);
        if (result.sha && result.sha !== item.sha) {
          await save({ phase: "failed", pending: null, busy: false, taskId: result.taskId, image: result.image, error: "打包提交与选择的版本不一致，已停止发布。" });
          return;
        }
        await save({ taskId: result.taskId, image: result.image, pending: null, verified: !!result.sha, phase: "packaged", busy: item.mode !== "package" });
        if (item.mode === "package") return;
      }
      if (cmd.action === "build" || cmd.action === "apply" || cmd.action === "publish") {
        const mode = cmd.action === "build" ? item.mode : cmd.action;
        const check = await this.#client.checkImage(current);
        if (check === "mismatch") {
          await save({ phase: "failed", busy: false, error: "镜像对应的提交不一致，已停止发布。" });
          return;
        }
        if (check === "unverified" && cmd.action === "build") {
          await save({ busy: false, error: "无法核实打包期间分支是否保持不变，已暂停。请核对镜像后再决定是否发布。" });
          return;
        }
        await save({ phase: "creating", mode, verified: check === "verified", pending: "create" });
        const pid = await this.#client.create(current);
        await save({ pid, linked: true, phase: "created" });
        let phase = await this.#client.status(current);
        if (mode === "apply") { await finish(phase); return; }
        await save({ pending: null, phase });
        if (phase === "approval" || phase === "created") phase = await this.#client.approved(current);
        if (phase === "ready") await start();
        else await track(phase);
        return;
      }
      if (!item.pid || await this.#client.status(item) !== item.phase) throw new DpaasError("工单状态变化，请先更新工单。");
      if (cmd.action === "start") { await start(); return; }
      await save({ pending: cmd.action });
      const pid = await this.#client.operate(cmd.action, item.pid);
      if (cmd.action === "promote") {
        if (pid === item.pid) throw new DpaasError("没有取得新的生产工单。");
        await save({ env: "prod", prePid: item.pid, pid, linked: true, phase: "created" });
      }
      await finish(await this.#client.status(current));
    } catch (error) {
      if (error instanceof PrecheckError && current.pending === "start") {
        current = { ...current, pending: null, phase: "ready" };
      }
      if (error instanceof BuildError && current.pending === "build") {
        current = { ...current, taskId: error.taskId };
        if (error.failed) current = { ...current, pending: null, phase: "failed" };
      }
      if (error instanceof PendingTicketError) {
        if (current.pending === "create") current = { ...current, pid: error.pid, linked: false };
        if (current.pending === "promote" && error.pid !== item.pid) {
          current = { ...current, env: "prod", prePid: item.pid, pid: error.pid, linked: false };
        }
      }
      const reason = error instanceof DpaasError ? error.message : "无法核实 DPaas 执行结果。";
      const phase = current.pending ? "uncertain" : current.phase === "checking" ? "failed" : current.phase;
      const failure = { busy: false, phase, error: current.pending ? reason + interrupted : reason } as const;
      await save(failure).catch(() => {
        // 磁盘不可写时保留最后一次已持久化的 busy 标记，重启只允许回查。
        this.#history = this.#history?.map(row => row.id === current.id ? { ...current, ...failure } : row) ?? [];
      });
    }
  }
}
