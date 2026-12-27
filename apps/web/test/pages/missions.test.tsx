import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mission, MissionStart } from "@you-brain/core/http/types.js";
import { DaemonProvider } from "../../src/daemon-context.js";
import { MarkdownView } from "../../src/components/ui.js";
import { TaskProgress } from "../../src/pages/agent-design.js";
import Missions, { LegacyMissions, AccessSummary, asksForPlan, DeviceProgress, DeviceScope } from "../../src/pages/missions.js";
import { deviceToolsEnabled, ToolApproval } from "../../src/pages/mission-tools.js";

const original = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { location: { origin: "http://127.0.0.1:4802" } },
  });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "window", original);
  else Reflect.deleteProperty(globalThis, "window");
});

test("交付表格逐台显示，窄屏保留列名，设备返回的内容仍按文本处理", () => {
  const source = "| 设备 | 版本 |\n|---|---:|\n| 甲机 | `2.0` |\n| <img> | 未返回 |";
  const html = renderToStaticMarkup(<MarkdownView tables source={source} />);
  expect(html.match(/<tr>/g)).toHaveLength(3);
  expect(html.match(/scope="col"/g)).toHaveLength(2);
  expect(html.match(/data-label="版本"/g)).toHaveLength(2);
  expect(html).toContain("<code>2.0</code>");
  expect(html).toContain("&lt;img&gt;");
  expect(renderToStaticMarkup(<MarkdownView source={source} />)).not.toContain("<table");
});

test("自主任务默认进入原版 Alma，保留旧任务和独立手机授权", () => {
  const html = renderToStaticMarkup(<DaemonProvider><Missions target={null}/></DaemonProvider>);
  expect(html).toContain("正在启动 Alma");
  expect(html).toContain("U-Brain 历史任务");
  expect(html).toContain("手机授权");
});

