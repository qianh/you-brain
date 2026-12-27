// Planner → Generator → Evaluator and evidence-based resume adapted from
// yetone/alma e41fc31 electron/tools/missionHarness.ts (MIT, LICENSE.alma).
import { MissionBoards, type BoardAccess, type BoardCommand } from "./mission-boards.js";
import { MissionGit } from "./mission-git.js";
import { AlmaRuntime } from "./alma.js";
import { MissionDock } from "./mission-dock.js";
import { DockSchema, type DockCommand, type DockResult } from "./types.js";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { assertClean, executeAgent } from "./agent.js";
import { indexSkillFiles } from "./file-skills.js";
import { extractSkill, learn, selectSkills } from "./learning.js";
import { assessGoal, settleGoal } from "./goal.js";
import { reviewExecution } from "./execution-review.js";
import { LlmRequestError } from "../llm/errors.js";
import { endpointId } from "./runtime.js";
import { canBrowse } from "./browser.js";
import { canRunCommands } from "./sandbox.js";
import { verifyDelivery } from "./verification.js";
import { gradeEvaluation } from "./grading.js";
import { Team } from "./team.js";
import { ApprovalNeeded, Operations } from "./operations.js";
import { activity, deliveryProblem, describeAction, direct, fleetRequest, needsApprovalId, progressKey } from "./progress.js";
import { unresolved, updateJob } from "./devices.js";
import { MissionStore, finishInterruptedLearning, interruptTools, summary } from "./store.js";
import { picture } from "./mission-media.js";
import { applyFiles, recordWrites, rewindFiles, projectLocation, validateFiles, Workspace } from "./workspace.js";
import {
  IntegrationSchema, type IntegrationRequest, MissionError, MissionActionSchema, MissionStartSchema, WorkspaceRequest, type Mission, type MissionAction, type MissionHttpPort,
  type MissionOptions, type PhoneAccess, type MissionPorts, type MissionRecord, type MissionStart, type Role, type Sprint,
} from "./types.js";

