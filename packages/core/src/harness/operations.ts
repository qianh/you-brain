// A permission request contains the exact model action. Approval only unlocks that
// action once. Stored commands are receipts, never a queue to replay on boot.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MissionMcp } from "./mcp.js";
import { publicPage, readPublicPage } from "./network-tools.js";
import { McpOAuth } from "./mcp-oauth.js";
import { runShell } from "./sandbox.js";
import { browserProfile } from "./browser-profile.js";
import { bindDevice, deviceOperation } from "./devices.js";
import { fileBinding, runInProject } from "./project.js";
import { type MissionStore, permissionKey, readOnlyQuery, requireReview } from "./store.js";
import {
  type AvailableTool,
  type IntegrationRequest,
  MissionError,
  type MissionRecord,
  type MissionPorts,
  type Operation,
  type ToolRun,
} from "./types.js";
import { checkedWebUrl, WebSessions } from "./web-session.js";
import { containsSecrets } from "./workspace.js";

export class ApprovalNeeded extends Error {
  constructor(readonly action: Operation) {
    super("请核对并批准本次工具调用");
  }
}

function operationIdentity(action: Operation) {
  // Purpose, timeout, page and display labels cannot undo a denial.
  let key: unknown;
  switch (action.tool) {
    case "project_shell": case "shell": key = action.command.trim(); break;
    case "project_apply": key = "files"; break;
    case "dispatch_to_device": key = [action.device, action.project]; break;
    case "send_to_dispatch": key = action.job; break;
    case "web_search": key = action.query; break;
    case "web_fetch": key = publicPage(action.url).href; break;
    case "web": key = [action.action, action.selector, action.action === "submit" ? "" : action.value]; break;
    case "mcp": key = [action.digest, action.argumentsJson]; break;
    default: key = action;
  }
  return createHash("sha256").update(JSON.stringify([action.tool, key])).digest("hex");
}

export function receipts(run: MissionRecord) {
  return run.toolRuns?.slice(-6).map(({ id, state, action, output }) => ({
    id,
    state,
    action: JSON.stringify(action).slice(0, 500),
    output: output.length > 2500 ? output.slice(0, 1850) + " … " + output.slice(-600) : output,
  }));
}

const params = (input: string) => {
  try {
    const data = z.record(z.string(), z.unknown()).parse(JSON.parse(input));
    if (!containsSecrets(JSON.stringify(data))) return data;
  } catch { /* same generic rejection */ }
  throw new MissionError("MCP 参数应为不含敏感内容的 JSON 对象");
};

