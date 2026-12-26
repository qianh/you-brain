import { createHash } from "node:crypto";
import { selectedDevices, unresolved } from "./devices.js";
import type { MissionRecord, Operation } from "./types.js";

export function direct(run: MissionRecord) {
  return run.request.flow === "agent" && !run.request.reviewPlan && !run.request.requirements.length &&
    !run.request.goal && !run.request.verification && !run.request.learning;
}

export const needsApprovalId = (tool?: Operation["tool"]) =>
  tool === "project_apply" || tool === "project_shell" || tool === "dispatch_to_device" || tool === "send_to_dispatch" ||
  tool === "web_search" || tool === "web_fetch";

export function describeAction(action: Operation) {
  switch (action.tool) {
    case "web_search": return "联网搜索 · " + action.provider;
    case "web_fetch": return "读取网页 · " + action.url;
    case "project_apply": return "把暂存变更写入真实项目 · " + action.target;
    case "project_shell": return action.purpose;
    case "project_status": return "检查本机提交、分支和未提交变更";
    case "list_devices": return "核对已入网的设备和可派活项目";
    case "dispatch_to_device": return "派发到 " + action.target + " · " + action.title;
    case "send_to_dispatch": return "追加指令 · " + action.target;
    case "get_dispatch_result": return "查询远端执行结果";
    case "shell": return "隔离命令 · " + action.command.slice(0, 130);
    case "web": return action.action === "handoff" ? "请在专用浏览器中手动操作，关闭登录窗口后继续" : "浏览器 · " + action.action;
    case "mcp": return action.server + " / " + action.name;
  }
}

const verb: Record<string, string> = {
  search_skills: "查找可用技能", read_skill: "读取技能说明", list: "查看目录", read: "读取文件", write: "暂存文件", edit: "修改草稿", check: "检查文件",
  grep: "搜索项目", glob: "按文件名查找", find: "查找内容", delegate: "委派调查", discover: "查找可用工具",
  shell_output: "获取命令输出", shell_stop: "停止命令", verify: "验证交付", recall_tool: "回看工具结果",
};
export function activity(run: MissionRecord, message: string) {
  if (/^第 \d+ 步 · /.test(message)) return;
  const op = run.toolRuns?.at(-1);
  const tool = message.split(" ")[0]!;
  if (op && op.action.tool === tool) {
    run.activity = describeAction(op.action) + " · " +
      ({ running: "执行中", failed: "失败", done: "已返回", denied: "已拒绝", interrupted: "已中断" } as const)[op.state];
  } else {
    run.activity = Object.hasOwn(verb, tool) ? verb[tool] + message.slice(tool.length) : message;
  }
}

// Only flag an explicitly fleet-wide operation. A question about the feature,
// a single device and a request for a proposed plan do not call other devices.
export function fleetRequest(run: MissionRecord) {
  const brief = run.request.brief;
  return !!run.request.flow && !run.invitedBy && !/^(解释|为什么|如何|怎么|只需|写一份|分析一下|how |why )/i.test(brief) &&
    /(?:各|每|所有|全部|多)[台个部]?(?:设备|机器|电脑)|\b(?:every|each|all) (?:machine|device|computer|host)s?\b/iu.test(brief) &&
    /同步|升级|更新|部署|重装|安装|检查版本|打包|更新代码|deploy|install|sync|upgrade|update|rebuild/i.test(brief);
}

export function missingDevices(run: MissionRecord) {
  if (!fleetRequest(run)) return [];
  return (selectedDevices(run) ?? []).filter(d => d.self
    ? !run.toolRuns?.some(row => row.state === "done" && ["project_status", "project_shell"].includes(row.action.tool))
    : !run.jobs?.some(j => j.device === d.id && j.state === "completed"));
}

// One correction for a premature finish. Never retry a refusal, a failed
// command, or a dispatch that might already have reached its destination.
export function availableUntriedDevices(run: MissionRecord) {
  return missingDevices(run).filter(d => d.self
    ? run.root && run.request.workspace === "project" && !run.toolRuns?.some(t => t.action.tool.startsWith("project_"))
    : d.online && d.enabled && d.ready && d.projects.length && d.maxMode !== "approval-required" &&
      !run.jobs?.some(j => j.device === d.id) && !run.toolRuns?.some(t => t.action.tool === "dispatch_to_device" && t.action.device === d.id));
}

export function deliveryProblem(run: MissionRecord) {
  const jobs = run.jobs ?? [];
  if (jobs.some(unresolved)) return "仍有设备未返回结果，请检查对端状态后继续。已有任务会按原编号查询。";
  if (jobs.some(j => (!run.deviceScope || run.deviceScope.includes(j.device)) && (j.state === "failed" || j.state === "stopped") &&
      !jobs.some(other => other.device === j.device && other.project === j.project && other.state === "completed"))) {
    return "有设备执行失败或已经停止，请核对设备进展并处理后继续。";
  }
  if (!fleetRequest(run)) {
    // Guard unambiguous requests to run a specific command even when the
    // model returns a plausible-looking answer without ever using a tool.
    if (run.request.flow && !run.invitedBy &&
      /^(?:(?:麻烦|请|帮我|直接|在本机|在当前项目中?)\s*)*(?:运行|执行|跑一下|跑一遍|(?:please )?run\s+)[`“"]?\s*(?:bun|npm|pnpm|yarn|git|gradle[w]?|go|cargo|pytest|make|python3?|node|bash|sh|\.\/)[\s/\w.-]/iu.test(run.request.brief) &&
      !run.toolRuns?.some(r => r.state === "done" && ["project_shell", "shell"].includes(r.action.tool)) &&
      !jobs.some(j => j.state === "completed") && !run.request.verification) {
      return "尚未取得命令执行结果，请检查项目与命令授权后继续。";
    }
    return;
  }
  const required = selectedDevices(run);
  if (!required?.length) return "还没有取得设备清单。请打开设备工具并检查入网状态，再继续。";
  const missing = missingDevices(run);
  if (missing.length) return "以下设备尚无执行结果：" + missing.map(d => d.name + (!d.online ? "（离线）" :
    d.self ? "（需检查本机项目）" : !d.enabled || !d.ready || !d.projects.length ? "（需开放项目派活）" : "")).join("、") +
    "。请核对权限或连接，或选择本次要处理的设备后继续。";
}

// A fresh model call, a different summary, timestamps or rereading a report
// do not constitute a change to the deliverable or its execution evidence.
export function progressKey(run: MissionRecord, answer: string) {
  const receipts = run.toolRuns?.filter(t => t.state === "done" &&
    t.action.tool !== "list_devices" && t.action.tool !== "get_dispatch_result")
    .map(t => JSON.stringify([t.action, t.output]));
  return createHash("sha256").update(JSON.stringify({
    files: run.files.map(f => [f.path, f.content]), written: run.written, receipts: [...new Set(receipts)],
    jobs: run.jobs?.map(j => [j.device, j.project, j.state, j.summary]),
    checks: run.evidence.map(e => [e.label, e.ok, e.output]),
    answer: !run.files.length && !run.jobs?.length && !receipts?.length ? answer : "",
  })).digest("hex");
}
