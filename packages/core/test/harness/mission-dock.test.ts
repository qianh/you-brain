import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MissionHarness } from "../../src/harness/service.js";
import { MissionStartSchema, type DockCommand, type MissionPorts } from "../../src/harness/types.js";
import { WebSessions } from "../../src/harness/web-session.js";
import { phoneMission } from "../../src/harness/phone.js";
import { canBrowse } from "../../src/harness/browser.js";
import type { LlmBackend } from "../../src/llm/types.js";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(extra: Partial<MissionPorts> = {}, root = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "mission-git-"));
  const repo = join(dataDir, "demo");
  const cwd = root ? repo : join(repo, "src");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore","pipe","pipe"] }).trim();
  git("init", "-b", "main");
  git("config","user.name","Demo"); git("config","user.email","demo@example.invalid"); git("config","commit.gpgSign","false");
  writeFileSync(join(cwd, "note.txt"), "from main\n");
  git("add", ".");
  git("commit", "-m", "first");
  const backend = { descriptor: { provider: "test", baseUrl: "", model: "test" },
    complete: async () => JSON.stringify({ step: { tool: "finish", answer: "done" } }) } as unknown as LlmBackend;
  const create = () => new MissionHarness({ dataDir, owner: () => "demo", projects: async () => [{ id: "demo", name: "Demo", cwd }],
    backend: async () => backend, ...extra });
  let host = create();
  cleanup.push(() => { host.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  return { get host() { return host; }, git, cwd, restart() { host.stop(); host = create(); },
    async settled(id: string) {
      for (let n = 0; n < 100 && host.get(id).status === "running"; n++) await Bun.sleep(10);
      const task = host.get(id);
      expect(task.status).toBe("passed");
      return task;
    } };
}

test("独立工作树从选定分支创建，保留子目录和原改动，追问、重启及文件工具沿用原工作树", async () => {
  const h = fixture();
  const projectId = "demo";
  h.git("switch", "-c", "experiment");
  writeFileSync(join(h.cwd, "note.txt"), "other branch\n");
  h.git("commit", "-am", "other");
  writeFileSync(join(h.cwd, "note.txt"), "uncommitted");
  await h.host.dock({ action: "settings", projectId, enabled: true, base: "main" });
  const start = (base: string) => h.host.start(MissionStartSchema.parse({ projectId, worktree: { base }, flow: "agent", brief: "check" }));
  await expect(start("--help")).rejects.toThrow();
  await expect(start("missing")).rejects.toThrow();
  const task = await h.settled((await start("main")).id);
  expect(task.worktree?.base).toBe("main");
  expect(task).not.toHaveProperty("checkout");
  expect(task).not.toHaveProperty("root");
  expect(h.git("branch", "--show-current")).toBe("experiment");
  expect(readFileSync(join(h.cwd, "note.txt"), "utf8")).toBe("uncommitted");
  h.restart();
  expect((await h.host.dock({ action: "settings", projectId })).worktree).toEqual({ enabled: true, base: "main" });
  const next = await h.settled((await h.host.act(task.id, { action: "followup", version: task.version, note: "again" })).id);
  expect(next.worktree).toEqual(task.worktree);
  expect(h.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  const input = { projectId, missionId: next.id };
  expect(await h.host.workspace({ ...input, path: "note.txt", read: true })).toEqual({ text: "from main\n" });
  expect((await h.host.dock({ ...input, action: "git" })).git?.branch).toBe(next.worktree!.branch);
  expect((await h.host.dock({ projectId, action: "git" })).git?.files).toEqual([{ path: "note.txt", code: " M" }]);
  expect((await h.host.dock({ projectId, action: "diff", path: "note.txt" })).text).toContain("+uncommitted");
  await expect(h.host.dock({ ...input, action: "diff", path: "../bad" })).rejects.toThrow();
  const tree = h.git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "))[1]!.slice(9);
  h.git("-C", tree, "switch", "--detach");
  await expect(h.host.workspace({ ...input, path: "note.txt", read: true })).rejects.toThrow("分支");
});

test("PR 查询显示检查状态，拒绝合并未通过、不同提交或不同目标的 PR", async () => {
  let state = "FAILURE";
  let merges = 0;
  const sha = "a".repeat(40);
  const h = fixture({ gitRunner: async (_, bin, args) => {
    if (bin === "git") return args[0] === "remote" ? "git@github.com:demo/sample.git" : args[0] === "branch" ? "feature" : sha;
    if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
    if (args[1] === "merge") { expect(args.at(-1)).toBe(sha); merges++; return ""; }
    return JSON.stringify([{ number: 8, url: "https://github.com/demo/sample/pull/8", state: "OPEN", title: "fixture",
      mergeable: "MERGEABLE", headRefName: "feature", baseRefName: "main", headRefOid: sha, statusCheckRollup: [{name:"build", conclusion: state}] }]);
  }});
  const projectId = "demo";
  const { pr } = await h.host.dock({ action: "pr", projectId });
  expect(pr?.status).toBe("failure");
  const cmd = { action: "merge" as const, projectId, number: 8, base: "main", branch: "feature", sha, url: pr!.url };
  await expect(h.host.dock(cmd)).rejects.toThrow();
  state = "SUCCESS";
  await expect(h.host.dock({ ...cmd, base: "other" })).rejects.toThrow();
  await expect(h.host.dock({ ...cmd, sha: "f".repeat(40) })).rejects.toThrow();
  expect(merges).toBe(0);
  expect(await h.host.dock(cmd)).toEqual({ merged: true });
  expect(merges).toBe(1);
});

test("手机终端与工作树验证项目及执行授权，不能跨项目关闭终端", async () => {
  let calls = 0;
  const h = fixture({ terminal: {
    tty7Sessions: async () => ({ available: true, sessions: [], harnesses: [], appearance: null, detail: "", workspaces: [] }),
    tty7Start: async input => { expect(input.cwd).toBe(realpathSync(h.cwd)); calls++; return { pane: 12, workspaceId: "one", tabId: "a" }; },
    tty7Delete: async () => { calls++; }, tty7Rename: async () => { calls++; },
  }});
  const phone = (input: object, allowed = true) => phoneMission(h.host, { deviceId: "android-test", name: "test", publicKey: "fixture" },
    () => allowed, "POST", "/missions/dock", Buffer.from(JSON.stringify(input)));
  const grant = h.host.phoneAccess({ deviceId: "android-test", name: "test", publicKey: "fixture" }, true)!;
  const share = (execute: boolean, interactive = false) => h.host.integrations({ action: "phone", id: grant.id, enabled: true, memory: false, execute, interactive }, AbortSignal.timeout(1000));
  const cmd = { projectId: "demo", action: "terminal", terminal: "create" };
  await share(false);
  expect((await phone(cmd)).status).toBe(403);
  await share(true);
  expect((await phone(cmd)).status).toBe(403);
  await share(true, true);
  expect((await phone(cmd, false)).status).toBe(403);
  expect((await phone({ ...cmd, terminal: "close", pane: 22 })).status).toBe(409);
  expect(calls).toBe(0);
  expect(await (await phone(cmd)).json()).toEqual({ pane: 12 });
  await share(true);
  expect((await phone(cmd)).status).toBe(403);
  expect(calls).toBe(1);
});

test.skipIf(!canBrowse())("浏览器使用隔离 Chromium，可看图、输入、点击、前进后退及关闭，手机不能接管电脑的标签", async () => {
  const h = fixture({ dockBrowser: new WebSessions(async url => ({ code: 200, type: "text/html; charset=utf-8",
    body: Buffer.from(url.pathname === "/next" ? "<title>Second</title>Page 2" :
      '<title>First</title><input type="text" style="position:fixed;inset:0;width:360px;height:60px" oninput="document.querySelector(\'p\').textContent=this.value"><p>Demo</p><a style="position:fixed;left:0;top:100px;width:350px;height:90px" href="/next">Next</a>') })) });
  const action = (browser: "open"|"tap"|"type"|"back"|"forward"|"close"|"screenshot", extra = {}) =>
    h.host.dock({ action: "browser", tab: "one", browser, ...extra });
  await expect(action("open", { url: "https://localhost" })).rejects.toThrow();
  const page = await action("open", { url: "https://example.org" });
  expect(page.image).toStartWith("data:image/jpeg;base64,");
  await expect(h.host.dock({ action: "browser", tab: "two", browser: "screenshot" })).rejects.toThrow();
  await action("tap", { x: 0.08, y: 0.04 });
  expect((await action("type", { value: "hello" })).text).toContain("hello");
  expect((await action("tap", { x: 0.1, y: 0.17 })).text).toContain("Page 2");
  expect((await action("back")).text).toContain("Demo");
  expect((await action("forward")).text).toContain("Page 2");
  await action("close");
  await expect(action("screenshot")).rejects.toThrow();
}, 30000);

test("Git 逐文件暂存、撤销、提交、储藏、分支及同步都使用当前工作区和版本", async () => {
  const h = fixture({}, true);
  const projectId = "demo";
  const info = async () => (await h.host.dock({projectId, action:"git"})).git!;
  const act = async (operation: DockCommand["operation"], args: Partial<DockCommand> = {}) =>
    h.host.dock({ projectId, action:"gitAction", operation, revision:(await info()).revision, ...args });
  const path = "note.txt";
  const file = join(h.cwd,path);
  const original = await info();
  writeFileSync(file,"change 1\n");
  await expect(act("stage",{path, revision:original.revision})).rejects.toThrow("仓库已变化");
  await expect(act("stage",{path:"../sensitive.txt"})).rejects.toThrow();
  await act("stage",{path});
  expect((await info()).files[0]?.code).toBe("M ");
  await act("unstage",{path});
  expect((await info()).files[0]?.code).toBe(" M");
  await act("stash",{message:"save"});
  expect((await info()).files).toEqual([]);
  const stash = (await info()).stashes[0]!;
  await act("pop",{sha:stash.sha});
  expect(readFileSync(file,"utf8")).toContain("change 1");
  await act("stage");
  await act("commit",{message:"unit test message"});
  expect(h.git("log","-1","--format=%s")).toBe("unit test message");
  const sha = (await info()).commits[0]!.split(" ")[0];
  expect((await act("show",{sha})).text).toContain("+change 1");
  await act("createBranch",{branch:"topic/test"});
  expect(h.git("branch","--show-current")).toBe("topic/test");
  await act("checkout",{branch:"main"});
  await act("deleteBranch",{branch:"topic/test"});
  expect(h.git("branch","--list","topic/test")).toBe("");
  const remote = join(h.cwd,"..","test-remote.git");
  h.git("init","--bare",remote);
  h.git("remote","add","origin",remote);
  await act("push");
  expect(h.git("--git-dir="+remote,"rev-parse","refs/heads/main")).toBe(h.git("rev-parse","HEAD"));
  await act("fetch");
  await act("pull");
  writeFileSync(file,"scratch");
  await act("discard",{path});
  expect(readFileSync(file,"utf8")).toContain("change 1");
},30000);

test.skipIf(process.platform === "win32")("没有 tty7 时由宿主 PTY 交互，隔离授权并在关闭后停止读写", async () => {
  const h = fixture({ terminal: {
    tty7Sessions: async () => ({ available:false,sessions:[],detail:"",harnesses:[],workspaces:[],appearance:null }),
    tty7Start: async () => { throw Error("unavailable"); }, tty7Rename:async()=>{}, tty7Delete:async()=>{},
  } });
  const command = (extra:Partial<DockCommand>) => h.host.dock({projectId:"demo",action:"terminal",...extra});
  const {pane,native} = await command({terminal:"create"});
  expect(native).toBe(true);
  await command({terminal:"rename",pane,name:"PTY 1"});
  expect((await command({terminal:"list"})).terminals?.[0]?.title).toBe("PTY 1");
  let result = await command({terminal:"stream",pane,cols:80,rows:22,bytes:Buffer.from("printf 'result-%d' $((23+5))\r").toString("base64")});
  let output = "";
  for (let n=0; n<60; ++n) {
    output += Buffer.from(result.bytes ?? "","base64").toString("utf8");
    if (output.includes("result-28")) break;
    await Bun.sleep(50);
    result = await command({terminal:"stream",pane,offset:result.offset});
  }
  expect(output.includes("result-28")).toBe(true);
  await command({terminal:"close",pane});
  await expect(command({terminal:"stream",pane})).rejects.toThrow("终端已关闭");
},10000);

test("看板按列启动、等待人工验收，拒绝旧版本，重启保留卡片和会话", async () => {
  const h = fixture();
  const initial = (await h.host.boards({ action: "create", name: "demo", projectId: "demo", parallel: 0 })).boards[0]!;
  const list = async () => (await h.host.boards({ action: "list" })).boards[0]!;
  const { id, version } = initial;
  const cmd = { action: "add" as const, id, version, title: "读取说明", body: "只读" };
  const todo = (await h.host.boards(cmd)).boards[0]!;
  expect(todo.cards[0]?.column).toBe("todo");
  await expect(h.host.boards(cmd)).rejects.toThrow("看板已变化");
  const next = { id, version: todo.version, card: todo.cards[0]!.id };
  const running = (await h.host.boards({ action: "move", ...next, column: "doing" })).boards[0]!;
  const task = await h.settled(running.cards[0]!.mission!);
  expect(task.request.brief).toBe("读取说明\n\n只读");
  expect(task.boardContext).toContain(id);
  const review = await list();
  expect(review.cards[0]).toMatchObject({ column: "review", lastReply: "done" });
  h.restart();
  expect(await list()).toEqual(review);
  const follow = await h.host.act(task.id, { action: "followup", version: task.version, note: "再次核对" });
  await h.settled(follow.id);
  const latest = await list();
  expect(latest.cards[0]?.mission).toBe(follow.id);
  expect(latest.cards[0]?.column).toBe("review");
  const accepted = (await h.host.boards({ action: "move", ...next, version: latest.version, column: "done" })).boards[0]!;
  expect(accepted.cards[0]?.column).toBe("done");
  await h.host.boards({ action: "delete", id, version: accepted.version });
  expect(await list()).toBeUndefined();
  expect(h.host.get(task.id).status).toBe("passed");
});

test("看板自动运行前检查手机权限，不泄露私有项目，撤权后不自动启动排队卡片", async () => {
  const sender = { deviceId: "android-sim", name: "sim", publicKey: "fixture" };
  const h = fixture({ scheduledPhone: async () => sender });
  const grant = h.host.phoneAccess(sender, true)!;
  const access = (enabled: boolean) => h.host.integrations({ action: "phone", id: grant.id, enabled, memory: false, execute: true }, AbortSignal.timeout(1000));
  const phone = async (cmd: object, allow = true) => {
    const response = await phoneMission(h.host, sender, () => allow, "POST", "/missions/boards", Buffer.from(JSON.stringify(cmd)));
    return await response.json() as { boards?: { id: string; version: number }[]; error?: unknown };
  };
  await access(true);
  await h.host.boards({ action: "create", name: "本地", projectId: "demo" });
  expect((await phone({ action: "list" })).boards).toEqual([]);
  const create = { action: "create", name: "共享", parallel: 0, projectId: "demo" };
  expect((await phone(create, false)).error).toBeDefined();
  const { id, version } = (await phone(create)).boards![0]!;
  const updated = (await phone({ action: "add", id, version, title: "排队" })).boards![0]!;
  expect((await phone({ action: "list" }, false)).boards).toEqual([]);
  await access(false);
  const result = await h.host.boards({ action: "settings", id, version: updated.version, parallel: 1 });
  expect(result.boards.find(b => b.id === id)?.cards[0]?.error).toContain("手机授权");
  expect(h.host.list()).toHaveLength(0);
});