export class Operations {
  readonly web = new WebSessions();
  readonly mcp = new MissionMcp();
  readonly #running = new Map<string, { run: string; controller: AbortController; finished: Promise<string> }>();
  readonly #inventory = new Map<string, AvailableTool[]>();
  readonly #oauth: McpOAuth;
  constructor(private store: MissionStore, private owner: () => string, private ports?: MissionPorts) {
    this.#oauth = new McpOAuth(ports?.mcpSecrets, owner);
  }
  #server(owner: string, name: string) {
    const server = this.store.servers(owner).find((s) => s.id === name);
    if (!server || owner !== this.owner()) throw new MissionError("服务未登记或账号已切换");
    return server;
  }
  async configure(input: Exclude<IntegrationRequest, { action: "phone" }>, signal: AbortSignal) {
    const owner = this.owner();
    if (input.action === "add") {
      const s = input.server;
      if (
        containsSecrets(JSON.stringify(s)) || s.args.some((a) => /(?:api.key|token|secret|password|bearer)/i.test(a))
      ) {
        throw new MissionError("不允许在服务地址和参数中存储凭据");
      }
      this.store.addServer(owner, s);
      return {};
    }
    const key = owner + "/" + input.id;
    const server = this.#server(owner, input.id);
    if (input.action === "remove" || input.action === "logout") {
      if (server.oauth) await this.#oauth.logout(owner, server);
      if (input.action === "remove") this.store.removeServer(owner, input.id);
      this.#inventory.delete(key);
      return {};
    }
    if (input.action === "login") {
      this.#inventory.delete(key);
      await this.#oauth.login(owner, server, signal);
    }
    const access = this.#oauth.access(owner, server, signal);
    const credential = await this.#oauth.token(owner, server, access);
    access.throwIfAborted();
    const tools = await this.mcp.list(server, access, credential).catch(() => {
      throw new MissionError("获取工具失败，请检查服务地址、程序和权限");
    });
    access.throwIfAborted();
    if (JSON.stringify(server) !== JSON.stringify(this.#server(owner, input.id))) {
      throw new MissionError("服务配置已更改");
    }
    const safe = tools.filter((t) => !containsSecrets(JSON.stringify(t)) && (!credential || !JSON.stringify(t).includes(credential.bearer)));
    this.#inventory.set(key, safe);
    return { tools: safe };
  }
  bind(run: MissionRecord) {
    if (run.request.web?.profile && (run.request.mobile || run.invitedBy || run.request.web.interactive || run.request.web.mode !== "ask")) {
      throw new MissionError("专用登录浏览器限本机逐次审批，不能与手机共享、表单或网页脚本权限同时开启");
    }
    if (run.request.web?.profile) run.localOnly = true;
    for (const origin of run.request.web?.origins ?? []) {
      try {
        checkedWebUrl(origin);
      } catch {
        throw new MissionError("需授权具体的公网 HTTPS 网站来源");
      }
    }
    const dynamic = run.request.mcpSources ?? [];
    if (dynamic.length && (run.request.mobile || run.invitedBy)) throw new MissionError("按需发现服务只对本机任务开放");
    if (dynamic.length) run.localOnly = true;
    const ids = new Set([...dynamic, ...run.request.mcp?.map(g => g.server) ?? []]);
    run.mcpBindings = [...ids].map(id => ({
      id, digest: createHash("sha256").update(JSON.stringify(this.#server(run.owner, id))).digest("hex"),
    }));
    const seen = new Set<string>();
    run.catalog = (run.request.mcp ?? []).map((g) => {
      const server = this.#server(run.owner, g.server);
      if (server.oauth) {
        if (run.request.mobile || run.invitedBy) throw new MissionError("OAuth 服务仅限本机任务使用");
        run.localOnly = true;
      }
      const entries = this.#inventory.get(run.owner + "/" + g.server) ?? run.catalog?.filter(t => t.server === g.server);
      const entry = entries?.find((t) =>
        t.name === g.name && t.digest === g.digest
      );
      if (!entry || seen.has(g.digest)) throw new MissionError("请重新加载并选择 MCP 工具");
      seen.add(g.digest);
      return { ...entry, server: g.server };
    });
    if (JSON.stringify(run.catalog).length > 200000) throw new MissionError("所选工具定义过多，请减少数量");
  }

  #boundServer(run: MissionRecord, id: string) {
    const server = this.#server(run.owner, id);
    const binding = run.mcpBindings?.find(s => s.id === id);
    if (run.mcpBindings && binding?.digest !== createHash("sha256").update(JSON.stringify(server)).digest("hex")) {
      throw new MissionError("MCP 服务配置已变化，请重新选择");
    }
    return server;
  }

  async discoverMcp(run: MissionRecord, query: string, signal: AbortSignal, log: (s: string) => void) {
    const sources = run.request.mcpSources;
    if (!sources?.length || run.invitedBy || !run.localOnly) return;
    const selected = sources.filter(id => query.includes(id.toLowerCase()));
    const names = selected.length ? selected : sources;
    const key = run.owner;
    const matches = (s: string) => s.toLowerCase().includes(query);
    for (const id of names) {
      signal.throwIfAborted();
      this.#boundServer(run, id);
      log("查找 MCP 工具 · " + id);
      const result = await this.configure({ action: "list", id }, signal).catch(() => null);
      signal.throwIfAborted();
      if (this.owner() !== key) throw new MissionError("账号已变化");
      if (!result?.tools) { log("未能获取 MCP 工具，请检查连接或登录状态 · " + id); continue; }
      const catalog = run.catalog ??= [];
      for (const item of result.tools) {
        if (catalog.some(t => t.digest === item.digest) ||
            (query !== "mcp" && !matches(id) && !matches(item.name) && !matches(item.description))) continue;
        const row = { ...item, server: id };
        if (catalog.length >= 100 || JSON.stringify(catalog).length + JSON.stringify(row).length > 200000) break;
        catalog.push(row);
      }
    }
  }

  #grant(run: MissionRecord, action: Operation) {
    if (action.tool === "project_status" || action.tool === "project_shell" || action.tool === "project_apply") {
      if (!run.root || run.invitedBy || run.request.workspace !== "project") return;
      if (run.deviceScope && run.inventory?.some(d => d.self && !run.deviceScope!.includes(d.id))) return;
      return action.tool === "project_status" ? "auto" : "ask";
    }
    if (action.tool === "list_devices" || action.tool === "dispatch_to_device" || action.tool === "get_dispatch_result" || action.tool === "send_to_dispatch") {
      if (run.invitedBy || !run.request.devices || !this.ports?.devices) return;
      return action.tool === "list_devices" || action.tool === "get_dispatch_result" ? "auto" : "ask";
    }
    if (action.tool === "shell") return run.request.shell;
    if (action.tool === "web_search" || action.tool === "web_fetch") {
      if (run.invitedBy || !run.request.network) return;
      if (action.tool === "web_fetch") publicPage(action.url);
      return "ask";
    }
    if (action.tool === "web") {
      const policy = run.request.web;
      if (action.action === "handoff") {
        if (!policy?.profile || action.selector || !policy.origins.includes(action.value)) {
          throw new MissionError("请开启专用浏览器，并使用已授权的网站来源，不能包含路径和参数");
        }
        return "ask";
      }
      if (action.action === "submit" || action.action === "evaluate") {
        if (!policy?.interactive) throw new MissionError("未授权网页表单或脚本请求");
        return "ask";
      }
      if (action.action === "open") {
        try {
          checkedWebUrl(action.value, new Set(policy?.origins));
        } catch {
          throw new MissionError("网页地址未授权");
        }
      }
      return policy?.mode;
    }
    params(action.argumentsJson);
    const explicit = run.request.mcp?.find((g) =>
      g.server === action.server && g.name === action.name && g.digest === action.digest
    )?.mode;
    if (explicit) return explicit;
    if (run.request.mcpSources?.includes(action.server) && run.catalog?.some(g =>
      g.server === action.server && g.digest === action.digest && g.name === action.name)) return "ask";
  }
  stopTool(run: MissionRecord, id: string) {
    const job = this.#running.get(id);
    if (!job || job.run !== run.id) throw new MissionError("工具已停止");
    job.controller.abort();
  }
  async output(run: MissionRecord, id: string, wait: boolean) {
    const job = this.#running.get(id);
    const row = run.toolRuns?.find((t) => t.id === id && (t.action.tool === "shell" || t.action.tool === "project_shell"));
    if (!row) throw new MissionError("未找到此命令");
    if (wait && job?.run === run.id) await job.finished;
    return JSON.stringify({ id, state: row.state, output: row.output });
  }
  close(id: string, keepWeb = false) {
    for (const item of this.#running.values()) if (item.run === id) item.controller.abort();
    if (!keepWeb) this.web.close(id);
  }
  stop() {
    for (const item of this.#running.values()) item.controller.abort();
    this.web.stop();
    this.mcp.stop();
    this.#oauth.stop();
    this.#inventory.clear();
  }

  async execute(
    run: MissionRecord,
    action: Operation,
    signal: AbortSignal,
    log: (s: string) => void,
    decision?: "approve" | "deny",
  ) {
    signal.throwIfAborted();
    const grant = this.#grant(run, action);
    if (!grant || run.owner !== this.owner()) throw new MissionError("未授权的工具");
    const profile = action.tool === "web" && run.request.web?.profile && this.ports
      ? browserProfile(this.ports.dataDir, run.owner, run.request.web.origins) : undefined;
    const key = operationIdentity(action);
    if (!decision && run.refused?.includes(key)) throw new MissionError("该操作已被明确拒绝，不会重复申请。请换用其他方法或说明受阻原因");
    const rows = run.toolRuns ??= [];
    const active = rows.filter((r) => r.state === "running");
    if (active.length >= 3) throw new MissionError("已有三项操作执行中，请先等待或停止");
    if (!decision && (grant === "ask" || (!readOnlyQuery(action) && run.requireReview?.includes(permissionKey(action))))) {
      if (active.length) throw new MissionError("有后台命令正在执行，请用 shell_output 等待或停止后再申请新的批准");
      if (action.tool === "project_shell" && /[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(action.command)) {
        throw new MissionError("命令含不可见控制字符，无法安全预览。请用普通可见文本");
      }
      if (action.tool === "dispatch_to_device" || action.tool === "send_to_dispatch") {
        throw new ApprovalNeeded(bindDevice(run, action));
      }
      if (action.tool === "project_apply") {
        if (!run.files.length) throw new MissionError("当前没有待写入的暂存变更");
        throw new ApprovalNeeded({ ...action, target: run.project!, binding: fileBinding(run) });
      }
      if (action.tool === "project_shell") throw new ApprovalNeeded({ ...action, target: run.project! });
      if (action.tool === "web_search") {
        const provider = await this.ports?.searchProvider?.();
        signal.throwIfAborted();
        if (!provider || !this.ports?.webSearch) throw new MissionError("请在设置的搜索服务中启用 Exa 或 Tavily，或提供公开网页链接");
        throw new ApprovalNeeded({ ...action, provider });
      }
      if (action.tool === "web_fetch") throw new ApprovalNeeded({ ...action, url: publicPage(action.url).href });
      if (action.tool === "web" && !["open", "close", "handoff"].includes(action.action)) {
        const form = action.action === "submit";
        const preview = await this.web.perform(run.id, run.request.web!.origins, {
          ...action,
          action: form ? "previewForm" : "previewPage",
          value: "",
        }, signal, false, profile);
        signal.throwIfAborted();
        if (run.owner !== this.owner()) throw new MissionError("账号已变化");
        if (!preview.ok || !preview.page) {
          throw new MissionError(form ? "无法读取该表单，请检查来源、表单类型及授权" : "请先打开网页再申请操作");
        }
        throw new ApprovalNeeded({ ...action, page: preview.page, value: form ? preview.output : action.value });
      }
      throw new ApprovalNeeded(action);
    }
    const row: ToolRun = { id: randomUUID(), action, at: Date.now(), state: "running", output: "" };
    while (rows.length >= 40) rows.splice(rows.findIndex((item) => item.state !== "running"), 1);
    rows.push(row);
    if (decision === "deny") {
      requireReview(run, action);
      (run.refused ??= []).push(key);
      row.state = "denied";
      row.output = "用户已拒绝。不得重复请求该操作，请采用其他方式。";
      log(action.tool + " · 本次已拒绝");
      return row.output;
    }
    const controller = new AbortController();
    const local = AbortSignal.any([signal, controller.signal]);
    const valid = () => !signal.aborted && run.owner === this.owner() && row.state === "running";
    // Persist the consumed approval before any process, navigation or external request.
    log(action.tool + " · 执行中");
    const perform = async (): Promise<{ ok: boolean; output: string; image?: string }> => {
      switch (action.tool) {
        case "web_fetch": return readPublicPage(action.url, local);
        case "web_search": {
          if (!action.provider || !this.ports?.webSearch || action.provider !== await this.ports.searchProvider?.()) {
            throw new MissionError("搜索服务已变化，请重新确认");
          }
          local.throwIfAborted();
          if (!valid()) throw new MissionError("任务或账号已变化");
          return this.ports.webSearch(action.provider, action.query, local);
        }
        case "project_shell": case "project_apply": case "project_status":
          return runInProject(run, action, local, output => {
            if (valid() && !local.aborted) row.output = output;
          }, () => {
            if (!valid() || local.aborted) throw new MissionError("任务已停止或账号已变化");
          });
        case "list_devices": case "dispatch_to_device": case "get_dispatch_result": case "send_to_dispatch":
          return deviceOperation(this.ports!.devices!, run, action, row.id, local, log, valid);
        case "shell":
          return runShell(run, action, local, (output) => {
            if (valid() && !local.aborted) row.output = output;
          });
        case "web":
          return this.web.perform(run.id, run.request.web!.origins, action, local, decision === "approve", profile);
        case "mcp": {
          const server = this.#boundServer(run, action.server);
          if (server.oauth && (!run.localOnly || run.request.mobile)) throw new MissionError("服务登录状态已变化，请重新选择工具");
          const access = this.#oauth.access(run.owner, server, local);
          const credential = await this.#oauth.token(run.owner, server, access);
          access.throwIfAborted();
          if (!valid() || JSON.stringify(server) !== JSON.stringify(this.#server(run.owner, action.server))) throw new MissionError("服务或账号已变化");
          const result = await this.mcp.call(server, action.name, params(action.argumentsJson), action.digest, access, credential);
          access.throwIfAborted();
          if (credential && result.output.includes(credential.bearer)) return { ok: false, output: "服务返回包含敏感信息，已隐藏" };
          return result;
        }
      }
    };
    const finished = perform().then((result) => {
      if (!valid()) return "已中断";
      if (local.aborted) throw new MissionError("已停止");
      row.state = result.ok ? "done" : "failed";
      if (action.tool === "mcp" && !result.ok) requireReview(run, action);
      if (containsSecrets(result.output)) {
        row.output = "返回内容疑似包含敏感信息，已隐藏";
      } else {
        row.output = result.output.slice(0, 12000);
        if (result.image) {
          for (const old of rows.filter((r) => r.image).slice(0, -2)) delete old.image;
          row.image = result.image;
        }
      }
      return row.output;
    }).catch((e) => {
      if (!valid()) return "已中断";
      if (action.tool === "mcp" || local.aborted) requireReview(run, action);
      row.state = local.aborted ? "interrupted" : "failed";
      row.output = local.aborted
        ? "操作已被停止，请核对执行结果"
        : e instanceof MissionError
        ? e.message
        : "工具执行失败";
      return row.output;
    }).finally(() => {
      this.#running.delete(row.id);
      row.duration = Date.now() - row.at;
      if (!signal.aborted && run.owner === this.owner() && run.status === "running") {
        log(action.tool + " · " + row.state);
      }
    });
    this.#running.set(row.id, { run: run.id, controller, finished });
    if ((action.tool === "shell" || action.tool === "project_shell") && action.background) {
      void finished.catch(() => {});
      return "命令已在后台运行，可用 shell_output 查看 " + row.id;
    }
    await finished;
    signal.throwIfAborted();
    return JSON.stringify({ id: row.id, state: row.state, output: row.output });
  }
}
