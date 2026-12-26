// Planner → Generator → Evaluator and evidence-based resume adapted from
// yetone/alma e41fc31 electron/tools/missionHarness.ts (MIT, LICENSE.alma).
import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { assertClean, executeAgent } from "./agent.js";
import { extractSkill, learn, selectSkills } from "./learning.js";
import { assessGoal, settleGoal } from "./goal.js";
import { LlmRequestError } from "../llm/errors.js";
import { endpointId } from "./runtime.js";
import { canBrowse } from "./browser.js";
import { canRunCommands } from "./sandbox.js";
import { verifyDelivery } from "./verification.js";
import { gradeEvaluation } from "./grading.js";
import { Team } from "./team.js";
import { ApprovalNeeded, Operations } from "./operations.js";
import { MissionStore, finishInterruptedLearning, interruptTools, summary } from "./store.js";
import { applyFiles, projectRoot, validateFiles } from "./workspace.js";
import {
  IntegrationSchema, type IntegrationRequest, MissionError, MissionActionSchema, MissionStartSchema, type Mission, type MissionAction, type MissionHttpPort,
  type MissionOptions, type PhoneAccess, type MissionPorts, type MissionRecord, type MissionStart, type Role, type Sprint,
} from "./types.js";

function view({ owner: _owner, endpoint: _endpoint, root: _root, research: _research, attemptBase: _base, approved: _approved, archive: _archive, catalog: _catalog, checkpoint: _checkpoint, requireReview: _review, ...run }: MissionRecord): Mission {
  return structuredClone(run);
}
function event(run: MissionRecord, role: Role, message: string) {
  run.events.push({ at: new Date().toISOString(), role, message });
  if (run.events.length > 400) run.events.shift();
}
function pause(run: MissionRecord, message: string, waiting: Mission["waiting"] = null) {
  delete run.approved;
  run.status = "paused";
  run.waiting = waiting;
  run.needsInput = waiting !== null;
  run.message = message;
  run.version++;
  event(run, run.phase, message);
}
function verified(sprint: Sprint) {
  const last = sprint.attempts.at(-1);
  return !!(sprint.passed && last?.passed && gradeEvaluation(sprint.criteria, { grades: last.grades, overallPassed: last.passed }).overallPassed);
}

