import { z } from "zod";
import { BoardCommandSchema } from "./mission-boards.js";
import { OptimizeSchema } from "./models.js";
import type { DispatchSender } from "../dispatch/policy.js";
import type { MissionHarness } from "./service.js";
import { DockSchema, type Mission, MissionActionSchema, MissionError, MissionStartSchema, WorkspaceRequest } from "./types.js";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const denied = (message = "这台手机无权查看或操作此任务", code = "FORBIDDEN") =>
  json({ error: { code, message } }, 403);
const absent = () => json({ error: { message: "任务或资源不存在，请刷新" } }, 404);

// Polling never transfers source files, old screenshots or server configuration.
// Originals and revisions are fetched only when the user expands them.
function detail(run: Mission) {
  const { toolRuns, files, events, evidence, sprints, ...rest } = run;
  const proof = (items: typeof evidence) => items.map(({ image, ...e }) => ({ ...e, hasImage: !!image }));
  return {
    ...rest,
    events: events.slice(-100),
    evidence: proof(evidence),
    files: files.map((f) => ({ path: f.path, added: f.original === null, length: f.content.length })),
    toolRuns: toolRuns?.map(({ image, ...row }) => ({ ...row, hasImage: !!image })),
    sprints: sprints.map((s) => ({
      ...s,
      attempts: s.attempts.map(({ evidence: old, ...a }) => ({
        ...a,
        evidence: proof(old ?? []),
      })),
    })),
  };
}

