import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppName, Branch, DpaasError, GitUrl, Image, Pid, TaskId, type Connection, type DpaasProject, type Environment, type Release } from "./types.js";

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const invalid = () => new DpaasError("无法核实 dpass-ops 返回的结果，请检查脚本版本和平台记录。", 502);
const yes = (value: unknown) => value === true || value === "true";

function response(text: string): Row {
  try { return record(JSON.parse(text)); } catch { throw invalid(); }
}

function payload(text: string): unknown {
  const root = response(text);
  if (String(root.code) !== "20000" || root.success === false || root.error) throw invalid();
  return root.data;
}

function list(data: unknown): unknown[] {
  const row = record(data);
  const values = Array.isArray(data) ? data : row.items ?? row.list ?? row.apps ?? row.projects ?? row.images;
  if (!Array.isArray(values)) throw invalid();
  return values;
}

function appName(item: unknown): unknown {
  const row = record(item);
  return typeof item === "string" ? item : row.app_name ?? row.appname ?? row.appName ?? row.name;
}

function commitOf(value: unknown): string | null {
  const row = record(value);
  const sha = row.sha ?? row.commitSha ?? row.commit_sha ?? row.commitId ?? row.commit_id ?? row.git_commit;
  if (sha === undefined || sha === null) return null;
  if (typeof sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw invalid();
  return sha;
}

function imageOf(value: unknown): string {
  const raw = typeof value === "string" ? value : record(value).image ?? record(value).iname ?? record(value).imageName;
  const image = Image.safeParse(raw);
  if (!image.success) throw invalid();
  return image.data;
}

export class PendingTicketError extends DpaasError {
  constructor(readonly pid: string) { super("平台返回了工单号，提交结果仍待核实。", 502); }
}

export class BuildError extends DpaasError {
  constructor(readonly taskId: string, readonly failed: boolean) {
    super(failed ? "平台报告打包失败。" : "打包未返回最终结果，可按任务号更新进度。", 502);
  }
}

export class PrecheckError extends DpaasError {
  constructor() { super("预检后平台尚未允许启动，未执行发布。请更新工单后再继续。"); }
}

// 即使脚本以非零值退出，也保留已经生成的编号，不把错误回执当作成功。
function receiptError(command: string, text: string): DpaasError | undefined {
  if (!["package", "publish", "submit-pre-to-prod", "start-publish"].includes(command)) return;
  let root: Row;
  try { root = response(text); } catch { return; }
  const row = record(root.data);
  if (command === "start-publish") {
    // 仅识别 production.sh 在调用 action 之前生成的明确拒绝回执。
    if (String(root.code) === "50000" && root.message === "发布任务当前不允许开始发布" &&
        typeof row.operation_ApplyPublish === "boolean" && typeof row.operation_status === "string") return new PrecheckError();
    return;
  }
  if (command === "package") {
    const id = TaskId.safeParse(row.task_id);
    if (id.success) return new BuildError(id.data, String(root.code) === "50000" && row.status === "failed");
    return;
  }
  const value = command === "publish" ? row.pid : row.prod_pid ?? record(root.transition).prod_pid;
  const pid = Pid.safeParse(typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value);
  if (pid.success) return new PendingTicketError(pid.data);
}

function phaseOf(data: Row): Release["phase"] {
  const approved = yes(data.operation_ApprovePublish);
  const canStart = yes(data.operation_ApplyPublish);
  const status = data.operation_status;
  if (data.operation_env === "prod_advance" && (status === "回滚成功" || status === "发布已确认")) {
    if (!yes(data.operation_HasRollback)) throw invalid();
    return "cancelled";
  }
  switch (status) {
    case "": case "发布初始化": case "待审批": case "审批中": return "approval";
    case "审批通过": return approved && !canStart ? "ready" : "approval"; // start-publish 内置预检
    case "待发布": return approved && canStart ? "ready" : "approval";
    case "发布检查通过": case "发布中": case "取消预发中": return "publishing";
    case "上线成功": return "online";
    case "确认": case "发布已确认": return "confirmed";
    case "取消发布": case "发布已取消": case "已取消": case "回滚成功": return "cancelled";
    case "发布检查失败": case "检查超时-发布失败": case "强制关闭": case "工单被提前关闭":
    case "上线失败": case "发布失败": case "审批拒绝": case "审批驳回": return "failed";
    default: throw invalid();
  }
}

/** 标准输出仅在这里解析，进程错误、原始回包和凭证均不进入 HTTP 或历史记录。 */
export class DpaasClient {
  constructor(private readonly options: { homeDir: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) {}

  async #script(): Promise<string | null> {
    const { homeDir, env } = this.options;
    const dirs = env.DPASS_OPS_DIR ? [env.DPASS_OPS_DIR] : [
      join(homeDir, ".config/you-brain/dpass-ops"),
      ...[".codex", ".agents", ".claude"].map(dir => join(homeDir, dir, "skills/dpass-ops")),
    ];
    for (const dir of dirs) {
      if (!isAbsolute(dir)) continue;
      const scripts = join(dir, "scripts");
      try {
        await Promise.all(["production.sh", "config.sh", "api-client.sh"].map(name => access(join(scripts, name))));
        return join(scripts, "production.sh");
      } catch { /* 跳过不完整的技能目录。 */ }
    }
    return null;
  }

  async connection(): Promise<Connection> {
    if (!await this.#script()) return "missing";
    const dir = join(this.options.homeDir, ".dpass");
    const cache = join(dir, "token.cache");
    const config = join(dir, "config.json");
    const present = (file: string, query: string) =>
      this.#exec("jq", ["-e", query, file], 5000).then(value => value === "true", () => false);
    const mode = async (file: string) => stat(file).then(s => s.mode & 0o777, () => null);
    const [cacheMode, configMode] = await Promise.all([mode(cache), mode(config)]);
    if ([cacheMode, configMode].some(m => m !== null && m !== 0o600)) return "permissions";
    if (cacheMode && await present(cache, '(.expire | numbers) > now and ([.token,.username] | all(type == "string" and length > 0 and . != "null"))')) return "ready";
    if (configMode === null) return "setup";
    return await present(config, '[.user_name,.user_password] | all(type == "string" and length > 0)') ? "login" : "setup";
  }

  async login() {
    const script = await this.#script();
    if (!script || await this.connection() !== "login") throw new DpaasError("请刷新页面并检查本机 DPaas 配置。");
    // api-client.sh 按 $0 定位 config.sh。凭证由原脚本在本机读取，屏蔽其所有输出。
    const api = join(dirname(script), "api-client.sh");
    await this.#exec("bash", ["-c", 'umask 077; source "$0" && dpass_login_auto >/dev/null 2>&1', api], 30_000);
    if (await this.connection() !== "ready") throw new DpaasError("DPaas 登录失败，请检查配置和网络。");
  }

  async #exec(bin: string, args: string[], timeout: number): Promise<string> {
    const { env, signal, homeDir } = this.options;
    return new Promise((resolve, reject) => {
      execFile(bin, args, {
        env: { ...env, HOME: homeDir, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "ssh:https:http", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
        cwd: homeDir, signal, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim());
        if (bin === "git") return reject(new DpaasError("无法读取 Git 远端分支，请检查仓库访问权限和网络。", 502));
        const known = bin === "bash" && args[1] && receiptError(args[1], stdout);
        if (!known && bin === "bash" && args[1] === "package") {
          const prefix = "生产镜像打包已提交：app=" + args[2] + ", ref=" + args[3] + ", taskID=";
          const line = stderr.split(/\r?\n/).find(s => s.startsWith(prefix));
          const taskId = TaskId.safeParse(line?.slice(prefix.length));
          if (taskId.success) return reject(new BuildError(taskId.data, false));
        }
        reject(known || new DpaasError(error.killed || signal.aborted
          ? "DPaas 请求超时或中断，请先在平台核实进度。" : "dpass-ops 执行失败，请检查登录、应用权限和平台记录。", 502));
      });
    });
  }

  async #command(args: string[], timeout = 30_000) {
    const script = await this.#script();
    if (!script) throw new DpaasError("未找到完整的 dpass-ops，请安装后刷新。", 503);
    const out = await this.#exec("bash", [script, ...args], timeout);
    try { return payload(out); }
    catch (error) { throw receiptError(args[0]!, out) ?? error; }
  }

  async projects(env: Environment): Promise<string[]> {
    const rows = list(await this.#command(["publish-projects", env]));
    const apps = rows.map(item => AppName.safeParse(appName(item))).flatMap(v => v.success ? [v.data] : []);
    if (rows.length && !apps.length) throw invalid();
    return [...new Set(apps)].sort();
  }

  async info(env: Environment, app: string) {
    const row = record(await this.#command(["info", app]));
    if (appName(row) !== app) throw new DpaasError("未找到唯一匹配的生产应用。");
    const prod = AppName.safeParse(row.prod);
    const platform = env === "gray" ? row.gray : row.prod;
    if (!prod.success || typeof platform !== "string" || !/^dpaas(?:_[a-z0-9_-]+)?$/i.test(platform)) {
      throw new DpaasError("应用缺少生产打包配置或所选环境不支持 DPaas 发布。");
    }
    const git = GitUrl.safeParse(row.appgiturl);
    if (!git.success) throw new DpaasError("项目的 Git 地址缺失、含凭证或格式不受支持。");
    return { env, app, prod: prod.data, git: git.data, platform };
  }

  async #branches(git: string) {
    const refs = await this.#exec("git", ["ls-remote", "--heads", "--", git], 30_000);
    const branches = refs.split("\n").flatMap(line => {
      const match = /^([a-f0-9]{40}|[a-f0-9]{64})\s+refs\/heads\/(.+)$/.exec(line);
      const branch = Branch.safeParse(match?.[2]);
      return match?.[1] && branch.success ? [{ branch: branch.data, sha: match[1] }] : [];
    });
    if (!branches.length) throw new DpaasError("远端没有可用分支。");
    return branches;
  }

  async project(env: Environment, app: string): Promise<DpaasProject> {
    if (!(await this.projects(env)).includes(app)) throw new DpaasError("项目不在当前环境的发布列表，请刷新。");
    const project = await this.info(env, app);
    return { ...project, branches: await this.#branches(project.git) };
  }

  async build(r: Release) {
    const data = record(await this.#command(["package", r.app, r.branch, r.name], 16 * 60_000));
    const task = TaskId.safeParse(data.task_id);
    if (data.status !== "success" || !task.success) throw invalid();
    return { taskId: task.data, image: imageOf(data), sha: commitOf(data) };
  }

  async buildStatus(taskId: string) {
    // CLI 的 status 只保留状态和镜像，会丢弃原始详情中的提交号。
    const raw = await this.#readDetail("build", taskId);
    const data = typeof raw === "string" ? response(raw) : record(raw);
    if (data.status !== "success") throw new BuildError(taskId, data.status === "failed");
    return { image: imageOf(data), sha: commitOf(data) };
  }

  async #readDetail(kind: "build" | "transition" | "ticket", id: string) {
    const script = await this.#script();
    if (!script) throw invalid();
    const read = {
      build: 'require_session; api_request GET "/kube/ci/tektonci/detail?build=$(urlencode "$2")&user=$(urlencode "$DPASS_USERNAME")"',
      transition: 'require_session; api_request GET "/prod/cd/kruise/check?pid=$(urlencode "$2")"',
      ticket: 'publish_detail_response "$2"',
    }[kind];
    const out = await this.#exec("bash", ["-c", 'source "$1"; ' + read, "dpaas-detail", script, id], 30_000);
    return payload(out);
  }

  async checkTransition(prePid: string) {
    await this.#readDetail("transition", prePid);
  }

  async checkImage(r: Release, checkBranch = true) {
    if (!(await this.projects(r.env)).includes(r.app)) throw new DpaasError("当前环境已不允许发布此应用。");
    const info = await this.info(r.env, r.app);
    if (info.git !== r.git || info.prod !== r.prod || info.platform !== r.platform) {
      throw new DpaasError("应用配置已变化，已停止发布。");
    }
    const task = r.taskId ? await this.buildStatus(r.taskId) : null;
    if (task && task.image !== r.image) throw new DpaasError("打包任务对应的镜像已变化，已停止发布。");
    const images = list(await this.#command(["images", r.app]));
    const matches = images.filter(item => {
      try { return imageOf(item) === r.image; } catch { return false; }
    });
    if (!r.image || matches.length !== 1) throw new DpaasError("无法在应用镜像列表中唯一定位本次产物，已停止发布。");
    const commits = [task?.sha, commitOf(matches[0])].filter(Boolean);
    if (commits.some(sha => sha !== r.sha)) return "mismatch";
    if (commits.length || r.verified) return "verified";
    if (checkBranch && task && (await this.#branches(info.git)).some(b => b.branch === r.branch && b.sha === r.sha)) return "branch";
    return "unverified";
  }

  async create(r: Release): Promise<string> {
    if (!r.image) throw invalid();
    const data = record(await this.#command(["publish", "--create-only", r.env, r.name, r.app + "=" + r.image], 60_000));
    const pid = Pid.safeParse(data.pid);
    if (!pid.success) throw invalid();
    if (data.operation_env !== r.env || data.task !== r.name || data.state !== "created") throw new PendingTicketError(pid.data);
    return pid.data;
  }

  async status(r: Release, attaching = false): Promise<Release["phase"]> {
    if (!r.pid || !r.image) throw invalid();
    // publish-status 省略应用和回滚标志。复用同一脚本的详情查询及 /prod、/kube、/cce 路由。
    const data = record(await this.#readDetail("ticket", r.pid));
    const apps = data.publishApps ?? data.apps ?? data.projects ?? (data.image !== undefined ? [data] : undefined);
    const name = data.task_name ?? data.taskName ?? data.taskname ?? data.task ?? data.name;
    // 只有脚本明确返回的创建回执可在详情精简时建立关联。人工补录和异常回执需完整匹配。
    const requireScope = attaching || !r.linked;
    if (data.operation_env !== r.env || (data.pid !== undefined && String(data.pid) !== r.pid) ||
        ((requireScope || name !== undefined) && name !== r.name) ||
        ((requireScope || apps !== undefined) && (!Array.isArray(apps) || apps.length !== 1 ||
          appName(apps[0]) !== r.app || imageOf(apps[0]) !== r.image))) {
      throw new DpaasError("工单与当前环境、应用或镜像不一致，已停止操作。");
    }
    const phase = phaseOf(data);
    if (phase === "cancelled" && r.env === "prod_advance" && (r.pending === "cancel" || r.pending === "promote") &&
        !(yes(data.operation_HasRollback) && ["回滚成功", "发布已确认"].includes(String(data.operation_status)))) {
      throw new DpaasError("源预发尚未核实回滚。");
    }
    return phase;
  }

  async wait(pid: string) {
    await this.#command(["wait-publish", pid], 16 * 60_000);
  }

  async approved(r: Release): Promise<Release["phase"]> {
    const until = Date.now() + 15 * 60_000;
    while (Date.now() < until) {
      await delay(5000, undefined, { signal: this.options.signal });
      const phase = await this.status(r);
      if (phase !== "approval" && phase !== "created") return phase;
    }
    throw new DpaasError("等待审批已超时，请更新工单后手动继续。");
  }

  async operate(action: "start" | "confirm" | "promote" | "cancel", pid: string): Promise<string> {
    if (action === "promote") {
      const data = record(await this.#command(["submit-pre-to-prod", pid], 16 * 60_000));
      const next = Pid.safeParse(data.prod_pid);
      if (!next.success) throw invalid();
      const prod = record(data.production);
      if (data.pre_pid !== pid || data.transition_status !== "success" || prod.pid !== next.data || prod.operation_env !== "prod") {
        throw new PendingTicketError(next.data);
      }
      return next.data;
    }
    await this.#command([action === "confirm" ? "confirm-publish" :
      action === "cancel" ? "cancel-pre-release" : "start-publish", pid], action === "cancel" ? 16 * 60_000 : 60_000);
    return pid;
  }
}
