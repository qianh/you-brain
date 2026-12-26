// A permission request contains the exact model action. Approval only unlocks that
// action once. Stored commands are receipts, never a queue to replay on boot.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MissionMcp } from "./mcp.js";
import { runShell } from "./sandbox.js";
import { type MissionStore, permissionKey, requireReview } from "./store.js";
import {
  type AvailableTool,
  type IntegrationRequest,
  MissionError,
  type MissionRecord,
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
  constructor(private store: MissionStore, private owner: () => string) {}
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
    if (input.action === "remove") {
      this.store.removeServer(owner, input.id);
      this.#inventory.delete(key);
      return {};
    }
    const server = this.#server(owner, input.id);
    const tools = await this.mcp.list(server, signal).catch(() => {
      throw new MissionError("获取工具失败，请检查服务地址、程序和权限");
    });
    if (JSON.stringify(server) !== JSON.stringify(this.#server(owner, input.id))) {
      throw new MissionError("服务配置已更改");
    }
    const safe = tools.filter((t) => !containsSecrets(JSON.stringify(t)));
    this.#inventory.set(key, safe);
    return { tools: safe };
  }
  bind(run: MissionRecord) {
    for (const origin of run.request.web?.origins ?? []) {
      try {
        checkedWebUrl(origin);
      } catch {
        throw new MissionError("需授权具体的公网 HTTPS 网站来源");
      }
    }
    const seen = new Set<string>();
    run.catalog = (run.request.mcp ?? []).map((g) => {
      this.#server(run.owner, g.server);
      const entry = this.#inventory.get(run.owner + "/" + g.server)?.find((t) =>
        t.name === g.name && t.digest === g.digest
      );
      if (!entry || seen.has(g.digest)) throw new MissionError("请重新加载并选择 MCP 工具");
      seen.add(g.digest);
      return { ...entry, server: g.server };
    });
    if (JSON.stringify(run.catalog).length > 200000) throw new MissionError("所选工具定义过多，请减少数量");
  }

  #grant(run: MissionRecord, action: Operation) {
    if (action.tool === "shell") return run.request.shell;
    if (action.tool === "web") {
      const policy = run.request.web;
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
    return run.request.mcp?.find((g) =>
      g.server === action.server && g.name === action.name && g.digest === action.digest
    )?.mode;
  }
  stopTool(run: MissionRecord, id: string) {
    const job = this.#running.get(id);
    if (!job || job.run !== run.id) throw new MissionError("工具已停止");
    job.controller.abort();
  }
  async output(run: MissionRecord, id: string, wait: boolean) {
    const job = this.#running.get(id);
    const row = run.toolRuns?.find((t) => t.id === id && t.action.tool === "shell");
    if (!row) throw new MissionError("未找到此命令");
    if (wait && job?.run === run.id) await Promise.race([job.finished, Bun.sleep(5000)]);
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
    const rows = run.toolRuns ??= [];
    const active = rows.filter((r) => r.state === "running");
    if (active.length >= 3) throw new MissionError("已有三项操作执行中，请先等待或停止");
    if (!decision && (grant === "ask" || run.requireReview?.includes(permissionKey(action)))) {
      if (action.tool === "web" && action.action !== "open" && action.action !== "close") {
        const form = action.action === "submit";
        const preview = await this.web.perform(run.id, run.request.web!.origins, {
          ...action,
          action: form ? "previewForm" : "previewPage",
          value: "",
        }, signal);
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
        case "shell":
          return runShell(run, action, local, (output) => {
            if (valid() && !local.aborted) row.output = output;
          });
        case "web":
          return this.web.perform(run.id, run.request.web!.origins, action, local, decision === "approve");
        case "mcp":
          return this.mcp.call(
            this.#server(run.owner, action.server),
            action.name,
            params(action.argumentsJson),
            action.digest,
            local,
          );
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
    if (action.tool === "shell" && action.background) {
      void finished.catch(() => {});
      return "命令已在后台运行，可用 shell_output 查看 " + row.id;
    }
    await finished;
    signal.throwIfAborted();
    return JSON.stringify({ id: row.id, state: row.state, output: row.output });
  }
}
