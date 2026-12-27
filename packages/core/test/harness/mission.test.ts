import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { libraryExcerpts } from "../../src/harness/catalog.js";
import { MissionHarness } from "../../src/harness/service.js";
import { MissionStartSchema, type Mission, type MissionPorts } from "../../src/harness/types.js";
import { gradeEvaluation } from "../../src/harness/grading.js";
import { applyFiles, validateFiles } from "../../src/harness/workspace.js";
import { createOpenAiCompatibleBackend } from "../../src/llm/openai-compatible.js";
import { LLM_PRESETS } from "../../src/llm/presets.js";
import { startDaemon } from "../../src/daemon/daemon.js";
import { makeDaemonDirs, throwingEmbedder } from "../daemon/helpers.js";
import { startDaemonHttp } from "../../src/http/server.js";
import type { HttpDeps } from "../../src/http/deps.js";

const finish = { tool: "finish", answer: "交付内容" };
const plan = {
  tool: "plan", title: "拆分任务",
  sprints: [{ title: "校对", objective: "更新标题", criteria: [{ description: "标题明确", threshold: 80 }] }],
};
const grade = { criterionId: "c1", passed: true, score: 90, feedback: "已检查标题" };
const report = {
  tool: "evaluate", overallPassed: true, grades: [grade], feedbackSummary: "检查完毕", lesson: "先校对再发布",
};
const file = "article.md";
const read = { tool: "read", path: file, offset: 0 };
const write = { tool: "write", path: file, content: "初版" };
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function setup(...queue: unknown[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ub-mission-")));
  const root = join(dir, "project");
  mkdirSync(root);
  const calls: { model: string; system: string; task: string }[] = [];
  let account = "alice";
  let url = "https://mock.invalid";
  const ports: MissionPorts = {
    dataDir: dir, owner: () => account,
    projects: async () => [{ id: "demo", name: "示例", cwd: root }],
    backend: async model => createOpenAiCompatibleBackend({
      model: model ?? "default", baseUrl: url, preset: LLM_PRESETS.openai,
      fetchImpl: (async (_, init) => {
        const payload = JSON.parse(String(init?.body));
        const [system, user] = payload.messages;
        calls.push({ model: payload.model, system: system.content, task: user.content });
        const step = await queue.shift();
        if (step === undefined) throw Error("unplanned call");
        return Response.json({ choices: [{ message: { content: JSON.stringify(step && typeof step === "object" && ("reached" in step || "reusable" in step) ? step : { step }) } }] });
      }) as typeof fetch,
    }),
  };
  let host = new MissionHarness(ports);
  cleanups.push(() => { host.stop(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get host() { return host; }, dir, root, calls, queue, ports,
    switch: (owner: string) => { account = owner; },
    changeEndpoint: () => { url = "https://other.invalid"; },
    restart: () => { host.stop(); host = new MissionHarness(ports); },
    start: (args = {}) => host.start(MissionStartSchema.parse({ brief: "修改文案", ...args })),
    async until(id: string, status: Mission["status"]) {
      for (let i = 0; i < 5500; i++) {
        const m = host.get(id);
        if (m.status === status) return m;
        if (m.status !== "running") throw Error(m.status + " " + m.message + " after " + m.calls);
        await Bun.sleep(5);
      }
      throw Error("task timed out");
    },
  };
}

test("真实适配器、委派、计划确认、低分重试、不可变历史和显式应用", async () => {
  const required = { ...grade, criterionId: "u1", score: 100 };
  const h = setup({ tool: "delegate", question: "是否有文档" }, { tool: "list", directory: "." }, finish, plan,
    read, { tool: "edit", path: file, before: "原文", after: "初版" }, finish, read,
    { ...report, feedbackSummary: "改用新版标题", grades: [{ ...grade, score: 79 }, required] },
    read, { tool: "edit", path: file, before: "初版", after: "定稿" }, { tool: "check", path: file }, finish,
    report, read, { ...report, grades: [grade, required] });
  const path = join(h.root, file);
  writeFileSync(path, "原文");
  const { id } = await h.start({ projectId: "demo", reviewPlan: true, requirements: ["保留格式"],
    models: { planner: "plan", generator: "run", researcher: "research", evaluator: "judge" } });
  const paused = await h.until(id, "paused");
  expect(paused.waiting).toBe("plan");
  expect(paused.sprints[0]?.criteria[1]).toMatchObject({ id: "u1", threshold: 100, user: true });
  expect(h.calls.map(c => c.model)).toEqual(["plan", "research", "research", "plan"]);
  expect(h.calls[1]?.system).not.toContain('"write"');
  expect(h.calls[3]?.task).toContain("交付内容");
  await h.host.act(id, { action: "resume", version: paused.version, note: "请简洁" });
  const result = await h.until(id, "passed");
  expect(result.current).toBe(1);
  expect(result.sprints[0]?.attempts.map(a => a.passed)).toEqual([false, true]);
  expect(h.calls[4]?.model).toBe("run");
  expect(h.calls[4]?.task).toContain("请简洁");
  expect(h.calls[9]?.task).toContain("改用新版标题");
  expect(h.calls.at(-1)?.model).toBe("judge");
  expect(h.calls.at(-1)?.system).not.toContain('"edit"');
  expect(h.calls.at(-1)?.task).toContain("定稿");
  expect(h.calls.at(-1)?.task).toContain("独立核验");
  expect(result.lesson).toBe(report.lesson);
  expect(h.host.revision(id, 1, 1)[0]?.content).toBe("初版");
  expect(h.host.revision(id, 1, 2)[0]?.content).toBe("定稿");
  expect(readFileSync(path, "utf8")).toBe("原文");
  writeFileSync(path, "其他人的改动");
  const cmd = { action: "apply", version: result.version } as const;
  await expect(h.host.act(id, cmd)).rejects.toThrow("未覆盖");
  expect(readFileSync(path, "utf8")).toBe("其他人的改动");
  writeFileSync(path, "原文");
  expect((await h.host.act(id, cmd)).applied).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("定稿");
  await expect(h.host.act(id, cmd)).rejects.toThrow("状态已变化");
  const current = h.host.get(id);
  expect(current.rewindPaths).toEqual([file]);
  expect(current).not.toHaveProperty("beforeWrite");
  const revert = { action:"rewindFiles", version:current.version } as const;
  writeFileSync(path,"他人续写");
  await expect(h.host.act(id,revert)).rejects.toThrow("未覆盖");
  expect(readFileSync(path,"utf8")).toBe("他人续写");
  writeFileSync(path,"定稿");
  expect((await h.host.act(id,revert)).rewindPaths).toBeUndefined();
  expect(readFileSync(path,"utf8")).toBe("原文");
});

test("模型不能自批、缺项、重复、额外项、越界和类型错误均不通过", () => {
  const criteria = [{ id: "c1", description: "test", user: false, threshold: 80 }];
  for (const grades of [[], [grade, grade], [grade, null], [grade, { ...grade, criterionId: "extra" }],
    [{ ...grade, score: 101 }], [{ ...grade, score: "91" }], [{ ...grade, passed: "true" }], [{ ...grade, feedback: "" }]]) {
    expect(gradeEvaluation(criteria, { overallPassed: true, grades }).overallPassed).toBe(false);
  }
  expect(gradeEvaluation(criteria, { ...report, overallPassed: false }).overallPassed).toBe(false);
  expect(gradeEvaluation([], { grades: [] }).overallPassed).toBe(false);
});

test("多阶段中断恢复保留候选稿，不重跑规划、已通过阶段和已提交的执行", async () => {
  const h = setup({ ...plan, sprints: [...plan.sprints, ...plan.sprints] }, finish, report, write, finish, new Promise(() => {}));
  const { id } = await h.start();
  for (let i = 0; i < 100 && h.calls.length < 6; i++) await Bun.sleep(5);
  expect(h.calls.length).toBe(6);
  h.restart();
  const m = h.host.get(id);
  expect(m.status).toBe("paused");
  expect(m.current).toBe(1);
  expect(m.sprints[1]?.candidate).toBe(finish.answer);
  expect(m.files[0]?.content).toBe("初版");
  h.queue.push(read, report);
  await h.host.act(id, { action: "resume", version: m.version });
  const done = await h.until(id, "passed");
  expect(done.calls).toBe(8);
  expect(done.total).toBe(2);
  await expect(h.host.act(id, { action: "apply", version: done.version })).rejects.toThrow();
});

test("暂停、恢复和终止忽略迟到的请求，账号隔离和远程控制按需开放", async () => {
  let resolve!: (value: unknown) => void;
  const h = setup(new Promise(r => { resolve = r; }), plan, { tool: "ask", question: "如何命名" }, new Promise(() => {}));
  const { id } = await h.start({ projectId: "demo", remote: true });
  while (!h.calls.length) await Bun.sleep(2);
  expect(await h.host.remote({ action: "list" }, () => false)).toEqual([]);
  const allowed = () => true;
  const list = await h.host.remote({ action: "list" }, allowed);
  expect(JSON.stringify(list)).not.toContain("修改文案");
  expect((list as unknown[]).length).toBe(1);
  await expect(h.host.remote({ action: "pause", id, version: 1 }, () => false)).rejects.toThrow();
  await h.host.remote({ action: "pause", id, version: 1 }, allowed);
  await h.host.remote({ action: "resume", id, version: 2 }, allowed);
  const waiting = await h.until(id, "paused");
  expect(waiting.waiting).toBe("question");
  resolve({ ...plan, title: "过期响应" });
  await Bun.sleep(10);
  expect(h.host.get(id).title).toBe(plan.title);
  await expect(h.host.remote({ action: "resume", id, version: waiting.version }, allowed)).rejects.toThrow();
  await expect(h.host.act(id, { action: "resume", version: waiting.version })).rejects.toThrow("回答");
  h.switch("bob");
  expect(h.host.list()).toHaveLength(0);
  expect(() => h.host.get(id)).toThrow();
  h.switch("alice");
  const resumed = await h.host.act(id, { action: "resume", version: waiting.version, note: "示例" });
  await h.host.act(id, { action: "cancel", version: resumed.version });
  expect(h.host.get(id).status).toBe("cancelled");
  await expect(h.host.act(id, { action: "resume", version: resumed.version + 1 })).rejects.toThrow();
});

test("文件检查拦截无效产物，达到上限后用户可以单独续跑", async () => {
  const item = { ...write, path: "data.json", content: "{" };
  const review = { ...read, path: item.path };
  const h = setup(plan, item, finish, review, report, { ...item, content: "{}" }, finish, review, report);
  const { id } = await h.start({ maxAttempts: 1 });
  const failed = await h.until(id, "failed");
  expect(failed.sprints[0]?.attempts[0]?.checks[0]).toContain("校验失败");
  await h.host.act(id, { action: "resume", version: failed.version });
  expect((await h.until(id, "passed")).sprints[0]?.attempts.length).toBe(2);
  expect(await h.host.remote({ action: "list" }, () => true)).toEqual([]);
  expect(validateFiles([{ path: "bad.ts", content: "const x = ;", original: null }])[0]?.ok).toBe(false);
});


test("越界、隐藏文件、密钥、链接不能读取，暂存不会覆盖原项目", async () => {
  const h = setup(plan, ...["../outside", "/etc/hosts", ".env", "credentials.json", "linked", "safe.txt"].map(path => ({ ...read, path })),
    { ...write, path: "linked" }, write, finish, read, report);
  writeFileSync(join(h.dir, "outside"), "DISALLOWED_DATA");
  symlinkSync(join(h.dir, "outside"), join(h.root, "linked"));
  writeFileSync(join(h.root, "safe.txt"), JSON.stringify({ token: "DISALLOWED_DATA" }));
  const { id } = await h.start({ projectId: "demo" });
  const m = await h.until(id, "passed");
  expect(JSON.stringify(h.calls)).not.toContain("DISALLOWED_DATA");
  expect(m.files.map(f => f.path)).toEqual([file]);
  expect(m.events.some(e => e.message.includes("符号链接"))).toBe(true);
  await expect(applyFiles(h.root, [m.files[0]!, { path: "linked", original: null, content: "no" }])).rejects.toThrow();
  expect(() => readFileSync(join(h.root, file))).toThrow();
  expect(readFileSync(join(h.dir, "outside"), "utf8")).toBe("DISALLOWED_DATA");
  await expect(h.start({ projectId: "../bad" })).rejects.toThrow();
  await expect(h.start({ brief: JSON.stringify({ token: "DISALLOWED_DATA" }) })).rejects.toThrow("敏感");
});

test("验收者不能写文件，替换模型地址不会向新地址转发任务", async () => {
  const h = setup(plan, finish, write, write, write);
  const { id } = await h.start();
  const failed = await h.until(id, "failed");
  expect(failed.files).toEqual([]);
  expect(failed.message).toContain("无效操作");
  h.changeEndpoint();
  await h.host.act(id, { action: "resume", version: failed.version });
  expect((await h.until(id, "failed")).message).toContain("模型服务");
  expect(h.calls).toHaveLength(5);
});

test("HTTP 鉴权、参数校验、创建、详情、版本冲突、验收快照和应用", async () => {
  const h = setup(plan, write, finish, read, report);
  const deps = { missions: h.host, now: () => new Date() } as unknown as HttpDeps;
  const server = await startDaemonHttp({ dataDir: h.dir, deps });
  try {
    const url = server.baseUrl + "/api/missions";
    const request = (suffix: string, value?: unknown) => fetch(url + suffix, {
      headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
      ...(value === undefined ? {} : { method: "POST", body: JSON.stringify(value) }),
    });
    expect((await fetch(url)).status).toBe(401);
    expect((await request("", { brief: "test", root: h.root })).status).toBe(400);
    expect(await (await request("/options")).json()).toMatchObject({ ready: true, projects: [{ id: "demo", name: "示例" }] });
    const created = await (await request("", { brief: "test", projectId: "demo" })).json() as Mission;
    const path = "/" + created.id;
    const m = await h.until(created.id, "passed");
    expect(await (await request("")).json()).toMatchObject({ items: [{ id: m.id }] });
    const result = await (await request(path)).json();
    expect(result).toEqual(m);
    expect(JSON.stringify(result)).not.toContain(h.root);
    expect(await (await request(path + "/revisions/1/1")).json()).toEqual(m.files);
    expect((await request(path, { action: "apply", version: 1 })).status).toBe(409);
    expect((await request(path, { action: "apply", version: m.version })).status).toBe(200);
    expect(readFileSync(join(h.root, file), "utf8")).toBe("初版");
  } finally { await server.stop(); }
});


test("真实守护进程使用已配置模型完成独立任务，不依赖 T3 或 Drive，重启后仍可查看", async () => {
  const h = setup(plan, finish, report);
  const { root, homeDir, env } = await makeDaemonDirs("ub-agent-daemon-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const options = {
    homeDir, env, hostname: "device-a", drive: null, llm: await h.ports.backend(), embedder: throwingEmbedder,
    sourceRoots: {}, watch: false, signals: false,
  };
  let daemon = await startDaemon(options);
  const request = (suffix: string, value?: unknown) => fetch(daemon.baseUrl + "/api/missions" + suffix, {
    headers: { authorization: "Bearer " + daemon.token, "content-type": "application/json" },
    ...(value === undefined ? {} : { method: "POST", body: JSON.stringify(value) }),
  });
  try {
    const response = await request("", { brief: "独立交付" });
    expect(response.status).toBe(200);
    const { id } = await response.json() as Mission;
    for (let i = 0; i < 100; i++) {
      if ((await (await request("/" + id)).json() as Mission).status === "passed") break;
      await Bun.sleep(10);
    }
    await daemon.stop();
    daemon = await startDaemon(options);
    const result = await (await request("/" + id)).json() as Mission;
    expect(result.status).toBe("passed");
    expect(result.sprints[0]?.attempts[0]?.answer).toBe(finish.answer);
    expect(h.calls).toHaveLength(3);
  } finally { await daemon.stop(); }
}, 15000);

test("询问后继续保留调查结论和原问题，不能从远端越过审批", async () => {
  const h = setup(plan, { tool: "delegate", question: "核对日期" },
    { ...finish, answer: "日期已核对" }, { tool: "ask", question: "保留今天的日期吗" }, finish, report);
  const { id } = await h.start({ remote: true });
  const paused = await h.until(id, "paused");
  expect(paused.needsInput).toBe(true);
  expect(await h.host.remote({ action: "list" }, () => true)).toMatchObject([{ needsInput: true }]);
  h.restart();
  await h.host.act(id, { action: "resume", version: paused.version, note: "保留" });
  const done = await h.until(id, "passed");
  expect(done.needsInput).toBe(false);
  expect(h.calls[4]?.task).toContain("日期已核对");
  expect(h.calls[4]?.task).toContain("保留今天的日期吗");
  expect(h.calls[4]?.task).toContain("答复「保留」");
});

test("长文件要求验收者逐段读完，不能只看第一页就通过", async () => {
  const long = { ...write, content: "a".repeat(16000) + "结尾" };
  const h = setup(plan, long, finish, read, report, { ...read, offset: 16000 }, report);
  const { id } = await h.start();
  expect((await h.until(id, "passed")).calls).toBe(7);
  expect(h.calls[5]?.task).toContain("offset=16000");
  expect(h.calls[6]?.task).toContain("结尾");
});

test("同一项目的两次应用不能同时写入", async () => {
  const h = setup(plan, write, finish, read, report, plan, { ...write, content: "另一版" }, finish, read, report);
  const a = await h.until((await h.start({ projectId: "demo" })).id, "passed");
  const b = await h.until((await h.start({ projectId: "demo" })).id, "passed");
  const first = h.host.act(a.id, { action: "apply", version: a.version });
  await expect(h.host.act(a.id, { action: "disableSkill", version: a.version })).rejects.toThrow("正在处理");
  await expect(h.host.act(b.id, { action: "apply", version: b.version })).rejects.toThrow("正在写入");
  await first;
  await expect(h.host.act(b.id, { action: "apply", version: b.version })).rejects.toThrow("未覆盖");
  expect(readFileSync(join(h.root, file), "utf8")).toBe("初版");
});


import { canRunCommands } from "../../src/harness/sandbox.js";
import { canBrowse } from "../../src/harness/browser.js";

test.skipIf(!canRunCommands())("逐轮批准测试，阻止沙箱接触原目录和宿主环境，失败不能被评分绕过", async () => {
  const h = setup(plan, finish, report, finish, report);
  const script = join(h.root, "actual.test.ts");
  const options = { projectId: "demo", maxAttempts: 1, verification: { mode: "ask", commands: [{ kind: "test", path: "" }] } };
  writeFileSync(script, 'import {test,expect} from "bun:test";test("bad",()=>expect(1).toBe(2))');
  const { id } = await h.start(options);
  const wait = await h.until(id, "paused");
  expect(wait.waiting).toBe("verification");
  await expect(h.host.act(id, { action: "resume", version: wait.version })).rejects.toThrow();
  await h.host.act(id, { action: "approve", version: wait.version });
  const fail = await h.until(id, "failed");
  expect(fail.sprints[0]?.attempts[0]?.evidence?.[0]?.output).toContain("1 fail");
  writeFileSync(script, 'import {test,expect} from "bun:test";import {readFileSync} from "node:fs";test("ok",()=>{expect(()=>readFileSync(' + JSON.stringify(script) + ')).toThrow();expect(process.env.SHELL).toBeUndefined();});');
  await h.host.act(id, { action: "resume", version: fail.version });
  const approval = await h.until(id, "paused");
  await h.host.act(id, { action: "approve", version: approval.version });
  const result = await h.until(id, "passed");
  expect(result.sprints[0]?.attempts[1]?.evidence?.[0]?.output).toContain("1 pass");
  expect(h.calls.at(-1)?.task).toContain("1 pass");
  expect(() => h.start({ verification: { commands: [{ kind: "run", path: "../bad.js" }], mode: "auto" } })).toThrow();
});

test.skipIf(!canBrowse())("独立 Chromium 操作暂存页面并保留截图，模型上下文不带图片", async () => {
  const page = { ...write, path: "index.html", content: '<!doctype html><input><button>Go</button><p>hello</p><script src="./app.js"></script>' };
  const h = setup(plan, page, finish, { ...read, path: page.path }, report);
  writeFileSync(join(h.root, "app.js"), 'document.querySelector("button").onclick=()=>document.querySelector("p").textContent=document.querySelector("input").value');
  const { id } = await h.start({ projectId: "demo", verification: { mode: "auto", commands: [], browser: { path: page.path, steps: [
    { action: "fill", selector: "input", value: "apples" }, { action: "click", selector: "button", value: "" },
    { action: "expect", selector: "p", value: "apples" },
  ] } } });
  const done = await h.until(id, "passed");
  const item = done.sprints[0]?.attempts[0]?.evidence?.[0];
  expect(item?.image?.startsWith("data:image/jpeg")).toBe(true);
  expect(item?.output).toContain("✓ expect p");
  expect(h.calls.at(-1)?.task).not.toContain("data:image");
}, 35000);

test("按需加载工具，截断前文可按编号取回，输入与调用预算都受限", async () => {
  const h = setup(plan, { tool: "discover", query: "grep" }, { tool: "grep", query: "标题" },
    read, { ...read, offset: 16000 }, { ...read, offset: 32000 }, { tool: "discover", query: "recall_tool" }, finish, report);
  writeFileSync(join(h.root, file), "标题" + "x".repeat(50000));
  const { id } = await h.start({ projectId: "demo" });
  const m = await h.until(id, "passed");
  expect(h.calls[1]?.system).not.toContain('"grep"');
  expect(h.calls[2]?.system).toContain('"grep"');
  expect(h.calls[3]?.task).toContain(file + ":1");
  expect(m.compressed).toBeGreaterThan(0);
  expect(m.usage.reduce((v,x) => v+x.calls, 0)).toBe(h.calls.length);
  h.queue.push(plan, { tool: "list", directory: "." }, finish, report);
  const limit = await h.start({ maxCalls: 3 });
  expect((await h.until(limit.id, "failed")).calls).toBe(3);
  const capped = await h.start({ maxInput: 10000, brief: "a".repeat(11000) });
  expect((await h.until(capped.id, "failed")).calls).toBe(0);
});

test("本地 MCP 只向任务提供过滤后的正文与日期", () => {
  expect(libraryExcerpts([
    { id: "private", text: "不应提供" },
    { id: "mail", text: "example@example.invalid" },
    { driveFileId: "hidden", excerpt: "验证结果", startedAt: "2026-04-19T00:00:00Z" },
    { topicId: "hidden", text: "正常条目", day: null },
  ], new Set(["private"]))).toEqual([{ text: "验证结果", day: "2026-04-19" }, { text: "正常条目" }]);
});

test("模型临时不可用可在同一地址切换，显式开放的 MCP 才能被发现", async () => {
  const h = setup(plan, { tool: "discover", query: "memory_search" }, { tool: "memory_search", query: "主题" }, finish, report);
  const backend = h.ports.backend;
  const { LlmRequestError } = await import("../../src/llm/errors.js");
  h.ports.backend = async name => {
    const result = (await backend(name))!;
    if (name === "busy") result.complete = async () => { throw new LlmRequestError("rate_limit", "busy"); };
    return result;
  };
  h.ports.lookup = async (_tool, q) => ["已核对 " + q];
  const m = await h.start({ models: { planner: "busy" }, fallback: "backup", accessLibrary: true });
  expect((await h.until(m.id, "passed")).calls).toBe(6);
  expect(h.calls[0]?.model).toBe("backup");
  expect(h.calls[3]?.task).toContain("已核对 主题");
});

test("两个成员并发启动，写入隔离并把成果交还给主控", async () => {
  let release!: (v: object) => void;
  const first = new Promise(r => { release = r; });
  const h = setup(plan, { tool: "swarm", jobs: [{ job: "写 A", path: "a.txt" }, { job: "写 B", path: "b.txt" }] },
    first, { ...write, path: "a.txt", content: "越权" }, { ...write, path: "b.txt", content: "B" }, finish, finish, finish,
    { ...read, path: "a.txt" }, { ...read, path: "b.txt" }, report);
  const { id } = await h.start({ team: true });
  for (let i = 0; i < 100 && h.calls.length < 6; i++) await Bun.sleep(5);
  expect(h.calls.length).toBe(6);
  expect(h.calls[4]?.task).toContain("不能写入");
  release({ ...write, path: "a.txt", content: "A" });
  const done = await h.until(id, "passed");
  expect(done.files.map(f => f.content)).toEqual(["A", "B"]);
  expect(done.board.map(m => m.state)).toEqual(["done", "done"]);
  expect(done.calls).toBe(11);
});

test("运行中纠偏丢弃未执行的旧步骤，不重复创建任务", async () => {
  let release!: (v: object) => void;
  const h = setup(plan, new Promise(r => { release = r; }), finish, report);
  const { id } = await h.start();
  for (let i = 0; i < 100 && h.calls.length < 2; i++) await Bun.sleep(5);
  await h.host.act(id, { action: "steer", version: 1, note: "不要写文件" });
  release(write);
  const done = await h.until(id, "passed");
  expect(done.files).toEqual([]);
  expect(h.calls[2]?.task).toContain("不要写文件");
  expect(h.host.list()).toHaveLength(1);
});

test("跨设备仅发送子任务，受邀端确认后执行，查询幂等、按发起设备隔离", async () => {
  const a = setup(plan, finish, report);
  const b = setup(plan, { ...finish, answer: "远端结论" }, report);
  a.ports.dispatch = async (_device, id, assignment) => {
    expect(assignment).toBe("核对说明");
    const cmd = { action: "assist" as const, sender: "alice", id, assignment };
    expect(await b.host.remote(cmd, () => false)).toEqual({ state: "paused", answer: "" });
    const job = b.host.list()[0]!;
    expect(b.calls.length).toBe(0);
    await expect(b.host.act(job.id, { action: "resume", version: job.version })).rejects.toThrow();
    await b.host.act(job.id, { action: "approve", version: job.version });
    await b.until(job.id, "passed");
    const reply = await b.host.remote(cmd, () => false);
    expect(b.host.list()).toHaveLength(1);
    expect(await b.host.remote({ ...cmd, sender: "bob" }, () => false)).toEqual({ state: "paused", answer: "" });
    return reply as { state: string; answer: string };
  };
  const { id } = await a.start({ peers: [{ device: "host-b", assignment: "核对说明" }] });
  expect((await a.until(id, "passed")).board[0]?.result).toBe("远端结论");
  expect(a.calls[0]?.task).toContain("远端结论");
  expect(b.calls[0]?.task).not.toContain("修改文案");
});

const goal = { condition: "满足要求", intervalMinutes: 1, maxRounds: 3, expiresHours: 1 };
test("目标等待重启不丢失、不重复执行，提醒随状态变化，确认后才完成 TODO", async () => {
  const h = setup(plan, finish, report, { reached: false, reason: "缺少最新证据" }, finish, report, { reached: true, reason: "证据充分" });
  let now = Date.now(), completed = "";
  const messages: string[] = [];
  h.ports.now = () => now;
  h.ports.notify = (m, message) => messages.push(m.status + message);
  h.ports.finishTodo = async todo => { completed = todo.id; };
  const { id } = await h.start({ goal, todo: { id: "1", title: "任务", updatedAt: "today" } });
  const first = await h.until(id, "scheduled");
  expect(first.nextAt).toBe(now + 60000);
  h.restart();
  await h.host.tick();
  expect(h.calls.length).toBe(4);
  now += 61000;
  await Promise.all([h.host.tick(), h.host.tick()]);
  const done = await h.until(id, "passed");
  expect(done.rounds.length).toBe(2);
  expect(done.calls).toBe(7);
  expect(h.calls[4]?.task).toContain("缺少最新证据");
  expect(messages.at(-1)).toContain("证据充分");
  expect(completed).toBe("");
  await h.host.act(id, { action: "finishTodo", version: done.version });
  expect(completed).toBe("1");
  expect(h.host.get(id).todoDone).toBe(true);
});

test("阶段失败也消耗持续目标轮次，重试当前阶段直至通过或到达上限", async () => {
  const rejected = { ...report, overallPassed: false, grades: [{ ...grade, passed: false, score: 20 }], feedbackSummary: "缺少标题" };
  const two = { ...plan, sprints: [...plan.sprints, { ...plan.sprints[0]!, title: "复核" }] };
  let now = Date.now();
  const h = setup(two, finish, rejected, finish, report, finish, report, { reached: true, reason: "标题清晰" }, plan, finish, rejected);
  h.ports.now = () => now;
  const { id } = await h.start({ goal, maxAttempts: 1 });
  const waiting = await h.until(id, "scheduled");
  expect(waiting.current).toBe(0);
  expect(waiting.rounds[0]?.reason).toContain("缺少标题");
  now += 61000;
  await h.host.tick();
  const passed = await h.until(id, "passed");
  expect(passed.sprints.map(s => s.attempts.length)).toEqual([2, 1]);
  expect(passed.rounds).toHaveLength(2);
  const last = await h.start({ goal: { ...goal, maxRounds: 1 }, maxAttempts: 1 });
  expect((await h.until(last.id, "failed")).nextAt).toBeUndefined();
});

test("持续目标到期后，迟到的最终判断不能改变结果", async () => {
  let now = Date.now();
  let release!: (v: object) => void;
  const verdict = new Promise(r => { release = r; });
  const h = setup(plan, finish, report, verdict);
  h.ports.now = () => now;
  const { id } = await h.start({ goal });
  while (h.calls.length < 4) await Bun.sleep(5);
  now += 3600001;
  release({ reached: true, reason: "迟到" });
  const m = await h.until(id, "failed");
  expect(m.message).toContain("已到期");
  expect(m.skill).toBeUndefined();
});

test("时间到期或用户暂停时不再执行，目标未达成不能应用", async () => {
  const again = { reached: false, reason: "尚未满足" };
  const h = setup(plan, finish, report, again, plan, finish, report, again);
  let now = Date.now();
  h.ports.now = () => now;
  const pause = await h.until((await h.start({ goal })).id, "scheduled");
  await h.host.act(pause.id, { action: "pause", version: pause.version });
  const expire = await h.until((await h.start({ goal })).id, "scheduled");
  now += 3700000;
  await h.host.tick();
  expect(h.host.get(pause.id).status).toBe("paused");
  expect(h.host.get(expire.id).status).toBe("failed");
  expect(h.calls).toHaveLength(8);
});

test("通过后才提炼，技能须批准生效，跨项目与账号隔离，停用后不可再次使用", async () => {
  const h = setup(plan, finish, report, plan, finish, report);
  const { id } = await h.start();
  const done = await h.until(id, "passed");
  expect(done.skill?.procedure).toContain(plan.sprints[0]!.title);
  expect((await h.host.options()).skills).toEqual([]);
  const saved = await h.host.act(id, { action: "saveSkill", version: done.version, skill: {
    name: "修订项目标题", description: "校对段落和标题", procedure: "先检索旧内容，再检查标题",
  } });
  h.restart();
  expect((await h.host.options()).skills[0]?.name).toBe("修订项目标题");
  h.switch("bob");
  expect((await h.host.options()).skills).toEqual([]);
  h.switch("alice");
  await expect(h.start({ projectId: "demo", skillIds: [id] })).rejects.toThrow("技能");
  const second = await h.start({ brief: "修订项目标题", matchSkills: true });
  expect(second.skills[0]?.revision).toBe(1);
  await h.until(second.id, "passed");
  expect(h.calls[3]?.task).toContain("先检索旧内容");
  await h.host.act(id, { action: "disableSkill", version: saved.version });
  await expect(h.start({ skillIds: [id] })).rejects.toThrow("技能");
});


const sh = { tool: "shell" as const, command: "printf 'abc' | tr a-z A-Z > result.txt; cat result.txt", background: false, outputs: ["result.txt"], timeout: 5 };
const discoverShell = { tool: "discover", query: "shell" };

test.skipIf(!canRunCommands())("隔离 Shell 按次批准执行固定命令，重启后保留申请和回执，结果只进入暂存", async () => {
  const h = setup(plan, discoverShell, sh, finish, { ...read, path: "result.txt" }, report);
  const { id } = await h.start({ projectId: "demo", shell: "ask", remote: true });
  const task = await h.until(id, "paused");
  expect(task.waiting).toBe("operation");
  expect(task.pendingTool).toEqual(sh);
  h.restart();
  await expect(h.host.remote({ action: "resume", id, version: task.version }, () => true)).rejects.toThrow();
  await expect(h.host.act(id, { action: "resume", version: task.version })).rejects.toThrow();
  await h.host.act(id, { action: "approve", version: task.version });
  await expect(h.host.act(id, { action: "approve", version: task.version })).rejects.toThrow();
  const done = await h.until(id, "passed");
  expect(done.toolRuns).toHaveLength(1);
  expect(done.files[0]?.content).toBe("ABC");
  expect(h.calls[3]?.task).toContain("ABC");
  expect(await Bun.file(join(h.root, "result.txt")).exists()).toBe(false);
  h.restart();
  expect(h.host.get(id).toolRuns?.[0]?.state).toBe("done");
});
test("拒绝 Shell 后反馈给模型并保留其他交付，未授权的工具不能发现", async () => {
  const h = setup(plan, discoverShell, sh, finish, report, plan, discoverShell, finish, report);
  const { id } = await h.start({ shell: "ask" });
  const task = await h.until(id, "paused");
  await h.host.act(id, { action: "deny", version: task.version });
  const done = await h.until(id, "passed");
  expect(done.toolRuns?.[0]?.state).toBe("denied");
  expect(done.files).toHaveLength(0);
  expect(h.calls[3]?.task).toContain("已拒绝");
  await h.until((await h.start()).id, "passed");
  expect(h.calls.at(-2)?.system).not.toContain('"shell"');
});

test.skipIf(!canRunCommands())("后台命令提供增量输出和停止控制，不能提前验收", async () => {
  let release!: (v: object) => void;
  const block = new Promise(r => { release = r; });
  const h = setup(plan, discoverShell, { ...sh, background: true, outputs: [], command: "echo working; sleep 20", timeout: 30 }, block, finish, report);
  const { id } = await h.start({ shell: "auto" });
  for (let i = 0; i < 150 && !h.host.get(id).toolRuns?.[0]?.output.includes("working"); i++) await Bun.sleep(20);
  const current = h.host.get(id);
  expect(current.toolRuns?.[0]?.output).toContain("working");
  await h.host.act(id, { action: "stopTool", toolId: current.toolRuns![0]!.id, version: current.version });
  for (let i = 0; i < 100 && h.host.get(id).toolRuns?.[0]?.state === "running"; i++) await Bun.sleep(20);
  release(finish);
  h.queue.splice(0, 1);
  const done = await h.until(id, "passed");
  expect(done.toolRuns?.[0]?.state).toBe("interrupted");
}, 12000);

test("MCP 只发现选中的定义，批准后执行一次，撤销登记使旧授权失效", async () => {
  const h = setup();
  const signal = new AbortController().signal;
  const server = { id: "fixture", transport: "stdio" as const, address: realpathSync(process.execPath), args: [join(import.meta.dir, "mcp-fixture.ts")] };
  await h.host.integrations({ action: "add", server, trusted: true }, signal);
  const { tools } = await h.host.integrations({ action: "list", id: server.id }, signal);
  const echo = tools!.find(t => t.name === "echo")!;
  const grant = { server: server.id, name: echo.name, digest: echo.digest, mode: "ask" };
  const call = { tool: "mcp" as const, server: grant.server, name: grant.name, digest: grant.digest, argumentsJson: '{"q":"synthetic reply"}' };
  h.queue.push(plan, { tool: "discover", query: "echo" }, call, finish, report);
  const { id } = await h.start({ mcp: [grant] });
  const task = await h.until(id, "paused");
  expect(task.pendingTool).toEqual(call);
  expect(h.calls[2]?.task).not.toContain("resource:");
  await h.host.act(id, { action: "approve", version: task.version });
  expect((await h.until(id, "passed")).toolRuns?.[0]?.output).toBe("synthetic reply");
  await h.host.integrations({ action: "remove", id: server.id }, signal);
  await expect(h.start({ mcp: [grant] })).rejects.toThrow();
});

test("团队定向消息、任务交接、成员单独纠偏换模型和停止", async () => {
  let replyA!: (v: object) => void, replyB!: (v: object) => void;
  const a = new Promise(resolve => { replyA = resolve; }), b = new Promise(resolve => { replyB = resolve; });
  const h = setup(plan, { tool: "swarm", jobs: [{ job: "甲", path: "" }, { job: "乙", path: "" }] },
    a, b, { tool: "team_post", to: "lead", message: "已有证据" }, finish, finish, report);
  const { id } = await h.start({ team: true });
  for (let i = 0; i < 100 && h.calls.length < 4; i++) await Bun.sleep(10);
  const m = h.host.get(id);
  const v = await h.host.act(id, { action: "messageMember", version: m.version, memberId: m.board[0]!.id,
    models: { generator: "other" }, note: "核对引用" });
  const g = await h.host.act(id, { action: "messageGroup", version: v.version, memberId: v.board[1]!.id, note: "请标注出处" });
  expect(g.posts?.at(-1)).toMatchObject({ from: "user", to: "all", message: "请标注出处" });
  await h.host.act(id, { action: "stopMember", version: g.version, memberId: g.board[1]!.id });
  replyA({ ...finish, answer: "过时" });
  replyB(finish);
  const done = await h.until(id, "passed");
  expect(h.calls[4]?.model).toBe("other");
  expect(h.calls[4]?.task).toContain("核对引用");
  expect(done.board[0]?.state).toBe("done");
  expect(done.board[1]?.state).toBe("blocked");
  expect(h.calls[4]?.task).toContain("请标注出处");
  expect(done.posts?.[2]?.from).toBe(m.board[0]!.id);
  expect(h.calls[6]?.task).toContain("已有证据");
  h.restart();
  expect(h.host.get(id).posts).toEqual(done.posts);
});

test("本机双进程派活，独立存储、签名邀请、拒绝重放、对端确认和答复交接", async () => {
  const { generateKeyPair, newNonce, signCommand } = await import("@you-brain/protocol");
  const { createInterface } = await import("node:readline");
  const { spawn } = await import("node:child_process");
  const keys = generateKeyPair();
  const h = setup(plan, finish, report);
  const dir = join(h.dir, "peer");
  mkdirSync(dir);
  const peer = spawn(process.execPath, [join(import.meta.dir, "peer-fixture.ts"), dir], {
    stdio: ["pipe", "pipe", "ignore"], cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin" },
  });
  const reader = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
  const send = async (data: unknown) => {
    peer.stdin.write(JSON.stringify(data) + "\n");
    const { value, done } = await reader.next();
    if (done) throw Error("child exited");
    return JSON.parse(value);
  };
  try {
    expect((await send({ register: keys.publicKey })).pid).not.toBe(process.pid);
    let lostId = "";
    h.ports.dispatch = async (to, id, assignment) => {
      const frame = () => {
        const input = { from: "device-a", to, ts: Date.now(), nonce: newNonce(), cmdId: crypto.randomUUID(),
          cmd: { kind: "missions.assist" as const, args: { id, assignment } } };
        return { ...input, t: "cmd", sig: signCommand(keys.privateKey, input) };
      };
      if (lostId) {
        expect(id).toBe(lostId);
        return (await send(frame())).result;
      }
      const first = frame();
      const altered = { ...first, cmd: { ...first.cmd, args: { id, assignment: "未经批准的内容" } } };
      expect((await send(altered)).ok).toBe(false);
      expect((await send(first)).result).toEqual({ state: "paused", answer: "" });
      expect((await send(first)).ok).toBe(false);
      expect(await send({ restart: true })).toEqual({ count: 1, status: "paused", calls: 0 });
      expect(await send({ review: true })).toEqual({ count: 1, status: "passed" });
      expect(await send({ restart: true })).toEqual({ count: 1, status: "passed", calls: 3 });
      lostId = id;
      return { state: "offline", answer: "" };
    };
    const { id } = await h.start({ peers: [{ device: "device-b", assignment: "核对合成样本" }] });
    const done = await h.until(id, "passed");
    expect(done.board[0]?.result).toBe("已复核合成样本");
    expect(done.events.some(e => e.message.includes("已恢复连接"))).toBe(true);
    expect(await send({ restart: true })).toEqual({ count: 1, status: "passed", calls: 3 });
    expect(h.host.list()).toHaveLength(1);
  } finally {
    peer.stdin.end();
    if (await Promise.race([new Promise<boolean>(resolve => peer.once("close", () => resolve(false))), Bun.sleep(2000).then(() => true)])) peer.kill();
  }
}, 15000);

test.skipIf(!canRunCommands())("后台 Shell 期间提问会清理运行状态，回答后可以正常交付", async () => {
  const h = setup(plan, discoverShell, { ...sh, background: true, command: "sleep 10", outputs: [] },
    { tool: "ask", question: "继续交付？" }, finish, report);
  const { id } = await h.start({ shell: "auto" });
  const task = await h.until(id, "paused");
  expect(task.toolRuns?.[0]?.state).toBe("interrupted");
  await h.host.act(id, { action: "resume", note: "继续", version: task.version });
  expect((await h.until(id, "passed")).calls).toBe(6);
});

test("模型后台学习只发布可复用技能，改进已有技能支持回退和过期版本保护", async () => {
  const draft = { reusable: true, reason: "有通用检查方法", skill: { name: "检查标题", description: "发布复核", procedure: "先核对标题" } };
  const improved = { ...draft, skill: { ...draft.skill, procedure: "先核对标题，再核对段落" } };
  const h = setup(plan, finish, report, draft, plan, finish, report, improved, plan, finish, report, improved);
  const initial = await h.until((await h.start({ learning: { mode: "auto" } })).id, "passed");
  expect(initial.skill?.enabled).toBe(true);
  expect(initial.skill?.procedure).toBe(draft.skill.procedure);
  const options = { skillIds: [initial.id], learning: { mode: "review", target: initial.id } };
  const pending = await h.until((await h.start(options)).id, "passed");
  expect(pending.skill?.enabled).toBe(false);
  expect(h.host.get(initial.id).skill?.revision).toBe(1);
  const follow = await h.until((await h.start({ ...options, learning: { ...options.learning, mode: "auto" } })).id, "passed");
  expect(follow.upgraded).toBe(2);
  await expect(h.host.act(pending.id, { action: "updateSkill", version: pending.version, skill: improved.skill })).rejects.toThrow("未覆盖");
  h.restart();
  const current = h.host.get(initial.id);
  expect(current.skill?.procedure).toBe(improved.skill.procedure);
  const restored = await h.host.act(initial.id, { action: "restoreSkill", version: current.version });
  expect(restored.skill?.revision).toBe(3);
  expect(restored.skill?.procedure).toBe(draft.skill.procedure);
});

test("学习用尽预算时不影响已验收的交付", async () => {
  const h = setup(plan, finish, report);
  const done = await h.until((await h.start({ learning: { mode: "auto" }, maxCalls: 3 })).id, "passed");
  expect(done.learningNote).toContain("上限");
  expect(done.skill?.enabled).toBe(false);
});

test("验收后中断学习或服务重启不丢失交付，也不会补发学习请求", async () => {
  for (const stop of ["pause", "restart"]) {
    const delayed = Promise.withResolvers<unknown>();
    const h = setup(plan, finish, report, delayed.promise);
    const { id } = await h.start({ learning: { mode: "auto" }, maxCalls: 4 });
    try {
      for (let i=0; i<300 && h.calls.length < 4; i++) await Bun.sleep(5);
      const current = h.host.get(id);
      expect(current.skill?.revision).toBe(0);
      expect(current.status).toBe("running");
      if (stop === "pause") await h.host.act(id, { action: "pause", version: current.version });
      h.restart();
      const after = h.host.get(id);
      expect(after.status).toBe("passed");
      expect(after.learningNote).toContain("中断");
      expect(after.skill?.enabled).toBe(false);
      expect(after.sprints[0]?.attempts[0]?.answer).toBe(finish.answer);
      expect(h.calls).toHaveLength(4);
    } finally { delayed.resolve({ reusable: true, reason: "已学习", skill: { name: "示例", description: "示例", procedure: "不应写入" } }); }
  }
});

test("对端拒绝邀请后不重试、不调用本机模型，也不把任务交给其他设备", async () => {
  const h = setup();
  let requests = 0;
  h.ports.dispatch = async () => {
    requests++;
    return { state: "cancelled", answer: "" };
  };
  const { id } = await h.start({ peers: [{ device: "fixture-b", assignment: "核对合成样本" }] });
  const after = await h.until(id, "failed");
  expect(after.board[0]?.result).toContain("拒绝");
  expect(after.calls).toBe(0);
  expect(requests).toBe(1);
});

test("自动浏览权限不能替代脚本审批，关闭交互或没有可确认的页面时均不执行", async () => {
  const discover = { tool: "discover", query: "web" };
  const expr = { tool: "web", action: "evaluate", selector: "", value: "document.title" } as const;
  const web = { mode: "auto", origins: ["https://demo.invalid"] };
  const h = setup(plan, discover, expr, finish, report, plan, discover, expr, finish, report);
  const first = await h.until((await h.start({ web })).id, "passed");
  expect(first.toolRuns ?? []).toHaveLength(0);
  expect(h.calls[3]?.task).toContain("未授权网页表单或脚本请求");
  const second = await h.until((await h.start({ web: { ...web, interactive: true } })).id, "passed");
  expect(second.toolRuns ?? []).toHaveLength(0);
  expect(h.calls[8]?.task).toContain("请先打开网页再申请操作");
});

test("单次会话换模型会清除旧角色覆盖，追问携带对话而不重放授权", async () => {
  const h = setup(plan, finish, report, plan, finish, report);
  const { id } = await h.start({ reviewPlan: true, mobile: true, models: { generator: "old" }, fallback: "old", shell: "auto" });
  const paused = await h.until(id, "paused");
  const choice = { profile: "work", model: "new" };
  const changed = await h.host.act(id, { version: paused.version, action: "switchModel", choice });
  expect(changed.request.models).toEqual({});
  expect(changed.request.fallback).toBeUndefined();
  expect(changed.waiting).toBe("plan");
  await h.host.act(id, { version: changed.version, action: "resume" });
  const done = await h.until(id, "passed");
  expect(h.calls.map(c => c.model)).toEqual(["default", "new", "new"]);
  const next = await h.host.act(id, { version: done.version, action: "followup", note: "解释一下" });
  expect(next.id).not.toBe(id);
  expect(next.request.choice).toEqual(choice);
  expect(next.request.shell).toBeUndefined();
  expect(next.request.mobile).toBe(true);
  const review = await h.until(next.id, "paused");
  expect(h.calls.at(-1)?.task).toContain("交付内容");
  expect(review.history).toEqual([{ user: "修改文案", answer: "交付内容" }]);
  await h.host.act(next.id, { version: review.version, action: "resume" });
  await h.until(next.id, "passed");
  expect(h.host.get(id).version).toBe(done.version);
});