export async function phoneMission(
  host: MissionHarness,
  sender: DispatchSender,
  allowed: (project: string) => boolean,
  method: string,
  path: string,
  bytes: Uint8Array,
  memory?: (body: string) => Promise<Response>,
): Promise<Response> {
  try {
    const post = method === "POST";
    if ((!post && (method !== "GET" || bytes.length)) || bytes.length > 192 * 1024) return absent();
    const grant = host.phoneAccess(sender, post && path === "/missions/pair");
    if (path === "/missions/pair" && post) return json({ code: grant!.id.slice(0, 8), enabled: grant!.enabled });
    if (!grant?.enabled) return json({ error: { code: "PAIR_REQUIRED", message: "请在执行设备上授权这台手机" } }, 403);
    const readable = (project: string | null) => !project || allowed(project);
    const body = new TextDecoder().decode(bytes);
    const parse = () => JSON.parse(body);
    function visible(id: string) {
      const task = host.get(id);
      return task.request.mobile && !task.localOnly && !task.invitedBy && readable(task.request.projectId) &&
        (grant?.execute || (!task.worktree && task.request.workspace !== "project" && !task.request.devices)) &&
        (grant?.memory || !task.requiresLibrary && !task.request.accessLibrary);
    }
    if (path === "/missions/boards" && post) {
      if (!grant.execute) return denied();
      return json(await host.boards(BoardCommandSchema.parse(parse()), { allowed, grant: grant.id, device: sender.deviceId }));
    }
    if (path === "/missions/dock" && post) {
      const cmd = DockSchema.parse(parse());
      if ((cmd.projectId && !allowed(cmd.projectId)) || (cmd.missionId && !visible(cmd.missionId)) ||
          !(grant.execute && grant.interactive) && !["git", "diff", "pr"].includes(cmd.action)) return denied();
      return json(await host.dock(cmd, grant.id));
    }
    if (path === "/missions/workspace" && post) {
      const request = WorkspaceRequest.parse(parse());
      if (!allowed(request.projectId) || request.missionId && !visible(request.missionId)) return denied();
      const result = await host.workspace(request);
      const current = host.phoneAccess(sender);
      if (!current?.enabled || current.id !== grant.id || !allowed(request.projectId) || request.missionId && !visible(request.missionId)) return denied();
      return json(result);
    }
    if (path === "/missions/search" && post) {
      const { query } = z.strictObject({ query: z.string().trim().max(256) }).parse(parse());
      return json({ items: host.phoneList(allowed, grant.memory, grant.execute, { query }) });
    }
    if (path === "/missions/attachments" && post) return json(host.upload(parse(), grant.id));
    if (path === "/missions/memory" && post) {
      if (!grant.memory || !memory) return denied("请在电脑的手机授权中开启记忆整理", "MEMORY_REQUIRED");
      return await memory(body);
    }
    if (path === "/missions/options" && !post) {
      const opt = await host.options();
      return json({
        model: opt.model,
        providers: opt.providers?.filter(p => p.enabled).map(p => {
          const models = p.models.filter(m => !p.hidden.includes(m));
          return { ...p, hidden: [], models, favorites: p.favorites?.filter(m => models.includes(m)) };
        }),
        provider: opt.provider,
        ready: opt.ready,
        capabilities: { ...opt.capabilities, alma:!!(opt.capabilities.alma && grant.alma), profile: false, adjustTools: false, skillFiles: false, mcpOAuth: false, execute: !!grant.execute, interactive: !!(grant.execute && grant.interactive), devices: !!grant.execute && !!opt.capabilities.devices },
        memory: grant.memory,
        projects: opt.projects.filter((p) => allowed(p.id)),
        projectError: opt.projectError,
        servers: opt.servers?.filter(s => !s.oauth).map((s) => ({ id: s.id, transport: s.transport })),
        skills: opt.skills.filter((s) => readable(s.projectId)),
      });
    }
    if (path === "/missions/optimize" && post) {
      const input = OptimizeSchema.parse(parse());
      const { suggestion } = await host.manageModels({ action: "optimize", ...input });
      return json({ suggestion });
    }
    if (path === "/missions/tools" && post) {
      const { id } = z.strictObject({ id: z.string().min(1).max(64) }).parse(parse());
      if (!host.phoneServer(id)) return denied();
      const { tools } = await host.integrations({ action: "list", id }, AbortSignal.timeout(30000));
      return json({
        tools: tools?.map(({ name, digest, description }) => ({
          name,
          digest,
          description: description.slice(0, 300),
        })),
      });
    }
    if (path === "/missions/list" && !post) return json({ items: host.phoneList(allowed, grant.memory, grant.execute, { conversations: true }) });
    if (path === "/missions/start" && post) {
      const input = MissionStartSchema.parse(parse());
      if (
        !readable(input.projectId) || input.remote || input.peers?.length || input.todo ||
        input.mcpSources?.length || input.skillSources?.length || input.web?.profile || (input.worktree && !grant.interactive) || ((input.worktree || input.workspace === "project" || input.devices) && !grant.execute) ||
        (input.accessLibrary && !grant.memory)
      ) return denied();
      if (
        input.shell === "auto" || input.web?.mode === "auto" || input.verification?.mode === "auto" ||
        input.mcp?.some((t) => t.mode === "auto")
      ) return denied("手机创建的任务必须逐次审批工具调用");
      return json(detail(await host.start({ ...input, mobile: true }, grant.id, sender.deviceId)));
    }
    const [, prefix, id, ...segments] = path.split("/");
    if (prefix !== "missions" || !id || !z.string().uuid().safeParse(id).success) return absent();
    let run: Mission;
    try {
      run = host.get(id);
    } catch (e) {
      if (e instanceof MissionError) return denied(undefined, "TASK_HIDDEN");
      throw e;
    }
    if (
      !run.request.mobile || run.localOnly || run.invitedBy || !readable(run.request.projectId) ||
      ((run.worktree || run.request.workspace === "project" || run.request.devices) && !grant.execute) ||
      ((run.requiresLibrary || run.request.accessLibrary) && !grant.memory)
    ) return denied(undefined, "TASK_HIDDEN");
    if (!segments.length) {
      if (!post) return json(detail(run));
      const command = MissionActionSchema.parse(parse());
      if (command.access && (!grant.execute || command.access.tools || (command.access.projectId && !allowed(command.access.projectId)))) return denied();
      if (command.action === "rewindFiles" && !grant.execute) return denied("请先在电脑授权真实执行");
      if (command.action === "sharePhone" || command.action === "unsharePhone") {
        return denied("共享设置只能在执行设备更改");
      }
      return json(detail(await host.act(id, command, grant.id, sender.deviceId)));
    }
    if (post) return absent();
    const [kind, ...params] = segments;
    if (kind === "attachment") {
      if (params.length !== 2 || !z.string().uuid().safeParse(params[0]).success || !/^\d{1,9}$/.test(params[1]!)) return absent();
      return json(host.attachment(id, params[0]!, Number(params[1])));
    }
    if (kind === "shot") {
      if (params.length !== 1 || !z.string().uuid().safeParse(params[0]).success) return absent();
      const image = run.toolRuns?.find((r) => r.id === params[0])?.image;
      return image ? json({ image }) : absent();
    }
    if (params.some((n) => !/^\d{1,3}$/.test(n))) return absent();
    const [index, attempt, item] = params.map(Number) as [number, number, number];
    if (kind === "history" && params.length === 2) {
      const files = host.revision(id, index, attempt);
      return json({ files: files.map(({ path }) => ({ path })) });
    }
    if (kind === "file" && params.length === 1) return run.files[index] ? json(run.files[index]) : absent();
    if (kind === "revision" && params.length === 3) {
      const file = host.revision(id, index, attempt)[item];
      return file ? json(file) : absent();
    }
    if (kind !== "proof" || (params.length !== 1 && params.length !== 3)) return absent();
    const image = params.length === 3
      ? run.sprints[index]?.attempts[attempt]?.evidence?.[item]?.image
      : run.evidence[index]?.image;
    return image ? json({ image }) : absent();
  } catch (e) {
    if (e instanceof MissionError) return json({ error: { message: e.message } }, 409);
    if (e instanceof z.ZodError || e instanceof SyntaxError) {
      return json({ error: { message: "参数不符合要求，请核对任务设置" } }, 400);
    }
    return json({ error: { message: "执行设备未完成操作，请刷新后核实" } }, 500);
  }
}
