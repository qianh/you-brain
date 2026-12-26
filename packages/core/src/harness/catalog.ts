// Tool discovery follows Alma's activeToolSet/ToolSearch model. Availability
// and every call are both constrained by the role and the mission grant.
import { z } from "zod";
import { shellStep, webStep, mcpStep, BrowserStepSchema, MissionError, type MissionPorts, type MissionRecord, type Role } from "./types.js";
import { memorySensitiveKinds } from "../memory/sensitive.js";
import { Workspace, containsSecrets } from "./workspace.js";
import { runBrowser } from "./browser.js";
import { digest, verifyDelivery } from "./verification.js";

// MCP responses also include storage identifiers, links and account metadata.
// Only forward safe text excerpts to the selected model.
const hit = z.object({
  id: z.string().optional(), text: z.string().optional(), excerpt: z.string().optional(),
  day: z.string().nullable().optional(), startedAt: z.string().optional(),
});
export function libraryExcerpts(results: unknown, excluded: ReadonlySet<string>) {
  if (!Array.isArray(results)) return [];
  return results.flatMap(item => {
    const parsed = hit.safeParse(item);
    if (!parsed.success || (parsed.data.id && excluded.has(parsed.data.id))) return [];
    const { text, excerpt, day, startedAt } = parsed.data;
    const value = text ?? excerpt;
    if (!value || containsSecrets(value) || memorySensitiveKinds(value).length) return [];
    const date = (day ?? startedAt)?.slice(0, 10);
    return [{ text: value.slice(0, 1000), ...(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { day: date } : {}) }];
  }).slice(0, 4);
}

const query = z.string().trim().min(1).max(250);
export const discover = z.strictObject({ tool: z.literal("discover"), query });
const extra = {
  shell: shellStep, web: webStep, mcp: mcpStep,
  shell_output: z.strictObject({ tool: z.literal("shell_output"), id: z.string().uuid(), wait: z.boolean() }),
  shell_stop: z.strictObject({ tool: z.literal("shell_stop"), id: z.string().uuid() }),
  grep: z.strictObject({ tool: z.literal("grep"), query }),
  recall_tool: z.strictObject({ tool: z.literal("recall_tool"), id: z.number().int().positive(), offset: z.number().int().nonnegative().optional() }),
  mcp_schema: z.strictObject({ tool: z.literal("mcp_schema"), digest: z.string().max(128), offset: z.number().int().nonnegative() }),
  memory_search: z.strictObject({ tool: z.literal("memory_search"), query }),
  search_sessions: z.strictObject({ tool: z.literal("search_sessions"), query }),
  verify: z.strictObject({ tool: z.literal("verify") }),
  browser: z.strictObject({ tool: z.literal("browser"), steps: z.array(BrowserStepSchema).max(15) }),
};
type Name = keyof typeof extra;
type Extension = z.infer<typeof extra[Name]>;
const info: Record<Name, string> = {
  shell: "执行隔离 Bash，timeout 秒。仅前台 outputs 指定的相对路径会导入暂存区，其余修改销毁。",
  shell_output: "读后台命令结果，wait 最多等五秒", shell_stop: "停止指定后台命令",
  web: "浏览已授权的在线网站。open 的 value 是 URL，dom 返回可操作选择器，screenshot 截图。普通浏览仅 GET/HEAD。若 interactive，submit 指定表单 selector，evaluate 的 value 为 JS 表达式，两者都需逐次批准。",
  mcp_schema: "指定 digest 和字符 offset 分段查看完整参数定义",
  mcp: "访问指定 MCP 服务。discover 后按给出的 server、name、digest 和 argumentsJson 调用",
  grep: "跨文件搜索字面量", recall_tool: "从压缩归档按 id 读取旧工具结果",
  memory_search: "本机 MCP 搜索记忆", search_sessions: "本机 MCP 搜索历史会话",
  verify: "立即执行本任务指定的沙箱测试和页面检查",
  browser: "在指定的暂存网页执行点击 click、输入 fill、检查文字 expect 或可见性 visible，返回页面文字",
};

