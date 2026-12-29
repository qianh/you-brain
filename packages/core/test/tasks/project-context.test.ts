import { expect, test } from "bun:test";
import { lookupProjectPortrait } from "../../src/portrait/projects-split.js";
import { buildTaskClassifyUser } from "../../src/tasks/classify.js";
import { taskProjectContext } from "../../src/tasks/project-context.js";

const task = { title: "支持按周导出", description: "从报表页面进入" };
const projects = `# 项目决定
## 演示 · 通用
> repos: demo
> aliases: 旧称
【原则】按账号隔离。
## 另一应用
> repos: demo-server
不应带入的内容。
## 工具
> aliases: helper
保留旧格式的规则。
`;

test("自动派发只使用唯一、精确匹配的仓库，有明确映射时不猜别名", () => {
  const context = (cwd: string) => taskProjectContext(projects, cwd, task);
  expect(context("/src/Demo/")).toContain("按账号隔离");
  expect(context("/src/demo")).not.toContain("另一应用");
  expect(context("C:\\src\\helper")).toContain("保留旧格式");
  expect(context("/src/工具")).toContain("保留旧格式");
  for (const path of ["", "/", "/src/旧称", "/src/demo-backup", "/src/unknown"]) {
    expect(context(path)).toBeNull();
  }
  expect(taskProjectContext(projects + "## 同名仓库\n> repos: demo\n其他内容。", "/src/demo", task)).toBeNull();
  expect(lookupProjectPortrait(projects, "demo-backup").matched).toBe(true);
});

test("长画像先保留任务子主题和跨主题目标，分类与派发都不截断验收条件", () => {
  const long = projects + `## 演示 · 设备
${"设备旧口径。\n".repeat(510)}
## 演示 · 报表
【验收】重新导入后金额不变。
【目标】可在离线环境查阅。
`;
  const context = taskProjectContext(long, "/src/demo", task)!;
  const classified = buildTaskClassifyUser({ ...task, hasImages: false, projectContext: context });
  for (const text of [context, classified]) {
    expect(text).toContain("## 演示 · 报表");
    expect(text).toContain("【验收】重新导入后金额不变。");
    expect(text).toContain("【原则】按账号隔离。");
    expect(text).not.toContain("不应带入的内容");
  }
  expect(context.length).toBeLessThanOrEqual(3000);
  expect(context).toContain("…");
});

test("单条过长时跳过整条，不把条件截成相反含义，后续短规则仍可见", () => {
  const long = projects + `## 演示 · 导出
【验收】允许导出${"甲".repeat(3100)}时必须拒绝。
【验收】导出失败不留空文件。`;
  const context = taskProjectContext(long, "/src/demo", task);
  expect(context).not.toContain("允许导出");
  expect(context).toContain("导出失败不留空文件。");
});

test("分类预算不足时跳过整条，保留后续短规则和它的标题", () => {
  const context = "## 演示 · 报表\n【原则】" + "甲".repeat(1600) + "\n## 演示 · 导出\n【验收】表头完整。";
  const classified = buildTaskClassifyUser({ ...task, hasImages: false, projectContext: context });
  expect(classified).not.toContain("## 演示 · 报表");
  expect(classified).toContain("## 演示 · 导出");
  expect(classified).toContain("表头完整。");
  expect(classified).toContain("…");
});

test("英文子主题按完整单词匹配，兼容中文夹英文", () => {
  const doc = projects + "## 演示 · UI\n界面样式。\n## 演示 · AI\n模型规则。";
  const select = (title: string) => taskProjectContext(doc, "demo", { title, description: "" })!;
  expect(select("build fails")).toStartWith("## 演示 · 通用");
  expect(select("更新UI配置")).toStartWith("## 演示 · UI");
  expect(select("ai-v2")).toStartWith("## 演示 · AI");
});