test("历史任务的目标与主操作同时可见，高级设置不阻挡首次输入", () => {
  const html = renderToStaticMarkup(<DaemonProvider>
    <LegacyMissions target={null} onBack={() => {}} onClose={() => {}}/>
  </DaemonProvider>);
  const start = html.indexOf('type="submit"');
  expect(html.indexOf('aria-label="任务目标"')).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(html.indexOf('aria-label="任务目标"'));
  expect(start).toBeLessThan(html.indexOf('class="ms-options"'));
  expect(html.match(/type="submit"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="工作区"');
  expect(html).toContain("手机授权");
});

test("收起设置后仍展示自动授权范围，并区分逐次询问与自动执行", () => {
  const base: MissionStart = {
    brief: "示例", models: {}, projectId: null, requirements: [], reviewPlan: true, remote: false, maxAttempts: 5,
  };
  const render = (extra: Partial<MissionStart>) => renderToStaticMarkup(
    <DaemonProvider><AccessSummary draft={{ ...base, ...extra }}/></DaemonProvider>,
  );
  expect(render({ shell: "ask" })).toBe("");
  const html = render({ shell: "auto", web: { origins: ["https://example.invalid"], mode: "ask" },
    mobile: true, accessLibrary: true, learning: { mode: "auto" } });
  expect(html).toContain("Shell");
  expect(html).not.toContain("网页");
  expect(html).toContain("手机可审批和写入");
  expect(html).toContain("自动保存技能");
  expect(html).toContain("检索记忆与会话");
});

test("阶段进度向读屏提供实际数值，规划前不虚构阶段", () => {
  expect(asksForPlan("请先规划，再执行下面的改动")).toBe(true);
  expect(asksForPlan("不要先规划再执行")).toBe(false);
  expect(asksForPlan("各设备检查是否是最新代码并进行重新打包安装")).toBe(false);
  const render = (current: number, total: number) =>
    renderToStaticMarkup(<TaskProgress current={current} total={total} label="已完成阶段"/>);
  expect(render(0, 0)).toBe("");
  const html = render(2, 3);
  expect(html).toContain('role="progressbar"');
  expect(html).toContain('aria-valuenow="2"');
  expect(html.match(/data-complete="true"/g)).toHaveLength(2);
  expect(html.match(/data-current="true"/g)).toHaveLength(1);
  expect(render(3, 3)).not.toContain('data-current="true"');
  expect(render(0, 1)).not.toContain('data-complete="true"');
});

test("多设备受阻时可辨别未知结果、离线和用户排除的设备", () => {
  const run = {
    status: "paused", waiting: "blocked", deviceScope: ["one", "two"],
    inventory: [{ id: "one", name: "电脑", online: true }, { id: "two", name: "笔记本", online: false }, { id: "phone", name: "手机" }],
    jobs: [{ id: "job", device: "one", state: "unknown", projectName: "样本", title: "测试", summary: "尚未确认结果" }],
  } as unknown as Mission;
  const html = renderToStaticMarkup(<DaemonProvider>
    <DeviceProgress run={run} manage={() => {}}/><DeviceScope run={run} busy={false} apply={() => {}}/>
  </DaemonProvider>);
  for (const text of ["结果未知", "刷新结果", "停止对端任务", "离线", "本次已排除", "仅处理所选设备并继续"]) expect(html).toContain(text);
});
test("派活待批准和结束时优先显示目标设备，未参与的设备不会被误报为待检查", () => {
  const run = {
    status: "paused", waiting: "operation", pendingTool: { tool: "dispatch_to_device", device: "two" },
    inventory: [{ id: "one", name: "控制端", self: true }, { id: "two", name: "测试台", online: true }, { id: "phone", name: "手机" }],
  } as unknown as Mission;
  const render = (value: Mission) => renderToStaticMarkup(<DaemonProvider><DeviceProgress run={value}/></DaemonProvider>);
  const pending = render(run);
  expect(pending.indexOf("测试台")).toBeLessThan(pending.indexOf("控制端"));
  expect(pending).toContain("等你批准");
  const finished = render({ ...run, status: "passed", waiting: null, pendingTool: undefined,
    jobs: [{ id: "job", device: "two", state: "completed", summary: "测试通过" }] } as unknown as Mission);
  for (const text of ["设备进展 · 1", "已返回结果", "其他设备 · 2", "手机"]) expect(finished).toContain(text);
  expect(finished).not.toContain("待检查");
  expect(finished).not.toContain("尚未派发");
  const next = render({ ...run, pendingTool: { tool: "send_to_dispatch", job: "job", message: "更新" },
    jobs: [{ id: "job", device: "two", state: "completed", approvedInstruction: "只检查版本", summary: "安装落后" }] } as unknown as Mission);
  for (const text of ["等你批准追加指令", "上轮已返回", "已批准的指令", "只检查版本", "对端回复", "安装落后"]) expect(next).toContain(text);
});
test("高影响操作显示真实参数，缺少本轮 ID 时不允许批准", () => {
  const html = (pendingTool: Mission["pendingTool"], approvalId?: string) => renderToStaticMarkup(<DaemonProvider>
    <ToolApproval busy={false} decide={() => {}} run={{ waiting: "operation", request: {}, calls: 4, pendingTool, approvalId } as Mission}/>
  </DaemonProvider>);
  const command = { tool: "project_shell" as const, command: "bun test", target: "样本", purpose: "检查测试", background: false, timeout: 30 };
  expect(html(command)).toContain("无法核对本次操作");
  expect(html(command, "proof")).toContain("bun test");
  expect(html(command, "proof")).toContain("本机真实命令");
  expect(html({ tool: "web_search", provider: "exa", query: "示例关键词" }, "proof")).toContain("示例关键词");
  expect(html({ tool: "web_fetch", url: "https://demo.invalid/a" }, "proof")).toContain("https://demo.invalid/a");
  const shared = { projectId: null, mobile: true } as MissionStart;
  expect(deviceToolsEnabled(shared)).toBe(false);
  expect(deviceToolsEnabled({ ...shared, devices: true })).toBe(true);
});