function view({ forkedFrom: _forkedFrom, beforeWrite, checkout: _checkout, scheduledBy: _scheduledBy, renamed: _renamed, mcpBindings: _bindings, skillFiles: _files, owner: _owner, endpoint: _endpoint, root: _root, rootId: _rootId, research: _research, attemptBase: _base, approved: _approved, archive: _archive, catalog: _catalog, checkpoint: _checkpoint, requireReview: _review, refused: _refused, ...run }: MissionRecord): Mission {
  if (run.laterUntil && run.laterUntil <= Date.now()) delete run.laterUntil;
  if (beforeWrite?.length) run.rewindPaths = beforeWrite.map(file => file.path);
  return structuredClone(run);
}
function addNote(run: MissionRecord, cmd: MissionAction) {
  if (cmd.attachments?.length) {
    (run.noteFiles ??= {})[run.notes.length] = cmd.attachments.map(f => f.id);
    (run.request.attachments ??= []).push(...cmd.attachments);
  }
  if (run.waiting === "question") (run.questions ??= {})[run.notes.length] = run.message;
  const text = cmd.note ?? "";
  run.notes.push(run.waiting === "question" && text ? "问题「" + run.message + "」\n答复「" + text + "」" : text);
}
function event(run: MissionRecord, role: Role, message: string) {
  activity(run, message);
  run.events.push({ at: new Date().toISOString(), role, message });
  if (run.events.length > 400) run.events.shift();
}
function failureMessage(error: unknown): string {
  if (error instanceof MissionError) return error.message;
  if (!(error instanceof LlmRequestError)) return "这一步未能完成，已保留进度。请重试或补充说明。";
  // Provider errors can echo the prompt and schema. Only surface the cause.
  if ((error.kind === "server" || error.kind === "client") &&
      /invalid_json_schema|invalid schema for response_format|json_schema.{0,80}(?:unsupported|not supported)/i.test(error.message)) {
    return "模型拒绝了这一步的工具参数格式。进度已保存，可切换支持结构化输出的模型后重试。";
  }
  return {
    auth: "模型登录已失效或密钥不可用。请重新登录，或选择其他模型后重试。",
    network: "连接模型超时或网络中断。请重试，或换用其他模型。",
    rate_limit: "模型请求被限流。请稍后重试，或选择其他模型。",
    server: "模型服务未能完成请求。请重试，或在模型列表中测试连接。",
    client: "模型拒绝了这次请求。请检查所选模型是否可用，或切换模型。",
  }[error.kind];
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
  readonly #git: MissionGit;
  readonly #dock: MissionDock;
  readonly #alma: AlmaRuntime;
  readonly #team = new Team();
  readonly #active = new Map<string, AbortController>();
  readonly #live = new Map<string, MissionRecord>();
  readonly #applying = new Set<string>();
  readonly #mutating = new Set<string>();
  #closed = false;
  #checking = false;
  readonly #boards: MissionBoards;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(private readonly ports: MissionPorts) {
    this.#store = new MissionStore(ports.dataDir);
    this.#alma = new AlmaRuntime(ports.dataDir, () => this.#owner(), ports.almaRoot ?? AlmaRuntime.locate(), ports);
    this.#boards = new MissionBoards(this.#store);
    this.#git = new MissionGit(ports.dataDir, ports.gitRunner, () => ports.backend());
    this.#dock = new MissionDock(ports);
    this.#operations = new Operations(this.#store, () => this.#owner(), ports);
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
        if (this.#mutating.has(id) || run.status !== "scheduled") continue;
        const now = this.#now();
        if (run.nextAt && now < run.nextAt && now < (run.expiresAt ?? Infinity)) continue;
        const sending = !!run.request.sendAt && run.calls === 0;
        try {
          if (!sending && now >= (run.expiresAt ?? 0)) throw new MissionError("持续目标已到期，停止自动执行");
          const project = await this.#location(run);
          if (project?.cwd !== (run.root ?? undefined)) throw new MissionError("项目目录发生变化");
          if (sending && run.scheduledBy) {
            const sender = await this.ports.scheduledPhone?.(run.scheduledBy.device, run.request.projectId);
            const phone = sender && this.phoneAccess(sender);
            if (!run.request.mobile || !phone?.enabled || phone.id !== run.scheduledBy.grant || ((run.requiresLibrary || run.request.accessLibrary) && !phone.memory) ||
                ((run.worktree || run.request.workspace === "project" || run.request.devices) && !phone.execute)) {
              throw new MissionError("手机权限已变更，本次定时消息未发送");
            }
          }
          if (this.#closed || this.#mutating.has(id) || run.owner !== this.#owner() || this.#load(id).version !== run.version || this.#active.size >= 4) continue;
          if (sending) {
            if (run.request.goal) run.expiresAt = now + run.request.goal.expiresHours * 3600000;
            delete run.scheduledBy;
            delete run.request.sendAt;
          }
          delete run.nextAt;
          run.status = "running";
          run.message = "";
          run.version++;
          event(run, run.phase, sending ? "已按定时发送消息" : "到达目标检查时间，继续执行");
          this.#launch(run);
        } catch (error) {
          if (this.#closed || this.#mutating.has(id) || run.owner !== this.#owner() || this.#load(id).version !== run.version) continue;
          run.status = "failed";
          run.version++;
          delete run.nextAt;
          run.message = error instanceof MissionError ? error.message : "无法继续目标检查";
          this.#store.save(run);
          this.#notice(run);
        }
      }
      if (!this.#closed) await this.boards();
    } finally { this.#checking = false; }
  }
  #owner() { return createHash("sha256").update(this.ports.owner()).digest("hex"); }
  #load(id: string) { return this.#store.get(id, this.#owner()); }
  list() { return this.#store.list(this.#owner(), { conversations: true }); }
  search(query: string) { return this.#store.list(this.#owner(), { query }); }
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
  phoneAccess(sender: { deviceId: string; name: string; publicKey: string }, request = false): PhoneAccess | undefined {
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
  phoneList(allowed: (project: string) => boolean, library: boolean, execute = false, options?: { query?: string; conversations?: boolean }) {
    return this.#store.list(this.#owner(), { allowed, phone: true, library, execute, ...options });
  }
  phoneServer(id: string) {
    return this.#store.servers(this.#owner()).some(s => s.id === id && !s.oauth);
  }
  canNotifyPhone(id: string) {
    const run = this.#load(id);
    return !run.localOnly && run.request.mobile === true && this.#store.phones(this.#owner()).some(phone =>
      phone.enabled && (!(run.requiresLibrary || run.request.accessLibrary) || phone.memory) &&
      (!(run.worktree || run.request.workspace === "project" || run.request.devices) || phone.execute));
  }
  async integrations(input: IntegrationRequest, signal: AbortSignal) {
    const parsed = IntegrationSchema.parse(input);
    assertClean(parsed);
    if (parsed.action === "phone") {
      const current = this.#phones().find(p => p.id === parsed.id);
      if (!current) throw new MissionError("手机申请已失效，请重新申请");
      const interactive = parsed.enabled && parsed.execute && parsed.interactive;
      if (!interactive) this.#dock.revoke(current.id);
      this.#store.setPhone(this.#owner(), { id: current.id, name: current.name, enabled: parsed.enabled, memory: parsed.memory,
        ...(parsed.execute ? { execute: true } : {}), ...(interactive ? { interactive: true } : {}),
        ...(parsed.enabled && (parsed.alma ?? current.alma) ? {alma:true} : {}) });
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
    const result = await this.ports.manageModels(input);
    if (["add","change","refresh","toolModel"].includes(input.action)) await this.#alma.refreshModels();
    return result;
  }

  seen(id: string, version: number) {
    if (this.#load(id).version === version) this.ports.seen?.(id, version);
  }

  async openAlma(native = false) {
    if (this.#closed) throw new MissionError("服务已关闭");
    return this.#alma.open(native);
  }
  async refreshAlmaModels() {
    if (this.#closed) return;
    await this.#alma.refreshModels().catch(() => {});
  }
  async phoneAlma(sender: {deviceId:string; publicKey:string; name:string}) {
    const enabled = () => !this.#closed && this.phoneAccess(sender)?.alma === true;
    if (!enabled()) throw new MissionError("请在电脑的自主任务里授权这台手机使用完整 Alma");
    const origin = await this.openAlma();
    if (!enabled()) throw new MissionError("手机授权已变化");
    return { origin, authorized: enabled };
  }
  async options(): Promise<MissionOptions> {
    const owner = this.#owner();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const [llm, projects, searchProvider] = await Promise.all([
      this.ports.backend(), Promise.race([
        this.ports.projects().catch(() => null),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 4000); }),
      ]),
      this.ports.searchProvider?.().catch(() => null),
    ]).finally(() => clearTimeout(timer));
    if (this.#closed || owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    return {
      ...(this.ports.providers ? { providers: this.ports.providers() } : {}),
      phones: this.#phones(),
      servers: this.#store.servers(owner),
      skills: this.#store.skills(owner).filter(s => s.enabled),
      capabilities: { alma:this.#alma.available, boards: true, dock: true, terminal: !!this.ports.terminal, files: true, schedule: true, attachments: true, organize: true, commands: canRunCommands(), browser: canBrowse(), agent: true, skillFiles: !!this.ports.skillHome,
        devices: !!this.ports.devices, adjustTools: true, profile: canBrowse(), mcpOAuth: !!this.ports.mcpSecrets,
        webFetch: true, ...(searchProvider && this.ports.webSearch ? { searchProvider } : {}) },
      ready: !!llm, provider: llm?.descriptor.provider ?? "", model: llm?.descriptor.model ?? "",
      projects: projects?.map(({ id, name }) => ({ id, name })) ?? [], projectError: !projects,
    };
  }

  async #project(id: string | null, expected?: string) {
    if (!id) return null;
    const project = (await this.ports.projects().catch(() => [])).find(p => p.id === id);
    if (!project) throw new MissionError("所选项目不可用，请检查 T3 连接和项目目录");
    return { ...project, ...await projectLocation(project.cwd, expected) };
  }

  async #location(run: MissionRecord) {
    const host = await this.#project(run.request.projectId, run.checkout?.sourceId ?? run.rootId);
    if (!run.checkout) return host;
    if (!host) throw new MissionError("工作树缺少原项目");
    return { ...host, ...await this.#git.resolve(run, host) };
  }

  async #directory(projectId: string, missionId?: string) {
    if (!missionId) return this.#project(projectId);
    const run = this.#load(missionId);
    if (run.request.projectId !== projectId || run.invitedBy) throw new MissionError("项目与任务不匹配");
    return this.#location(run);
  }

  async boards(input?: BoardCommand, phone?: BoardAccess) {
    const owner = this.#owner();
    const current = () => !this.#closed && owner === this.#owner() && (!phone ||
      this.#store.phones(owner).some(p => p.id === phone.grant && p.enabled && p.execute));
    if (!current()) throw new MissionError("看板访问权限已变化");
    if (input?.action === "create") {
      if (!input.projectId || phone && !phone.allowed(input.projectId)) throw new MissionError("请选择已授权的项目");
      await this.#project(input.projectId);
      if (!current()) throw new MissionError("看板访问权限已变化");
    }
    return this.#boards.update(owner, {
      current, get: id => this.#store.get(id, owner), ready: () => current() && this.#active.size < 4,
      start: async (board, card, brief) => {
        const source = board.creators[card.id];
        const valid = async () => {
          if (source) {
            const identity = await this.ports.scheduledPhone?.(source.device, board.projectId);
            const grant = identity && this.phoneAccess(identity);
            if (!board.mobile || !grant?.enabled || !grant.execute || grant.id !== source.grant) throw new MissionError("手机授权已变化，请核对卡片");
          }
          if (!current()) throw new MissionError("看板访问权限已变化");
        };
        await valid();
        const tree = this.#store.worktree(owner, board.projectId);
        const run = await this.#create(MissionStartSchema.parse({ flow: "agent", workspace: "project",
          projectId: board.projectId, mobile: board.mobile, brief: [card.title, card.body].filter(Boolean).join("\n\n"), choice: board.choice,
          ...(tree.enabled ? { worktree: { base: tree.base } } : {}),
        }), source?.grant);
        run.title = card.title.slice(0, 70);
        run.boardContext = brief;
        await valid();
        return this.#launch(run);
      },
    }, input, phone);
  }

  async dock(input: DockCommand, sender = "desktop"): Promise<DockResult> {
    const cmd = DockSchema.parse(input);
    const owner = this.#owner();
    const valid = () => {
      if (this.#closed || this.#owner() !== owner) throw new MissionError("执行设备或账户已变化");
      if (sender !== "desktop") {
        const phone = this.#store.phones(owner).find(p => p.id === sender && p.enabled);
        if (!phone || !(phone.execute && phone.interactive) && !["git", "diff", "pr"].includes(cmd.action)) throw new MissionError("请在执行设备确认手机授权");
        if (cmd.missionId) {
          const task = this.#load(cmd.missionId);
          if (!task.request.mobile || task.localOnly || task.invitedBy ||
              (!phone.execute && (task.worktree || task.request.workspace === "project" || task.request.devices)) ||
              (!phone.memory && (task.requiresLibrary || task.request.accessLibrary))) throw new MissionError("手机无权访问本任务");
        }
      }
    };
    valid();
    const project = cmd.projectId ? await this.#directory(cmd.projectId, cmd.missionId) : null;
    valid();
    let result: DockResult;
    try {
      if (cmd.action === "browser") result = await this.#dock.browser(cmd, owner, sender);
      else {
        if (!project) throw new MissionError("请先选择工作区");
        if (cmd.action === "editFile") {
          if (!cmd.path || !cmd.edit || sender !== "desktop") throw new MissionError("请在电脑上编辑文件");
          const state = {root: project.cwd, rootId:project.rootId, files:[] as MissionRecord["files"]};
          const folder = new Workspace(state);
          const before = await folder.read(cmd.path);
          if (before !== cmd.edit.before) throw new MissionError("文件已被其他人修改，请保留草稿并刷新");
          await folder.stage(cmd.path,cmd.edit.text,before);
          await applyFiles(project.cwd,state.files,valid,project.rootId);
          result = {};
        } else if (cmd.action === "settings") {
          if (cmd.missionId || cmd.enabled !== undefined && cmd.base === undefined) throw new MissionError("工作树设置不完整");
          if (cmd.base) assertClean(cmd.base);
          result = { worktree: this.#store.worktree(owner, project.id, cmd.enabled, cmd.base) };
        } else if (cmd.action === "terminal") result = await this.#dock.terminal(project.cwd, cmd, owner, sender, valid);
        else result = await this.#git.info(project.cwd, cmd, cmd.missionId ? this.#load(cmd.missionId).worktree?.base : undefined, valid);
      }
      valid();
      return result;
    } catch (error) {
      if (error instanceof MissionError) throw error;
      throw new MissionError("执行设备未完成操作，请刷新核对");
    }
  }

  async workspace(input: unknown) {
    const { projectId, missionId, path, query, read } = WorkspaceRequest.parse(input);
    const owner = this.#owner();
    const project = await this.#directory(projectId, missionId);
    if (!project || this.#closed || owner !== this.#owner()) throw new MissionError("无法打开项目");
    const folder = new Workspace({ root: project.cwd, rootId: project.rootId, files: [] });
    try {
      if (read && /\.(png|jpe?g|webp|gif|avif|heic|heif)$/i.test(path)) {
        const raw = await folder.image(path);
        for (const size of [1920,1280,800,512]) {
          const preview = await picture(raw,size);
          if (this.#closed || owner !== this.#owner()) throw new MissionError("项目或账号已变化");
          if (preview.bytes.length < 540000) return { image: "data:image/jpeg;base64," + Buffer.from(preview.bytes).toString("base64") };
        }
        throw new MissionError("图片过大");
      }
      const result = read ? { text: await folder.read(path) } : await folder.browse(path, query);
      if (this.#closed || owner !== this.#owner()) throw new MissionError("项目或账号已变化");
      return result;
    } catch (error) {
      if (error instanceof MissionError) throw error;
      throw new MissionError("无法打开该目录或文件，请选择可读的 UTF-8 文本");
    }
  }

  upload(input: unknown, sender = "desktop") {
    return this.#store.attachments.upload(this.#owner(), sender, input);
  }

  attachment(id: string, file: string, offset: number) {
    return this.#store.attachments.read(this.#load(id), file, offset);
  }

  async start(input: MissionStart, sender = "desktop", device = "") {
    return this.#send(await this.#create(input, sender), sender, device);
  }

  #send(run: MissionRecord, sender: string, device: string) {
    // Creating a run awaits model and project lookups. Verify again immediately
    // before claiming a draft so two requests cannot send it to different runs.
    if (run.version === 1) this.#store.attachments.verify(run.owner, sender, run.request.attachments);
    if (!run.request.sendAt) return this.#launch(run);
    if (run.request.sendAt <= this.#now()) throw new MissionError("请选择未来的发送时间");
    if (this.#closed || run.owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    run.status = "scheduled";
    run.needsInput = false;
    run.waiting = null;
    run.nextAt = run.request.sendAt;
    if (sender !== "desktop") run.scheduledBy = { grant: sender, device };
    if (run.request.goal) run.expiresAt = run.nextAt + run.request.goal.expiresHours * 3600000;
    run.message = "等待定时发送";
    delete run.activity;
    event(run, run.phase, run.message);
    this.#store.save(run);
    return view(run);
  }

  async #create(input: MissionStart, sender = "desktop", previous?: MissionRecord, retry = false) {
    const request = MissionStartSchema.parse(input);
    assertClean(request);
    if (retry && previous) {
      // A retry can only reuse files on the original opening message. Never
      // accept a caller-provided upload id for a retained file.
      const supplements = new Set(Object.values(previous.noteFiles ?? {}).flat());
      const original = previous.request.attachments?.filter(f => !supplements.has(f.id)) ?? [];
      if (JSON.stringify(request.attachments ?? []) !== JSON.stringify(original)) throw new MissionError("原消息附件已变化");
    } else this.#store.attachments.verify(this.#owner(), sender, request.attachments);
    if (request.workspace === "project" && !request.projectId) throw new MissionError("请先选择要操作的项目");
    if (request.flow === "agent" && (request.reviewPlan || request.goal || request.requirements.length || request.learning || request.verification)) {
      request.flow = "sprint";
    }
    const owner = this.#owner();
    const [backend, project] = await Promise.all([this.ports.backend(request.choice?.model || undefined, request.choice), previous ? this.#location(previous) : this.#project(request.projectId)]);
    if (!backend) throw new MissionError("请先在设置中配置模型");
    if (this.#closed || owner !== this.#owner()) throw new MissionError("当前账号或服务已变化");
    const now = new Date().toISOString();
    const run: MissionRecord = {
      ...(request.accessLibrary ? { requiresLibrary: true } : {}),
      skills: selectSkills(request, this.#store.skills(owner)), rounds: [], ...(request.goal ? { expiresAt: this.#now() + request.goal.expiresHours * 3600000 } : {}),
      id: randomUUID(), owner, endpoint: endpointId(backend.descriptor.baseUrl), request, provider: backend.descriptor.provider, model: backend.descriptor.model,
      title: "待规划任务", project: project?.name ?? null, root: project?.cwd ?? null, ...(project && { rootId: project.rootId }),
      status: "running", phase: "planner", version: 1, calls: 0, createdAt: now, updatedAt: now,
      current: 0, total: 0, attemptBase: 0, sprints: [], notes: [], events: [], files: [], research: [],
      message: "", lesson: "", board: (request.peers ?? []).map(p => ({
        id: randomUUID(), job: p.assignment, device: p.device, path: "", result: "", state: "waiting",
      })), evidence: [], usage: [], compressed: 0, archive: [], waiting: null, needsInput: false, applied: false,
    };
    if (request.learning?.target && !run.skills.some(s => s.id === request.learning?.target)) {
      throw new MissionError("请先选择需要改进的技能");
    }
    if (previous?.worktree && previous.checkout) {
      run.worktree = previous.worktree;
      run.checkout = previous.checkout;
    } else if (request.worktree) {
      if (request.sendAt && request.sendAt <= this.#now()) throw new MissionError("请选择未来的发送时间");
      if (!request.sendAt && this.#active.size >= 4) throw new MissionError("已有四个任务在运行，请稍后再试");
      if (sender !== "desktop" && !this.#store.phones(owner).some(p => p.id === sender && p.enabled && p.execute && p.interactive)) {
        throw new MissionError("创建工作树需要手机终端与 Git 操作权限");
      }
      await this.#git.create(run, request.worktree.base);
      event(run, run.phase, "已创建独立工作树 " + run.worktree!.branch + " · " + run.worktree!.base);
    }
    this.#operations.bind(run);
    await indexSkillFiles(run, this.ports.skillHome);
    if (this.#closed || owner !== this.#owner()) throw new MissionError("账号已切换");
    if (direct(run)) {
      run.title = (request.brief || request.attachments!.map(f => f.name).join("、")).replace(/\s+/g, " ").slice(0, 70);
      run.phase = "generator";
      run.activity = "正在处理请求";
    }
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
        if (needsApprovalId(error.action.tool) || (error.action.tool === "web" && run.request.web?.profile)) run.approvalId = randomUUID();
        pause(run, "等待你确认 · " + describeAction(error.action), "operation");
        this.#store.save(run);
        return;
      }
      delete run.approved;
      run.status = "failed";
      run.version++;
      run.message = failureMessage(error);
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

  async act(id: string, action: MissionAction, sender = "desktop", device = "") {
    if (this.#mutating.has(id)) throw new MissionError("正在处理此任务的其他操作，请刷新后重试");
    this.#mutating.add(id);
    try { return await this.#act(id, action, sender, device); }
    finally { this.#mutating.delete(id); }
  }

  async #act(id: string, action: MissionAction, sender: string, device: string) {
    const cmd = MissionActionSchema.parse(action);
    assertClean(cmd);
    const run = this.#load(id);
    if (this.#closed || run.version !== cmd.version) throw new MissionError("任务状态已变化，请刷新");
    if (run.request.sendAt && !run.calls && !["organize", "sharePhone", "unsharePhone"].includes(cmd.action)) {
      if (sender !== "desktop" && run.scheduledBy?.grant !== sender) {
        throw new MissionError("只能在执行电脑或发送这条定时消息的手机上操作");
      }
      if (cmd.action !== "reschedule" && cmd.action !== "cancel") {
        throw new MissionError("请使用修改定时、立即发送或取消");
      }
    }
    if (cmd.attachments?.length) {
      if (!["followup", "steer", "resume"].includes(cmd.action) || run.invitedBy) throw new MissionError("该操作不能附带文件");
      if (cmd.action !== "followup") {
        this.#store.attachments.verify(run.owner, sender, cmd.attachments, run.request.attachments);
      }
    }
    const hasMessage = !!(cmd.note || cmd.attachments?.length);
    if (cmd.sendAt !== undefined && cmd.action !== "reschedule" && cmd.action !== "followup") {
      throw new MissionError("当前操作不支持定时发送");
    }
    if (cmd.action === "reschedule") {
      if (!["scheduled", "failed"].includes(run.status) || !run.request.sendAt || run.calls || cmd.sendAt === undefined) {
        throw new MissionError("无法修改这条定时消息");
      }
      if (cmd.note !== undefined) {
        if (!cmd.note && !run.request.attachments?.length) throw new MissionError("请输入消息");
        run.request.brief = cmd.note;
        if (!run.renamed && cmd.note) run.title = cmd.note.slice(0, 70);
      }
      run.version++;
      if (cmd.sendAt) {
        run.request.sendAt = cmd.sendAt;
        return this.#send(run, run.scheduledBy?.grant ?? "desktop", run.scheduledBy?.device ?? "");
      }
      const project = await this.#location(run);
      if (project?.cwd !== (run.root ?? undefined) || this.#load(id).version !== cmd.version) throw new MissionError("项目或任务已变化");
      delete run.request.sendAt;
      delete run.scheduledBy;
      delete run.nextAt;
      run.status = "running";
      run.message = "";
      if (run.request.goal) run.expiresAt = this.#now() + run.request.goal.expiresHours * 3600000;
      return this.#launch(run);
    }
    if (cmd.action === "organize") {
      const current = this.#live.get(id) ?? run;
      if (current.owner !== run.owner || current.version !== cmd.version) throw new MissionError("任务状态已变化，请刷新");
      if (cmd.title) {
        current.title = cmd.title;
        current.renamed = true;
      }
      if (cmd.pinned !== undefined) current.pinned = cmd.pinned;
      if (cmd.archived !== undefined) current.archived = cmd.archived;
      if (cmd.laterUntil !== undefined) {
        if (cmd.laterUntil > Date.now()) current.laterUntil = cmd.laterUntil;
        else delete current.laterUntil;
      }
      if (current.status !== "running" || !current.total || current.current < current.total) current.version++;
      this.#store.save(current);
      return view(current);
    }
    if (cmd.action === "retryTurn" || cmd.action === "rewindFiles") {
      if (run.invitedBy || this.#active.has(id) || !["passed","failed","cancelled"].includes(run.status)) {
        throw new MissionError("请等待本轮结束后再操作");
      }
      const verify = () => {
        if (this.#closed || run.owner !== this.#owner() || this.#load(id).version !== cmd.version) throw new MissionError("任务或账号已变化");
        if (sender === "desktop") return;
        const phone = this.#store.phones(run.owner).find(p => p.id === sender && p.enabled);
        if (!phone || !run.request.mobile || run.localOnly ||
          (cmd.action === "rewindFiles" || run.worktree || run.request.workspace === "project" || run.request.devices) && !phone.execute ||
          (run.requiresLibrary || run.request.accessLibrary) && !phone.memory) throw new MissionError("当前手机授权已发生变化");
      };
      verify();
      if (cmd.action === "rewindFiles") {
        if (!run.beforeWrite?.length || !run.root || (await this.#location(run))?.cwd !== run.root) throw new MissionError("没有可恢复的文件");
        if ([...this.#live.values()].some(m => m.root === run.root)) throw new MissionError("此工作区还有任务在运行");
        await rewindFiles(run.root, run.beforeWrite, verify, run.rootId);
        verify();
        event(run, run.phase, "已恢复本轮写入的 " + run.beforeWrite.length + " 个文件。外部命令及部署不受影响。");
        delete run.beforeWrite;
        run.applied = false;
        run.version++;
        this.#store.save(run);
        return view(run);
      }
      const supplements = new Set(Object.values(run.noteFiles ?? {}).flat());
      const files = run.request.attachments?.filter(f => !supplements.has(f.id));
      const { projectId, reviewPlan, mobile, accessLibrary, choice, flow, workspace, devices, team, network, requirements } = run.request;
      const next = await this.#create(MissionStartSchema.parse({
        brief: cmd.note ?? run.request.brief, attachments: files?.length ? files : undefined,
        projectId, reviewPlan, mobile, accessLibrary, choice: cmd.choice ?? choice, flow, workspace, devices, team, network, requirements,
      }), sender, run, true);
      verify();
      if (!cmd.choice && (run.provider !== next.provider || run.endpoint !== next.endpoint || run.model !== next.model))
        throw new MissionError("原模型配置已变化，请重新选择模型");
      if (run.localOnly) next.localOnly = true;
      if (run.requiresLibrary) next.requiresLibrary = true;
      next.forkedFrom = id;
      if (run.previousId) next.previousId = run.previousId;
      if (run.boardContext) next.boardContext = run.boardContext;
      if (run.history) next.history = run.history;
      if (run.previousTurns) next.previousTurns = run.previousTurns;
      // Keep both branches. No approvals, pending writes, or timers are reused.
      return this.#launch(next);
    }
    if (cmd.action === "followup") {
      if (run.status !== "passed" || !hasMessage || run.invitedBy) throw new MissionError("请在任务完成后发送追问");
      // Continue the conversation, never replay file writes, grants or scheduled work.
      const { projectId, reviewPlan, mobile, accessLibrary, choice, flow, workspace, devices, team, network } = run.request;
      const next = await this.#create(MissionStartSchema.parse({
        brief: cmd.note, attachments: cmd.attachments, sendAt: cmd.sendAt, projectId, reviewPlan, mobile, accessLibrary, choice: cmd.choice ?? choice, flow, workspace, devices, team, network,
      }), sender, run);
      if (next.owner !== run.owner || next.root !== run.root || (run.rootId && next.rootId !== run.rootId) || this.#load(id).version !== cmd.version) {
        throw new MissionError("会话或工作区已变化，请刷新");
      }
      if (!cmd.choice && (run.provider !== next.provider || run.endpoint !== next.endpoint || run.model !== next.model)) {
        throw new MissionError("原模型配置已变化，请先选择追问使用的模型");
      }
      if (run.localOnly) next.localOnly = true;
      if (run.requiresLibrary || run.request.accessLibrary) next.requiresLibrary = true;
      // A follow-up has its own execution and approvals but stays in the same conversation.
      next.previousId = run.id;
      if (run.boardContext) next.boardContext = run.boardContext;
      next.previousTurns = [...(run.previousTurns ?? (run.history || []).map(() => "")), run.id].slice(-4);
      next.title = run.title;
      next.renamed = true;
      if (run.pinned) next.pinned = true;
      next.history = [...(run.history ?? []), {
        ...(run.request.attachments?.length && { attachments: run.request.attachments }),
        ...(run.notes.length && { brief: run.request.brief, notes: run.notes }),
        ...(run.noteFiles && { noteFiles: run.noteFiles }),
        ...(run.questions && { questions: run.questions }),
        user: [run.request.brief, ...run.notes].join("\n").slice(0, 3000),
        answer: (run.answer ?? run.sprints.at(-1)?.attempts.at(-1)?.answer ?? "").slice(-7000),
      }].slice(-4);
      return this.#send(next, sender, device);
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
      if (cmd.action === "sharePhone" && current.localOnly) throw new MissionError("包含本机专用内容的任务不能共享给手机");
      if (current.owner !== run.owner || current.version !== cmd.version) throw new MissionError("任务已变化");
      const share = cmd.action === "sharePhone";
      // A follow-up can contain its parent's messages and attachments. Revoking
      // the conversation must also remove access through old turns and branches.
      const ids = share ? [id] : this.#store.sharedConversation(run.owner, id);
      if (ids.some(key => key !== id && this.#mutating.has(key))) throw new MissionError("会话正在更新，请刷新后重试");
      const turns = ids.map(key => key === id ? current : this.#live.get(key) ?? this.#load(key));
      for (const turn of turns) {
        if (share === !!turn.request.mobile) continue;
        turn.request.mobile = share;
        // Do not invalidate a goal assessment or learning request already in progress.
        if (turn.status !== "running" || !turn.total || turn.current < turn.total) turn.version++;
        event(turn, turn.phase, share ? "已允许授权手机管理" : "已停止手机管理");
      }
      this.#store.saveConversation(turns);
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
    if (cmd.action === "messageGroup" || cmd.action === "stopGroup") {
      const live = this.#live.get(id);
      const group = live?.board.find(m => m.id === cmd.memberId && !m.device)?.group;
      const members = live?.board.filter(m => m.group === group && !m.device && m.state === "working");
      if (!live || !group || !members?.length) throw new MissionError("协作组已结束或不可用");
      if (cmd.action === "stopGroup") {
        for (const member of members) this.#team.cancel(member.id);
      } else {
        if (!cmd.note?.trim()) throw new MissionError("请填写消息");
        this.#team.post(live, group, "user", "all", cmd.note.trim());
        for (const member of members) member.revision = (member.revision ?? 0) + 1;
      }
      live.version++;
      this.#store.save(live);
      return view(live);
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
    if (cmd.action === "refreshJob" || cmd.action === "stopJob") {
      const port = this.ports.devices;
      const job = run.jobs?.find(j => j.id === cmd.toolId);
      if (!port || !job || run.invitedBy || !run.request.devices || !unresolved(job) ||
        !["paused", "failed", "cancelled"].includes(run.status)) throw new MissionError("请在本机暂停后管理未完成的派活");
      const valid = () => {
        if (this.#closed || run.owner !== this.#owner() || this.#load(id).version !== cmd.version) {
          throw new MissionError("任务状态已变化，请刷新");
        }
      };
      const turn = job.runId;
      try {
        updateJob(job, await port.read(job));
        valid();
        if (cmd.action === "stopJob" && unresolved(job) && (!turn || job.runId === turn)) {
          updateJob(job, await port.stop(job));
          valid();
          if (job.state === "stopping") updateJob(job, await port.read(job));
        }
      } catch { updateJob(job, { state: "unknown", summary: "未收到对端确认，请稍后刷新或在对端检查" }); }
      valid();
      run.version++;
      if (run.status === "cancelled" && !run.jobs?.some(unresolved)) run.message = "本机已终止，所有对端已结束。";
      event(run, run.phase, job.name + " · " + (cmd.action === "stopJob" ? "已核对停止结果" : "已刷新对端状态"));
      this.#store.save(run);
      return view(run);
    }
    if (cmd.action === "stopTool") {
      if (run.status !== "running" || !cmd.toolId) throw new MissionError("工具不在执行中");
      this.#operations.stopTool(run, cmd.toolId);
      return this.get(id);
    }
    if (cmd.action === "steer") {
      const live = this.#live.get(id);
      if (run.total && run.current === run.total) throw new MissionError("交付阶段已结束，无法追加指令");
      if (!live || run.status !== "running" || !hasMessage) throw new MissionError("只能给执行中的任务追加指令");
      delete live.refused;
      addNote(live, cmd);
      live.version++;
      event(live, live.phase, "收到新指令，下一个模型步骤生效");
      this.#store.save(live);
      return view(live);
    }
    if (cmd.action === "apply") {
      if (run.status !== "passed" || !run.root || run.applied || !run.files.length ||
        (direct(run) ? !run.answer || validateFiles(run.files).some(c => !c.ok) :
          !run.sprints.length || !run.sprints.every(verified))) throw new MissionError("尚无可应用的已验收变更");
      if (this.#applying.has(run.root)) throw new MissionError("该项目正在写入其他变更，请稍后重试");
      this.#applying.add(run.root);
      try {
        const project = await this.#location(run);
        if (project?.cwd !== run.root || this.#closed || run.owner !== this.#owner()) throw new MissionError("项目或账号已变化");
        await applyFiles(run.root, run.files, () => {
          if (this.#closed || run.owner !== this.#owner()) throw new MissionError("写入中断，已应用的文件将保留");
        }, run.rootId);
        recordWrites(run, run.files);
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
      delete run.approvalId;
      await this.#stopJobs(run);
      run.message = run.jobs?.some(unresolved) ? "已拒绝请求，仍有设备未确认停止，请在对端核对" : "已拒绝请求，保留暂存产物";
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
      if (cmd.action === "approve" && operation && (needsApprovalId(run.pendingTool?.tool) || run.approvalId) &&
        (!run.approvalId || cmd.approvalId !== run.approvalId)) throw new MissionError("请在新版任务详情中核对本次具体操作后批准");
      if ((run.waiting === "verification" || run.waiting === "invitation" || operation) !== (cmd.action !== "resume")) throw new MissionError("需要明确批准本轮验证");
      if (run.waiting === "verification" && cmd.action === "approve") run.approved = true;
      if (run.status !== "paused" && run.status !== "failed") throw new MissionError("该任务不处于可继续状态");
      if (run.request.goal && (run.rounds.length >= run.request.goal.maxRounds || this.#now() >= (run.expiresAt ?? 0))) {
        throw new MissionError("持续目标已达到轮数或时间上限");
      }
      if (cmd.models) run.request.models = cmd.models;
      if (run.calls >= (run.request.maxCalls ?? 600)) throw new MissionError("已达到模型调用上限，请拆分任务");
      if (run.waiting === "question" && !hasMessage && !cmd.access) throw new MissionError("请先回答任务中的问题");
      if (cmd.access) {
        if (cmd.action !== "resume" || run.invitedBy || (run.waiting !== "blocked" && run.waiting !== "question")) {
          throw new MissionError("此时无法变更工作区或设备访问权限");
        }
        if (cmd.access.projectId) {
          if (run.root || run.files.length) throw new MissionError("已有项目或暂存文件，不能更换工作区");
          const selected = await this.#project(cmd.access.projectId);
          if (!selected) throw new MissionError("请先选择项目");
          run.request.projectId = selected.id;
          run.project = selected.name;
          run.root = selected.cwd;
          run.rootId = selected.rootId;
        }
        if (cmd.access.workspace && !run.root) throw new MissionError("请先选择真实项目");
        if (cmd.access.workspace) run.request.workspace = "project";
        if (cmd.access.devices) run.request.devices = true;
        if (cmd.access.deviceScope) {
          const selected = new Set(cmd.access.deviceScope);
          if (!run.request.devices || [...selected].some(id => !run.inventory?.some(d => d.id === id))) {
            throw new MissionError("设备清单已变化，请刷新后重选");
          }
          if (run.jobs?.some(j => unresolved(j) && !selected.has(j.device))) {
            throw new MissionError("要移除的设备仍有任务，请先刷新结果或确认停止");
          }
          run.deviceScope = [...selected];
          const names = run.inventory!.filter(d => selected.has(d.id)).map(d => d.name);
          run.notes.push("用户确认本轮仅处理设备 " + names.join("、") + "。其他设备不执行，也不计入本次完成范围。");
        }
        if (cmd.access.tools) {
          const { web, network, shell, mcp, mcpSources, skillSources, accessLibrary, team } = cmd.access.tools;
          if (accessLibrary || run.request.accessLibrary) run.requiresLibrary = true;
          Object.assign(run.request, { web, network, shell, mcp, mcpSources, accessLibrary, team });
          this.#operations.bind(run);
          if (skillSources) {
            run.request.skillSources = skillSources;
            delete run.skillFiles;
            await indexSkillFiles(run, this.ports.skillHome);
          }
          delete run.activeTools;
        }
        event(run, run.phase, "已按你的选择更新本任务的可用工具");
      }
      if (run.waiting === "blocked") {
        if (!hasMessage && !cmd.access && !run.jobs?.length && !run.request.devices) throw new MissionError("请先补充说明或提供所缺的操作权限");
        const stage = run.sprints[run.current];
        if (stage) {
          stage.candidate = null;
          run.evidence = [];
          delete run.approved;
          if (run.checkpoint?.phase === "evaluator") delete run.checkpoint;
          run.attemptBase = stage.attempts.length;
        }
      }
      if (hasMessage || cmd.access) delete run.refused;
      if (hasMessage) addNote(run, cmd);
      const project = await this.#location(run);
      if (this.#closed || project?.cwd !== (run.root ?? undefined) || this.#load(id).version !== run.version) {
        throw new MissionError("项目或任务版本已变化");
      }
      if (project) run.rootId = project.rootId;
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
    if (cmd.action !== "pause" && cmd.action !== "cancel") throw new MissionError("不支持的任务操作");
    if (["passed", "cancelled"].includes(run.status)) throw new MissionError("任务已经结束");
    if (cmd.action === "pause" && run.status !== "running" && run.status !== "scheduled") throw new MissionError("该任务没有在运行");
    delete run.nextAt;
    this.#active.get(id)?.abort();
    this.#operations.close(id);
    delete run.pendingTool;
    delete run.approvalId;
    interruptTools(run);
    this.#active.delete(id);
    this.#live.delete(id);
    if (cmd.action === "cancel") await this.#stopJobs(run);
    if (finishInterruptedLearning(run)) event(run, run.phase, run.message);
    else if (cmd.action === "pause") pause(run, run.jobs?.some(unresolved) ?
      "本机已暂停，已派发的任务仍可能在对端执行。可以查询或单独停止。" : "已暂停，可补充要求后继续");
    else {
      run.status = "cancelled";
      run.version++;
      run.message = run.jobs?.some(unresolved) ? "本机已终止，仍有设备未确认停止，请在对端核对" : "已终止，保留已有产物";
      run.waiting = null;
      run.needsInput = false;
      event(run, run.phase, run.message);
    }
    this.#store.save(run);
    this.#notice(run);
    return view(run);
  }

  async #stopJobs(run: MissionRecord) {
    const devices = this.ports.devices;
    const active = () => !this.#closed && run.owner === this.#owner();
    if (!devices || !active()) return;
    await Promise.all((run.jobs ?? []).filter(unresolved).map(async job => {
      try {
        if (!job.runId) updateJob(job, await devices.read(job));
        if (active() && unresolved(job)) updateJob(job, await devices.stop(job));
        if (active() && job.state === "stopping") updateJob(job, await devices.read(job));
      } catch { updateJob(job, { state: "unknown", summary: "未能确认对端已停止" }); }
    }));
    if (!active()) throw new MissionError("任务或账号已变化，请切回原账号核对停止结果");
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
      delete run.approvalId;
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
    const block = (reason: string) => {
      interruptTools(run);
      pause(run, reason, "blocked");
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
    if (fleetRequest(run) && (!run.inventory || !permission)) {
      if (!run.request.devices || !this.ports.devices) return block("需要读取已入网设备与开放项目。请在此任务中启用设备工具后继续。");
      await this.#operations.execute(run, { tool: "list_devices" }, signal, msg => record("generator", msg));
      ensure();
      if (run.toolRuns?.at(-1)?.state !== "done" || !run.inventory?.length) return block("未能取得设备清单，请检查跨设备派活连接。已有进度会保留。");
    }
    while (direct(run)) {
      const result = await execute("generator");
      ensure();
      if (result.tool === "ask") return ask(result.question);
      if (result.tool === "blocked") return block(result.reason);
      if (result.tool !== "finish") throw new MissionError("执行者没有返回答复");
      const problem = deliveryProblem(run) || validateFiles(run.files).find(check => !check.ok)?.text;
      if (problem) return block(problem);
      const verdict = await reviewExecution(run, result.answer, this.ports, signal, record);
      ensure();
      if (verdict?.block) return block(verdict.block);
      if (verdict?.retry) continue;
      run.answer = result.answer;
      run.status = "passed";
      run.message = run.files.length ? "已生成暂存文件，请核对后应用" : "已完成";
      run.version++;
      event(run, "generator", run.message);
      this.#store.save(run);
      return;
    }
    if (!run.sprints.length) {
      const plan = await execute("planner");
      if (plan.tool === "ask") return ask(plan.question);
      if (plan.tool === "blocked") return block(plan.reason);
      if (plan.tool !== "plan") throw new MissionError("没有生成有效计划");
      run.research = [];
      if (!run.renamed) run.title = plan.title;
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
        if (result.tool === "blocked") return block(result.reason);
        if (result.tool !== "finish") throw new MissionError("执行者没有提交结果");
        if (run.current === run.total - 1) {
          const problem = deliveryProblem(run);
          if (problem) return block(problem);
        }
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
      const key = progressKey(run, sprint.candidate);
      if (sprint.attempts.length > run.attemptBase && sprint.attempts.at(-1)?.progressKey === key) {
        sprint.candidate = null;
        run.evidence = [];
        return block("上轮验收未通过，本轮没有新的交付或执行证据，已停止重复尝试。" + sprint.attempts.at(-1)!.feedback.slice(0, 450));
      }
      const report = await execute("evaluator");
      if (report.tool === "blocked") return block(report.reason);
      if (report.tool !== "evaluate") throw new MissionError("缺少验收报告");
      if (run.current === run.total - 1) {
        const problem = deliveryProblem(run);
        if (problem) return block(problem);
      }
      const evaluation = gradeEvaluation(sprint.criteria, report);
      const checks = validateFiles(run.files);
      const passed = evaluation.overallPassed && checks.every(c => c.ok) && run.evidence.every(e => e.ok);
      const attempt = sprint.attempts.length + 1;
      const revision = { sprint: run.current + 1, attempt };
      sprint.attempts.push({
        answer: sprint.candidate, attempt, passed, grades: evaluation.grades, progressKey: key,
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
    if (command.action === "list") return this.#store.list(this.#owner(), { allowed });
    const run = this.#load(command.id);
    if (!visible(run) || (run.request.sendAt && !run.calls) || (command.action === "resume" && (run.waiting || run.status !== "paused"))) {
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
    this.#dock.stop();
    this.#alma.stop();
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