export class MissionHarness implements MissionHttpPort {
  readonly #store: MissionStore;
  readonly #operations: Operations;
  readonly #team = new Team();
  readonly #active = new Map<string, AbortController>();
  readonly #live = new Map<string, MissionRecord>();
  readonly #applying = new Set<string>();
  readonly #mutating = new Set<string>();
  #closed = false;
  #checking = false;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(private readonly ports: MissionPorts) {
    this.#store = new MissionStore(ports.dataDir);
    this.#operations = new Operations(this.#store, () => this.#owner());
    this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 15000);
    this.#timer.unref();
  }
  #now() { return this.ports.now?.() ?? Date.now(); }
  #notice(run: MissionRecord) {
    if (run.owner !== this.#owner()) return;
    try { this.ports.notify?.(summary(run), run.message, run.waiting); } catch { /* best effort */ }
  }
  async tick() {
    if (this.#closed || this.#checking) return;
    this.#checking = true;
    try {
      for (const { id } of this.#store.scheduled(this.#owner())) {
        if (this.#active.size >= 4 || this.#closed) break;
        const run = this.#load(id);
        const now = this.#now();
        if (run.nextAt && now < run.nextAt && now < (run.expiresAt ?? 0)) continue;
        try {
          if (now >= (run.expiresAt ?? 0)) throw new MissionError("持续目标已到期，停止自动执行");
          const project = await this.#project(run.request.projectId);
          if (this.#closed || this.#load(id).version !== run.version) continue;
          if (project?.cwd !== (run.root ?? undefined)) throw new MissionError("项目目录发生变化");
          delete run.nextAt;
          run.status = "running";
          run.message = "";
          run.version++;
          event(run, "generator", "到达目标检查时间，继续执行");
          this.#launch(run);
        } catch (error) {
          if (this.#closed || run.owner !== this.#owner() || this.#load(id).status !== "scheduled") continue;
          run.status = "failed";
          run.version++;
          delete run.nextAt;
          run.message = error instanceof MissionError ? error.message : "无法继续目标检查";
          this.#store.save(run);
          this.#notice(run);
        }
      }
    } finally { this.#checking = false; }
  }
  #owner() { return createHash("sha256").update(this.ports.owner()).digest("hex"); }
  #load(id: string) { return this.#store.get(id, this.#owner()); }
  list() { return this.#store.list(this.#owner()); }
  get(id: string) {
    const current = this.#live.get(id);
    const run = this.#load(id);
    if (current && current.owner === run.owner && current.version === run.version && current.toolRuns) run.toolRuns = current.toolRuns;
    return view(run);
  }
  readonly #pendingPhones = new Map<string, PhoneAccess & { owner: string }>();
  #phones() {
    const owner = this.#owner();
    const result = this.#store.phones(owner);
    for (const [id, { owner: account, ...request }] of this.#pendingPhones) {
      if (this.#now() >= (request.expires ?? 0) || account !== owner) this.#pendingPhones.delete(id);
      else result.push(request);
    }
    return result;
  }
  phoneAccess(sender: { deviceId: string; name: string; publicKey: string }, request = false) {
    const owner = this.#owner();
    const id = createHash("sha256").update(JSON.stringify([owner, sender.deviceId, sender.publicKey])).digest("hex");
    const phones = this.#phones();
    const existing = phones.find(p => p.id === id);
    if (existing || !request) return existing;
    if (phones.length >= 20) throw new MissionError("待授权手机过多，请先在电脑上处理");
    const entry = { name: sender.name.slice(0, 80), id, enabled: false, memory: false, expires: this.#now() + 300000 };
    this.#pendingPhones.set(id, { owner, ...entry });
    return entry;
  }
  phoneList(allowed: (project: string) => boolean, library: boolean) {
    return this.#store.list(this.#owner(), allowed, true, library);
  }
  canNotifyPhone(id: string) {
    return this.#store.phones(this.#owner()).length > 0 && this.#load(id).request.mobile === true;
  }
  async integrations(input: IntegrationRequest, signal: AbortSignal) {
    const parsed = IntegrationSchema.parse(input);
    assertClean(parsed);
    if (parsed.action === "phone") {
      const current = this.#phones().find(p => p.id === parsed.id);
      if (!current) throw new MissionError("手机申请已失效，请重新申请");
      this.#store.setPhone(this.#owner(), { id: current.id, name: current.name, enabled: parsed.enabled, memory: parsed.memory });
      this.#pendingPhones.delete(current.id);
      return {};
    }
    return this.#operations.configure(parsed, signal);
  }
  revision(id: string, sprint: number, attempt: number) {
    this.#load(id);
    return this.#store.revision(id, sprint, attempt);
  }

  async manageModels(input: import("./types.js").ModelCommand) {
    if (!this.ports.manageModels) throw new MissionError("当前执行设备不支持模型管理");
    return this.ports.manageModels(input);
  }

  seen(id: string, version: number) {
    if (this.#load(id).version === version) this.ports.seen?.(id, version);
  }

  async options(): Promise<MissionOptions> {
    const owner = this.#owner();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const [llm, projects] = await Promise.all([
      this.ports.backend(), Promise.race([
        this.ports.projects().catch(() => null),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 4000); }),
      ]),
    ]).finally(() => clearTimeout(timer));
    if (this.#closed || owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    return {
      ...(this.ports.providers ? { providers: this.ports.providers() } : {}),
      phones: this.#phones(),
      servers: this.#store.servers(owner),
      skills: this.#store.skills(owner).filter(s => s.enabled),
      capabilities: { commands: canRunCommands(), browser: canBrowse() },
      ready: !!llm, provider: llm?.descriptor.provider ?? "", model: llm?.descriptor.model ?? "",
      projects: projects?.map(({ id, name }) => ({ id, name })) ?? [], projectError: !projects,
    };
  }

  async #project(id: string | null) {
    if (!id) return null;
    const project = (await this.ports.projects().catch(() => [])).find(p => p.id === id);
    if (!project) throw new MissionError("所选项目不可用，请检查 T3 连接和项目目录");
    return { ...project, cwd: await projectRoot(project.cwd) };
  }

  async start(input: MissionStart) {
    return this.#launch(await this.#create(input));
  }

  async #create(input: MissionStart) {
    const request = MissionStartSchema.parse(input);
    assertClean(request);
    const owner = this.#owner();
    const [backend, project] = await Promise.all([this.ports.backend(request.choice?.model || undefined, request.choice), this.#project(request.projectId)]);
    if (!backend) throw new MissionError("请先在设置中配置模型");
    if (this.#closed || owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    const now = new Date().toISOString();
    const run: MissionRecord = {
      skills: selectSkills(request, this.#store.skills(owner)), rounds: [], ...(request.goal ? { expiresAt: this.#now() + request.goal.expiresHours * 3600000 } : {}),
      id: randomUUID(), owner, endpoint: endpointId(backend.descriptor.baseUrl), request, provider: backend.descriptor.provider, model: backend.descriptor.model,
      title: "待规划任务", project: project?.name ?? null, root: project?.cwd ?? null,
      status: "running", phase: "planner", version: 1, calls: 0, createdAt: now, updatedAt: now,
      current: 0, total: 0, attemptBase: 0, sprints: [], notes: [], events: [], files: [], research: [],
      message: "", lesson: "", board: (request.peers ?? []).map(p => ({
        id: randomUUID(), job: p.assignment, device: p.device, path: "", result: "", state: "waiting",
      })), evidence: [], usage: [], compressed: 0, archive: [], waiting: null, needsInput: false, applied: false,
    };
    if (request.learning?.target && !run.skills.some(s => s.id === request.learning?.target)) {
      throw new MissionError("请先选择需要改进的技能");
    }
    this.#operations.bind(run);
    return run;
  }

  #launch(run: MissionRecord, permission?: "approve" | "deny") {
    if (this.#closed || run.owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    if (this.#active.size >= 4) throw new MissionError("已有四个任务在运行，请稍后再试");
    this.#store.save(run);
    this.#notice(run);
    const controller = new AbortController();
    this.#live.set(run.id, run);
    this.#active.set(run.id, controller);
    void this.#drive(run, controller.signal, permission).catch(error => {
      if (controller.signal.aborted) return;
      interruptTools(run);
      if (error instanceof ApprovalNeeded && run.calls >= (run.request.maxCalls ?? 600)) {
        error = new MissionError("已达到模型调用上限，未执行待授权工具");
      }
      if (error instanceof ApprovalNeeded && run.expiresAt && this.#now() >= run.expiresAt) {
        error = new MissionError("持续目标已到期，未执行待授权工具");
      }
      if (error instanceof ApprovalNeeded) {
        run.pendingTool = error.action;
        pause(run, error.message, "operation");
        this.#store.save(run);
        return;
      }
      delete run.approved;
      run.status = "failed";
      run.version++;
      run.message = error instanceof MissionError ? error.message : error instanceof LlmRequestError ? ({
        auth: "模型登录已失效或密钥不可用。请重新登录，或选择其他模型后重试。",
        network: "连接模型超时或网络中断。请重试，或换用其他模型。",
        rate_limit: "模型请求被限流。请稍后重试，或选择其他模型。",
        server: "模型服务未能完成请求。请重试，或在模型列表中测试连接。",
        client: "模型拒绝了这次请求。请检查所选模型是否可用，或切换模型。",
      })[error.kind] : "这一步未能完成，已保留进度。请重试或补充说明。";
      event(run, run.phase, run.message);
      this.#store.save(run);
    }).finally(() => {
      if (this.#active.get(run.id) === controller) {
        this.#operations.close(run.id, run.waiting === "operation");
        this.#notice(run);
        this.#active.delete(run.id);
        this.#live.delete(run.id);
      }
    });
    return view(run);
  }

  #upgrade(run: MissionRecord, content: NonNullable<MissionAction["skill"]>) {
    const selected = run.skills.find(s => s.id === run.request.learning?.target);
    if (!selected || run.upgraded || this.#mutating.has(selected.id)) throw new MissionError("该技能暂不可更新");
    const original = this.#load(selected.id);
    if (!original.skill?.enabled || original.skill.revision !== selected.revision ||
      original.request.projectId !== run.request.projectId) throw new MissionError("原技能已变更，本次未覆盖");
    original.previousSkill = structuredClone(original.skill);
    Object.assign(original.skill, { name: content.name, description: content.description, procedure: content.procedure });
    original.skill.revision++;
    original.version++;
    event(original, "evaluator", "已从后续任务改进技能 · v" + original.skill.revision);
    this.#store.save(original);
    run.upgraded = original.skill.revision;
  }

  async act(id: string, action: MissionAction) {
    if (this.#mutating.has(id)) throw new MissionError("正在处理此任务的其他操作，请刷新后重试");
    this.#mutating.add(id);
    try { return await this.#act(id, action); }
    finally { this.#mutating.delete(id); }
  }

  async #act(id: string, action: MissionAction) {
    const cmd = MissionActionSchema.parse(action);
    assertClean(cmd);
    const run = this.#load(id);
    if (this.#closed || run.version !== cmd.version) throw new MissionError("任务状态已变化，请刷新");
    if (cmd.action === "followup") {
      if (run.status !== "passed" || !cmd.note || run.invitedBy) throw new MissionError("请在任务完成后发送追问");
      // Continue the conversation, never replay file writes, grants or scheduled work.
      const { projectId, reviewPlan, mobile, accessLibrary, choice } = run.request;
      const next = await this.#create(MissionStartSchema.parse({
        brief: cmd.note, projectId, reviewPlan, mobile, accessLibrary, choice: cmd.choice ?? choice,
      }));
      if (next.owner !== run.owner || next.root !== run.root || this.#load(id).version !== cmd.version) {
        throw new MissionError("会话或工作区已变化，请刷新");
      }
      if (!cmd.choice && (run.provider !== next.provider || run.endpoint !== next.endpoint || run.model !== next.model)) {
        throw new MissionError("原模型配置已变化，请先选择追问使用的模型");
      }
      next.history = [...(run.history ?? []), {
        user: [run.request.brief, ...run.notes].join("\n").slice(0, 3000),
        answer: run.sprints.at(-1)?.attempts.at(-1)?.answer.slice(-7000) ?? "",
      }].slice(-4);
      return this.#launch(next);
    }
    if (cmd.action === "switchModel") {
      if (!cmd.choice || run.invitedBy || !["running", "paused", "failed", "scheduled"].includes(run.status)) {
        throw new MissionError("当前任务不能切换模型");
      }
      const backend = await this.ports.backend(cmd.choice.model || undefined, cmd.choice);
      if (!backend || this.#closed || run.owner !== this.#owner()) throw new MissionError("所选模型不可用");
      const current = this.#live.get(id) ?? this.#load(id);
      if (current.version !== cmd.version || current.status !== run.status) throw new MissionError("任务状态已变化，请刷新");
      this.ports.seen?.(current.id, current.version);
      current.request.choice = cmd.choice;
      current.request.models = {};
      delete current.request.fallback;
      current.provider = backend.descriptor.provider;
      current.model = backend.descriptor.model;
      current.endpoint = endpointId(backend.descriptor.baseUrl);
      current.version++;
      event(current, current.phase, "后续步骤使用 " + (current.model || current.provider));
      this.#store.save(current);
      return view(current);
    }
    if (cmd.action === "sharePhone" || cmd.action === "unsharePhone") {
      if (run.invitedBy) throw new MissionError("受邀协作必须在本机确认");
      const current = this.#live.get(id) ?? run;
      if (current.owner !== run.owner || current.version !== cmd.version) throw new MissionError("任务已变化");
      const share = cmd.action === "sharePhone";
      if (share === !!current.request.mobile) return view(current);
      current.request.mobile = share;
      // Do not invalidate a goal assessment or learning request already in progress.
      if (current.status !== "running" || !current.total || current.current < current.total) current.version++;
      event(current, current.phase, share ? "已允许授权手机管理" : "已停止手机管理");
      this.#store.save(current);
      if (share && current.needsInput) this.#notice(current);
      return view(current);
    }
    if (cmd.action === "updateSkill") {
      if (run.status !== "passed" || !cmd.skill || !run.skill) throw new MissionError("无可用技能草稿");
      this.#upgrade(run, cmd.skill);
      if (!run.skill.revision) Object.assign(run.skill, cmd.skill);
      run.version++;
      event(run, "evaluator", "已更新原技能");
      this.#store.save(run);
      return view(run);
    }
    if (cmd.action === "restoreSkill") {
      if (!run.previousSkill || !run.skill || run.status !== "passed") throw new MissionError("没有可恢复的旧版技能");
      const current = run.skill;
      run.skill = { ...run.previousSkill, revision: current.revision + 1 };
      run.previousSkill = current;
      run.version++;
      event(run, "evaluator", "已恢复上一个技能版本");
      this.#store.save(run);
      return view(run);
    }
    if (cmd.action === "saveSkill" || cmd.action === "disableSkill") {
      if (run.status !== "passed" || !run.skill) throw new MissionError("只有通过验收的任务可以提炼技能");
      if (run.skill.revision) run.previousSkill = structuredClone(run.skill);
      if (cmd.action === "saveSkill") {
        if (!cmd.skill) throw new MissionError("请检查技能内容");
        Object.assign(run.skill, cmd.skill, { enabled: true });
      } else run.skill.enabled = false;
      run.skill.revision++;
      run.version++;
      event(run, run.phase, run.skill.enabled ? "已批准技能" : "已停用技能");
      this.#store.save(run);
      return view(run);
    }
    if (cmd.action === "finishTodo") {
      if (run.status !== "passed" || !run.request.todo || !this.ports.finishTodo || run.todoDone ||
        (run.project && run.files.length && !run.applied)) throw new MissionError("暂不能标记 TODO 完成");
      try { await this.ports.finishTodo(run.request.todo); }
      catch { throw new MissionError("TODO 已变化或不可用，请在看板中核对"); }
      if (this.#closed || run.owner !== this.#owner()) throw new MissionError("账号已变化");
      run.todoDone = true;
      run.version++;
      event(run, run.phase, "已标记关联 TODO 完成");
      this.#store.save(run);
      return view(run);
    }
    if (cmd.action === "messageMember" || cmd.action === "stopMember") {
      const live = this.#live.get(id);
      const m = live?.board.find(s => s.id === cmd.memberId);
      if (!live || !m || !m.group || m.device || m.state !== "working") throw new MissionError("该成员已结束或不可用");
      if (cmd.action === "stopMember") this.#team.cancel(m.id);
      else {
        if (!cmd.note && !cmd.models?.generator) throw new MissionError("请填写指令或指定模型");
        if (cmd.models?.generator) m.model = cmd.models.generator;
        this.#team.post(live, m.group, "user", m.id, cmd.note || "下一步使用所选模型");
      }
      m.revision = (m.revision ?? 0) + 1;
      live.version++;
      this.#store.save(live);
      return view(live);
    }
    if (cmd.action === "stopTool") {
      if (run.status !== "running" || !cmd.toolId) throw new MissionError("工具不在执行中");
      this.#operations.stopTool(run, cmd.toolId);
      return this.get(id);
    }
    if (cmd.action === "steer") {
      const live = this.#live.get(id);
      if (run.total && run.current === run.total) throw new MissionError("交付阶段已结束，无法追加指令");
      if (!live || run.status !== "running" || !cmd.note) throw new MissionError("只能给执行中的任务追加指令");
      live.notes.push(cmd.note);
      live.version++;
      event(live, live.phase, "收到新指令，下一个模型步骤生效");
      this.#store.save(live);
      return view(live);
    }
    if (cmd.action === "apply") {
      if (run.status !== "passed" || !run.root || run.applied || !run.files.length ||
        !run.sprints.length || !run.sprints.every(verified)) throw new MissionError("尚无可应用的已验收变更");
      if (this.#applying.has(run.root)) throw new MissionError("该项目正在写入其他变更，请稍后重试");
      this.#applying.add(run.root);
      try {
        const project = await this.#project(run.request.projectId);
        if (project?.cwd !== run.root || this.#closed || run.owner !== this.#owner()) throw new MissionError("项目或账号已变化");
        await applyFiles(run.root, run.files, () => {
          if (this.#closed || run.owner !== this.#owner()) throw new MissionError("写入中断，已应用的文件将保留");
        });
        run.applied = true;
        run.version++;
        event(run, run.phase, "用户已应用项目变更");
        this.#store.save(run);
      } catch (e) {
        throw e instanceof MissionError ? e : new MissionError("写入中断，请检查文件。可重试，已应用的文件将跳过");
      } finally {
        this.#applying.delete(run.root);
        if (this.#closed && !this.#applying.size) this.#store.close();
      }
      return view(run);
    }
    const exhausted = run.calls >= (run.request.maxCalls ?? 600) || (run.expiresAt !== undefined && this.#now() >= run.expiresAt);
    if (cmd.action === "deny" && (run.waiting !== "operation" || exhausted)) {
      if (run.waiting !== "verification" && run.waiting !== "invitation" && run.waiting !== "operation") throw new MissionError("没有待审批的验证");
      run.status = "cancelled";
      this.#operations.close(id);
      delete run.pendingTool;
      run.message = "已拒绝请求，保留暂存产物";
      run.needsInput = false;
      run.waiting = null;
      run.version++;
      event(run, run.phase, run.message);
      this.#store.save(run);
      this.#notice(run);
      return view(run);
    }
    if (cmd.action === "resume" || cmd.action === "approve" || cmd.action === "deny") {
      const operation = run.waiting === "operation";
      if ((run.waiting === "verification" || run.waiting === "invitation" || operation) !== (cmd.action !== "resume")) throw new MissionError("需要明确批准本轮验证");
      if (run.waiting === "verification" && cmd.action === "approve") run.approved = true;
      if (run.status !== "paused" && run.status !== "failed") throw new MissionError("该任务不处于可继续状态");
      if (run.request.goal && (run.rounds.length >= run.request.goal.maxRounds || this.#now() >= (run.expiresAt ?? 0))) {
        throw new MissionError("持续目标已达到轮数或时间上限");
      }
      if (cmd.models) run.request.models = cmd.models;
      if (run.calls >= (run.request.maxCalls ?? 600)) throw new MissionError("已达到模型调用上限，请拆分任务");
      if (run.waiting === "question" && !cmd.note) throw new MissionError("请先回答任务中的问题");
      if (cmd.note) {
        run.notes.push(run.waiting === "question" ? "问题「" + run.message + "」\n答复「" + cmd.note + "」" : cmd.note);
      }
      const project = await this.#project(run.request.projectId);
      if (this.#closed || project?.cwd !== (run.root ?? undefined) || this.#load(id).version !== run.version) {
        throw new MissionError("项目或任务版本已变化");
      }
      const incomplete = run.sprints.findIndex(s => !verified(s));
      if (incomplete >= 0) {
        run.current = incomplete;
        const sprint = run.sprints[incomplete]!;
        sprint.passed = false;
        if (sprint.attempts.length - run.attemptBase >= run.request.maxAttempts) run.attemptBase = sprint.attempts.length;
      }
      run.status = "running";
      run.version++;
      run.waiting = null;
      run.needsInput = false;
      run.message = "";
      event(run, run.phase, "从已保存的进度继续");
      return this.#launch(run, operation && cmd.action !== "resume" ? cmd.action : undefined);
    }
    if (["passed", "cancelled"].includes(run.status)) throw new MissionError("任务已经结束");
    if (cmd.action === "pause" && run.status !== "running" && run.status !== "scheduled") throw new MissionError("该任务没有在运行");
    delete run.nextAt;
    this.#active.get(id)?.abort();
    this.#operations.close(id);
    delete run.pendingTool;
    interruptTools(run);
    this.#active.delete(id);
    this.#live.delete(id);
    if (finishInterruptedLearning(run)) event(run, run.phase, run.message);
    else if (cmd.action === "pause") pause(run, "已暂停，可补充要求后继续");
    else {
      run.status = "cancelled";
      run.version++;
      run.message = "已终止，保留已有产物";
      run.waiting = null;
      run.needsInput = false;
      event(run, run.phase, run.message);
    }
    this.#store.save(run);
    this.#notice(run);
    return view(run);
  }

  async #drive(run: MissionRecord, signal: AbortSignal, permission?: "approve" | "deny") {
    const ensure = () => {
      signal.throwIfAborted();
      if (run.owner !== this.#owner()) throw new MissionError("账号已切换，请切回原账号后继续");
      if (run.expiresAt && this.#now() >= run.expiresAt) throw new MissionError("持续目标已到期");
    };
    const record = (role: Role, message: string) => {
      ensure();
      run.phase = role;
      event(run, role, message);
      this.#store.save(run);
    };
    if (permission) {
      const step = run.pendingTool;
      delete run.pendingTool;
      if (!step) throw new MissionError("待授权操作已失效");
      const output = await this.#operations.execute(run, step, signal, msg => record("generator", msg), permission);
      ensure();
      run.checkpoint?.observations.push(step.tool + "\n" + output);
    }
    const execute = async (role: Role) => {
      ensure();
      const result = await executeAgent(run, role, { ...this.ports, operations: this.#operations, team: this.#team }, signal, record);
      ensure();
      return result;
    };
    const ask = (question: string) => {
      interruptTools(run);
      pause(run, question, "question");
      this.#store.save(run);
    };
    const peers = run.board.filter(m => m.device && m.state !== "done");
    if (peers.length) {
      const dispatch = this.ports.dispatch;
      if (!dispatch) throw new MissionError("远端派活不可用");
      const completed = await Promise.all(peers.map(async m => {
        const start = Date.now();
        let disconnects = 0;
        let problem = "等待远端处理超时，可在对端处理后继续查询";
        m.state = "waiting";
        m.result = "";
        record("researcher", "等待远端确认 · " + m.device);
        try {
          while (Date.now() - start < 600000) {
            ensure();
            const reply = await dispatch(m.device!, m.id, m.job);
            ensure();
            // Always query the same assignment. The receiver stores one invitation
            // per sender + id + assignment, even when a reply was lost after approval.
            if (reply.state === "offline") {
              problem = "连接中断，请检查设备状态后继续";
              if (++disconnects > 3) break;
              m.result = "连接中断，正在恢复查询 · " + disconnects + "/3";
              record("researcher", m.result + " · " + m.device);
              await sleep(1000 * 2 ** (disconnects - 1), undefined, { signal });
              continue;
            }
            if (disconnects) {
              disconnects = 0;
              m.result = "";
              problem = "等待远端处理超时，可在对端处理后继续查询";
              record("researcher", "已恢复连接 · " + m.device);
            }
            if (reply.state === "passed") {
              assertClean(reply.answer);
              if (!reply.answer.trim()) { problem = "对端未返回可用答复"; break; }
              m.state = "done";
              m.result = reply.answer.slice(0, 5000);
              record("researcher", "收到远端结果 · " + m.device);
              return true;
            }
            if (reply.state === "cancelled") { problem = "对端已拒绝邀请或终止任务"; break; }
            if (reply.state === "failed") { problem = "对端任务失败，请在对端处理后继续"; break; }
            if (reply.state !== "running" && reply.state !== "paused") { problem = "对端未返回有效状态"; break; }
            if (m.state !== "working" && reply.state === "running") {
              m.state = "working";
              record("researcher", "远端正在执行 · " + m.device);
            }
            await sleep(4000, undefined, { signal });
          }
        } catch { ensure(); problem = "远端不可用，请核对授权和任务状态"; }
        m.state = "blocked";
        m.result = problem;
        record("researcher", m.result);
        return false;
      }));
      ensure();
      if (completed.some(x => !x)) throw new MissionError("远端任务未完成，可在对端处理后继续");
    }
    if (!run.sprints.length) {
      const plan = await execute("planner");
      if (plan.tool === "ask") return ask(plan.question);
      if (plan.tool !== "plan") throw new MissionError("没有生成有效计划");
      run.research = [];
      run.title = plan.title;
      run.sprints = plan.sprints.map((s, index) => {
        const criteria = s.criteria.map((c, i) => ({ ...c, id: "c" + (i + 1), user: false }));
        if (index === plan.sprints.length - 1) {
          run.request.requirements.forEach((description, i) =>
            criteria.push({ id: "u" + (i + 1), description, threshold: 100, user: true }));
        }
        return { ...s, criteria, candidate: null, passed: false, attempts: [] };
      });
      run.total = run.sprints.length;
      event(run, "planner", "已制定 " + run.total + " 个阶段的验收标准");
      if (run.request.reviewPlan) pause(run, "请检查各阶段和验收标准，确认后开始执行", "plan");
      this.#store.save(run);
      if (run.waiting) return;
    }

    while (run.current < run.total) {
      ensure();
      const sprint = run.sprints[run.current]!;
      if (!sprint.candidate) {
        const result = await execute("generator");
        if (result.tool === "ask") return ask(result.question);
        if (result.tool !== "finish") throw new MissionError("执行者没有提交结果");
        run.research = [];
        sprint.candidate = result.answer;
        record("generator", "第 " + (sprint.attempts.length + 1) + " 次交付，等待独立验收");
      }
      const verification = run.request.verification;
      if (verification && run.current === run.total - 1 && !run.evidence.length) {
        if (verification.mode === "ask" && !run.approved) {
          pause(run, "请检查本轮暂存内容和验证项目，批准后执行一次", "verification");
          this.#store.save(run);
          return;
        }
        run.evidence = await verifyDelivery(run, signal, msg => record("evaluator", msg));
        ensure();
        delete run.approved;
        record("evaluator", "已保存本轮验证结果");
      }
      const report = await execute("evaluator");
      if (report.tool !== "evaluate") throw new MissionError("缺少验收报告");
      const evaluation = gradeEvaluation(sprint.criteria, report);
      const checks = validateFiles(run.files);
      const passed = evaluation.overallPassed && checks.every(c => c.ok) && run.evidence.every(e => e.ok);
      const attempt = sprint.attempts.length + 1;
      const revision = { sprint: run.current + 1, attempt };
      sprint.attempts.push({
        answer: sprint.candidate, attempt, passed, grades: evaluation.grades,
        feedback: report.feedbackSummary, checks: checks.map(c => c.text),
        ...(run.evidence.length ? { evidence: run.evidence } : {}),
      });
      run.evidence = [];
      sprint.candidate = null;
      sprint.passed = passed;
      event(run, "evaluator", "阶段 " + revision.sprint + " · 第 " + attempt + " 轮" + (passed ? "通过" : "未通过"));
      if (passed) {
        run.attemptBase = 0;
        run.current++;
        if (run.current === run.total) {
          run.lesson = report.lesson;
        }
      } else if (attempt - run.attemptBase >= run.request.maxAttempts) {
        if (run.request.goal) {
          settleGoal(run, { reached: false, reason: "阶段验收未通过 · " + report.feedbackSummary.slice(0, 300) }, this.#now());
          event(run, "evaluator", run.message);
        } else {
          run.status = "failed";
          run.version++;
          run.message = "本阶段已达到尝试上限，请检查验收反馈后决定是否继续";
        }
      }
      this.#store.save(run, revision);
      if (run.status !== "running") return;
    }
    if (run.request.goal && !run.rounds.at(-1)?.reached) {
      await assessGoal(run, this.ports, signal, record);
      ensure();
      event(run, "evaluator", run.message);
      if (run.status !== "passed") {
        this.#store.save(run);
        return;
      }
    } else run.message = run.request.goal ? "目标已达成" : "所有阶段均已通过验收";
    run.skill = extractSkill(run);
    if (run.request.learning) {
      run.status = "running";
      const completed = run.message;
      run.message = "已通过验收，正在提炼可复用经验";
      const version = run.version;
      try {
        record("evaluator", run.message);
        const suggestion = await learn(run, this.ports, signal, record);
        ensure();
        if (run.version !== version) throw new MissionError("要求已变化，跳过自动学习");
        run.learningNote = suggestion.reason;
        if (suggestion.reusable) {
          Object.assign(run.skill, suggestion.skill);
          if (run.request.learning.mode === "auto") {
            if (run.request.learning.target) this.#upgrade(run, suggestion.skill);
            else { run.skill.revision = 1; run.skill.enabled = true; }
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (run.owner !== this.#owner()) throw error;
        run.learningNote = error instanceof MissionError ? error.message : "本次学习未完成，保留草稿";
      }
      run.message = completed;
      event(run, "evaluator", run.learningNote);
    }
    run.status = "passed";
    run.version++;
    this.#store.save(run);
  }

  // Cross-device control stays on the originating host. No source, proposals,
  // prompts, answers or model configuration are returned to the dispatch relay.
  async remote(
    command: { action: "assist"; sender: string; id: string; assignment: string } | { action: "list" } | { action: "pause" | "resume"; id: string; version: number },
    allowed: (projectId: string) => boolean,
  ) {
    if (command.action === "assist") {
      // Bind the reply to the authenticated sender, account, assignment and request.
      const digest = createHash("sha256").update(JSON.stringify([this.#owner(), command.sender, command.id, command.assignment])).digest("hex");
      const id = digest.slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.+)$/, "$1-$2-4$3-8$4-$5");
      if (!this.#store.has(id, this.#owner())) {
        const run = await this.#create(MissionStartSchema.parse({ brief: command.assignment, maxCalls: 24, maxAttempts: 2 }));
        if (!this.#store.has(id, run.owner)) {
          run.id = id;
          run.invitedBy = command.sender;
          run.title = "远端协作邀请";
          pause(run, "批准后使用本机模型独立处理，最终答复会返回发起设备。", "invitation");
          this.#store.save(run);
          this.#notice(run);
        }
      }
      const job = this.#load(id);
      return { state: job.status, answer: job.status === "passed" ? job.sprints.at(-1)?.attempts.at(-1)?.answer.slice(0, 5000) ?? "" : "" };
    }
    const visible = (r: MissionRecord) => r.request.remote && (!r.request.projectId || allowed(r.request.projectId));
    if (command.action === "list") return this.#store.list(this.#owner(), allowed);
    const run = this.#load(command.id);
    if (!visible(run) || (command.action === "resume" && (run.waiting || run.status !== "paused"))) {
      throw new MissionError("任务需要在原设备上处理");
    }
    const result = await this.act(run.id, { action: command.action, version: command.version });
    return summary({ ...run, ...result });
  }

  stop() {
    if (this.#closed) return;
    clearInterval(this.#timer);
    this.#operations.stop();
    this.#closed = true;
    for (const [id, controller] of this.#active) {
      controller.abort();
      try {
        const run = this.#load(id);
        if (run.status === "running") {
          interruptTools(run);
          if (!finishInterruptedLearning(run)) pause(run, "服务停止，已保存进度");
          this.#store.save(run);
        }
      } catch { /* A task from a previous account is recovered on the next startup. */ }
    }
    this.#live.clear();
    this.#active.clear();
    if (!this.#applying.size) this.#store.close();
  }
}