export function catalog(run: MissionRecord, role: Role, ports: MissionPorts, signal: AbortSignal, log: (s: string) => void, member?: string) {
  const names: Name[] = ["grep", "recall_tool"];
  if (run.request.accessLibrary && ports.lookup) names.push("memory_search", "search_sessions");
  const policy = run.request.verification;
  if (!member && policy?.mode === "auto" && role === "generator") {
    names.push("verify");
    if (policy.browser) names.push("browser");
  }
  if (ports.operations && !member && role === "generator") {
    if (run.request.shell) names.push("shell", "shell_output", "shell_stop");
    if (run.request.web) names.push("web");
    if (run.catalog?.length) names.push("mcp", "mcp_schema");
  }
  const active = new Set<Name>(names.filter(n => !member && run.activeTools?.[role]?.includes(n)));
  let executions = 0;
  async function invoke(step: Extension | z.infer<typeof discover>) {
    if (step.tool === "discover") {
      const query = step.query.toLowerCase();
      const matches = names.filter(n => query.includes(n) || n.includes(query) || info[n].toLowerCase().includes(query));
      const selected = names.includes("mcp") ? run.catalog?.filter(t =>
        query === "mcp" || [t.name, t.description, t.server].some(s => s.toLowerCase().includes(query))) : [];
      if (selected?.length) matches.push("mcp");
      if (!matches.length) return "没有匹配的工具，请参考 toolCatalog";
      for (const n of matches) active.add(n);
      if (active.has("mcp")) active.add("mcp_schema");
      if (active.has("shell")) { active.add("shell_output"); active.add("shell_stop"); }
      if (!member) (run.activeTools ??= {})[role] = [...active];
      const entries = selected?.slice(0, 12).map(({ server, name, digest, description, inputSchema }) => {
        const size = JSON.stringify(inputSchema).length;
        return { server, name, digest, description: description.slice(0, 300),
          inputSchema: size <= 12000 / selected.length ? inputSchema : "调用 mcp_schema 分段读取，长度 " + size };
      });
      return "已启用 " + [...active].join(", ") + (entries?.length ? "\n" + JSON.stringify(entries) : "");
    }
    if (!active.has(step.tool)) throw new MissionError("工具未授权");
    if (step.tool === "shell" || step.tool === "mcp" || step.tool === "web") {
      return ports.operations!.execute(run, step, signal, log);
    }
    if (step.tool === "shell_output") return ports.operations!.output(run, step.id, step.wait);
    if (step.tool === "shell_stop") {
      ports.operations!.stopTool(run, step.id);
      return "已请求停止";
    }
    if (step.tool === "mcp_schema" || step.tool === "recall_tool") {
      const value = step.tool === "mcp_schema"
        ? JSON.stringify(run.catalog?.find(t => t.digest === step.digest)?.inputSchema)
        : run.archive.find(a => a.role === role && a.member === member && a.id === step.id)?.text;
      if (!value) return "该记录已过期或不可用";
      const offset = step.offset ?? 0;
      return JSON.stringify({ offset, length: value.length, text: value.slice(offset, offset + 6000) });
    }
    if (step.tool === "grep") {
      const ws = new Workspace(run);
      const hits: string[] = [];
      const dirs = [""];
      let checked = 0;
      for (const dir of dirs) for (const name of await ws.entries(dir.slice(0, -1) || ".")) {
        signal.throwIfAborted();
        if (++checked > 1000 || hits.length >= 32) return hits.join("\n") + "\n搜索达到上限";
        if (name.endsWith("/")) { dirs.push(dir + name); continue; }
        const text = await ws.read(dir + name).catch(() => null);
        if (!text) continue;
        for (const [i, line] of text.split("\n").entries()) {
          if (line.includes(step.query)) hits.push(dir + name + ":" + (i + 1) + " " + line.slice(0, 220));
          if (hits.length >= 32) break;
        }
      }
      return hits.join("\n") || "未找到";
    }
    if (step.tool === "memory_search" || step.tool === "search_sessions") {
      if (!run.request.accessLibrary || !ports.lookup) throw new MissionError("未授权访问记忆");
      const data = JSON.stringify(await ports.lookup(step.tool, step.query));
      if (!data || containsSecrets(data)) throw new MissionError("检索结果为空或包含敏感信息");
      return data.slice(0, 5000);
    }
    if (++executions > 4 || policy?.mode !== "auto") throw new MissionError("已达本轮试运行上限或未授权");
    if (step.tool === "browser" && policy.browser) {
      log("正在操作暂存页面");
      return JSON.stringify(digest([await runBrowser(run, { path: policy.browser.path, steps: step.steps }, signal)]));
    }
    return JSON.stringify(digest(await verifyDelivery(run, signal, log)));
  }
  return {
    names: names.map(name => name + " " + info[name]),
    enabled: () => [...active].map(n => extra[n]),
    invoke,
  };
}
