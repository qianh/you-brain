import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { MissionStart } from "@you-brain/core/http/types.js";
import { DaemonProvider } from "../../src/daemon-context.js";
import { TaskProgress } from "../../src/pages/agent-design.js";
import Missions, { AccessSummary } from "../../src/pages/missions.js";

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

test("任务目标与主操作同时可见，高级设置不阻挡首次输入", () => {
  const html = renderToStaticMarkup(<DaemonProvider>
    <Missions target={null} onBack={() => {}} onClose={() => {}}/>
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
  const render = (current: number, total: number) =>
    renderToStaticMarkup(<TaskProgress current={current} total={total} label="已完成阶段"/>);
  expect(render(0, 0)).toBe("");
  const html = render(2, 3);
  expect(html).toContain('role="progressbar"');
  expect(html).toContain('aria-valuenow="2"');
  expect(html.match(/data-complete="true"/g)).toHaveLength(2);
  expect(html.match(/data-current="true"/g)).toHaveLength(1);
  expect(render(3, 3)).not.toContain('data-current="true"');
});
