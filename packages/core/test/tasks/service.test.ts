import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { TaskAlreadyMergedError, TaskBehindDevelopError, TaskDirtyWorktreeError, TaskMergeBlockedError, TaskNoCommitError } from "../../src/tasks/git.js";
import { PROJECT_PARALLEL_LIMIT, TaskService } from "../../src/tasks/service.js";
import { TaskStore } from "../../src/tasks/store.js";
import type { DevelopmentTask, TaskAutomationPort, TaskGitPort, TaskRequirementKind } from "../../src/tasks/types.js";
import type { TaskRequirementClassifier } from "../../src/tasks/classify.js";
import { deleteLeavesWorkspace } from "../../src/tasks/types.js";

const SHA = "a".repeat(40);
const BASE = "b".repeat(40);

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await run(f); }
  finally { await f.service.stop(); await rm(f.dir, { recursive: true, force: true }); }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "yb-todo-service-"));
  let counter = 0;
  const starts: Array<Parameters<TaskAutomationPort["start"]>[0]> = [];
  const followups: Array<{ threadId: string; prompt: string; commandId: string }> = [];
  const merges: string[] = [];
  const syncs: string[] = [];
  const publishes: string[] = [];
  const cleanups: string[] = [];
  const states = new Map<string, "planning" | "running" | "ready" | "failed">();
  let startFailure = false;
  let followupFailure = false;
  let online = true;
  let projectCwd = "/repo/one";
  let failCompletionWrite = false;
  const created: Array<{ id: string; name: string; cwd: string }> = [];
  const classifyCalls: Array<{ title: string; description: string; hasImages: boolean }> = [];
  let classifyImpl: TaskRequirementClassifier | undefined;
  const store = new TaskStore(join(dir, "tasks", "board.json"));
  const automation: TaskAutomationPort = {
    async projects() {
      if (!online) throw new Error("T3 offline");
      return [{ id: "one", name: "One", cwd: projectCwd }, { id: "two", name: "Two", cwd: "/repo/two" }, ...created];
    },
    async createProject(input) {
      const project = { id: `new-${created.length + 1}`, name: input.name, cwd: input.cwd ?? `/t3/${input.name}` };
      created.push(project);
      return project;
    },
    async start(input) {
      starts.push(input);
      if (startFailure) throw new Error("dispatch uncertain");
      const threadId = `thread-${input.requestId}`;
      states.set(threadId, input.plan ? "planning" : "running");
      return { threadId, threadUrl: `http://127.0.0.1:3773/env/${threadId}` };
    },
    async inspect(threadId) { return { state: states.get(threadId) ?? "running", summary: "验证结果" }; },
    async followup(threadId, prompt, commandId) {
      followups.push({ threadId, prompt, commandId });
      if (followupFailure) throw new Error("feedback uncertain");
      states.set(threadId, "running");
    },
  };
  const git: TaskGitPort = {
    async prepare(_project, taskId) { return { branch: `task/${taskId}`, worktreePath: `/tasks/${taskId}`, baseSha: BASE }; },
    async isMerged() { return false; },
    async review() { return { headSha: SHA, baseSha: BASE, stat: "1 file", diff: "+change", truncated: false }; },
    async merge(_project, taskRun, approvedSha) {
      expect(taskRun.reviewSha).toBe(approvedSha);
      merges.push(approvedSha);
    },
    async syncDevelop() { syncs.push("merged"); return "merged"; },
    async publish(_project, run) { publishes.push(run.branch); return "pushed"; },
    async cleanup(_project, run) { cleanups.push(run.branch); },
  };
  const options = {
    dataDir: dir, automation, git, homeDir: "/Users/hong",
    id: () => `task-${++counter}`,
    now: () => new Date("2026-11-16T00:00:00Z"),
    classifyTask: ((input) => {
      if (!classifyImpl) return Promise.resolve<TaskRequirementKind>("uncertain");
      classifyCalls.push({ title: input.title, description: input.description, hasImages: input.hasImages });
      return classifyImpl(input);
    }) as TaskRequirementClassifier,
    store: {
      read: () => store.read(),
      async write(state: Parameters<TaskStore["write"]>[0]) {
        if (failCompletionWrite && state.tasks.some((task) => task.status === "done")) {
          failCompletionWrite = false;
          throw new Error("fixture disk failure");
        }
        await store.write(state);
      },
    },
  };
  const service = new TaskService(options);
  const board = () => service.board();
  const ready = async () => {
    const current = (await board()).tasks.find((task) => task.status === "running")!;
    states.set(current.run!.threadId!, "ready");
    await service.tick();
    return (await board()).tasks.find((task) => task.id === current.id)!;
  };
  return {
    dir, service, starts, merges, syncs, publishes, cleanups, states, followups, board, ready, options, created, classifyCalls,
    setStartFailure(value: boolean) { startFailure = value; },
    setFollowupFailure(value: boolean) { followupFailure = value; },
    setOnline(value: boolean) { online = value; },
    setProjectCwd(value: string) { projectCwd = value; },
    failNextCompletionWrite() { failCompletionWrite = true; },
    setClassifier(fn: TaskRequirementClassifier | undefined) { classifyImpl = fn; },
  };
}

async function enable(service: TaskService, projectId = "one") {
  await service.action({ action: "project", projectId, enabled: true });
  await service.tick();
}

function mergeAction(target: DevelopmentTask, source: DevelopmentTask) {
  return { action: "merge" as const, id: target.id, updatedAt: target.updatedAt, sourceId: source.id, sourceUpdatedAt: source.updatedAt };
}

describe("TODO deletion and consolidation", () => {
  test("merges into the chosen task, retains projects and files across restart, and rejects stale deletion", () => fixture(async (f) => {
    const target = (await f.service.create({ title: "Keep", description: "First", projectId: "one", priority: 3 }, [new File(["A"], "one.txt")])).tasks[0]!;
    const source = (await f.service.create({ title: "Related", description: "Second", projectId: "two", relatedProjectIds: ["one"], priority: 0 }, [new File(["B"], "two.txt")])).tasks[1]!;
    const merged = await f.service.action(mergeAction(target, source));
    expect(merged.tasks).toHaveLength(1);
    const result = merged.tasks[0]!;
    expect(result).toMatchObject({ id: target.id, title: "Keep", description: "First\n\n合并自：Related\nSecond", createdAt: target.createdAt,
      projectId: "one", relatedProjectIds: ["two"], priority: 0, status: "queued", run: null, images: [...target.images!, ...source.images!] });
    await expect(f.service.action({ action: "delete", id: target.id, updatedAt: target.updatedAt })).rejects.toMatchObject({ status: 409 });
    await expect(f.service.action(mergeAction(result, source))).rejects.toMatchObject({ status: 404 });
    const restarted = new TaskService(f.options);
    try {
      expect((await restarted.board()).tasks).toEqual([result]);
      const imageId = source.images![0]!.id;
      expect((await restarted.image(target.id, imageId)).bytes).toEqual(new Uint8Array([66]));
      await expect(restarted.image(source.id, imageId)).rejects.toMatchObject({ status: 404 });
      f.setOnline(false);
      expect((await restarted.action({ action: "delete", id: target.id, updatedAt: result.updatedAt })).tasks).toEqual([]);
      expect((await f.options.store.read()).tasks).toEqual([]);
      for (const image of result.images!) await expect(readFile(join(f.dir, "tasks", "images", image.id))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await restarted.stop(); }
    expect(f.starts).toEqual([]);
    expect(f.cleanups).toEqual([]);
  }));

  test("collapses duplicate text without losing a DingTalk source or its planning boundary", () => fixture(async (f) => {
    const target = (await f.service.create({ title: "Same", description: "Details", projectId: "one" })).tasks[0]!;
    const source = (await f.service.create({ title: "Same", description: "Details" })).tasks[1]!;
    await f.service.stop();
    const saved = await f.options.store.read();
    const meeting = { taskUuid: "meeting-1", title: "Meeting" };
    saved.tasks[1]!.dingtalk = meeting;
    await f.options.store.write(saved);
    const service = new TaskService(f.options);
    try {
      const board = await service.action(mergeAction(target, source));
      expect(board.tasks[0]).toMatchObject({ title: "Same", description: "Details", dingtalk: meeting });
      await enable(service);
      expect(f.starts[0]?.plan).toBe(true);
      expect(f.starts[0]?.prompt).toContain("meeting-1");
    } finally { await service.stop(); }
  }));

  test("rejects self, stale source, overflow and active tasks without removing either record", () => fixture(async (f) => {
    const target = (await f.service.create({ title: "First", description: "x".repeat(20_000) })).tasks[0]!;
    const source = (await f.service.create({ title: "Second", projectId: "one" })).tasks[1]!;
    await expect(f.service.action(mergeAction(target, target))).rejects.toThrow("自身");
    await expect(f.service.action(mergeAction(target, source))).rejects.toThrow("精简");
    const files = Array.from({ length: 4 }, (_, index) => new File(["text"], `${index}.txt`));
    const edited = (await f.service.update({ id: source.id, title: "Changed" }, files)).tasks[1]!;
    await expect(f.service.action(mergeAction(target, source))).rejects.toThrow("已变化");
    const first = (await f.service.update({ id: target.id, description: "" }, [files[0]!])).tasks[0]!;
    await expect(f.service.action(mergeAction(first, edited))).rejects.toThrow("附件");
    const active = (await f.service.action({ action: "start", id: edited.id })).tasks[1]!;
    await expect(f.service.action(mergeAction(first, active))).rejects.toThrow("待处理");
    await expect(f.service.action(mergeAction(active, first))).rejects.toThrow("待处理");
    const completed = (await f.service.action({ action: "complete", id: edited.id })).tasks[1]!;
    expect((await f.options.store.read()).tasks).toEqual([first, completed]);
  }));

  test("deletes running and pending-cleanup tasks without stopping T3 or touching the worktree", () => fixture(async (f) => {
    const running = (await f.service.create({ title: "Running", projectId: "one" }, [new File(["A"], "a.txt")])).tasks[0]!;
    const finishing = (await f.service.create({ title: "Finishing", projectId: "one" })).tasks[1]!;
    const started = (await f.service.action({ action: "start", id: running.id })).tasks[0]!;
    expect(["preparing", "planning", "running"]).toContain(started.status);
    expect(deleteLeavesWorkspace(started)).toBe(true);
    await f.service.action({ action: "start", id: finishing.id });
    const pending = (await f.service.action({ action: "complete", id: finishing.id })).tasks[1]!;
    expect(pending.pendingCleanupProjectIds).toEqual(["one"]);
    expect((await f.service.action({ action: "delete", id: started.id, updatedAt: started.updatedAt })).tasks.map((task) => task.id)).toEqual([finishing.id]);
    expect((await f.service.action({ action: "delete", id: pending.id, updatedAt: pending.updatedAt })).tasks).toEqual([]);
    await f.service.tick();
    expect((await f.options.store.read()).tasks).toEqual([]);
    const restarted = new TaskService(f.options);
    try {
      await restarted.tick();
      expect((await restarted.board()).tasks).toEqual([]);
    } finally { await restarted.stop(); }
    await expect(readFile(join(f.dir, "tasks", "images", started.images![0]!.id))).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.starts).toHaveLength(2);
    expect(f.cleanups).toEqual([]);
  }));

  test("failed writes leave both tasks and attachments intact", () => fixture(async (f) => {
    const target = (await f.service.create({ title: "Keep" })).tasks[0]!;
    const source = (await f.service.create({ title: "Also keep" }, [new File(["note"], "note.txt")])).tasks[1]!;
    await f.board();
    f.options.store.write = async () => { throw new Error("disk full"); };
    await expect(f.service.action(mergeAction(target, source))).rejects.toThrow("保存失败");
    await expect(f.service.action({ action: "delete", id: source.id, updatedAt: source.updatedAt })).rejects.toThrow("保存失败");
    expect((await f.board()).tasks).toEqual([target, source]);
    expect((await f.service.image(source.id, source.images![0]!.id)).sizeBytes).toBe(4);
  }));
});

describe("T3 TODO parallel queue", () => {
  test("P0 first, FIFO tie, unassigned TODO never starts", () => fixture(async (f) => {
    await f.service.create({ title: "unassigned", priority: 0 });
    await f.service.create({ title: "low", projectId: "one", priority: 3 });
    await f.service.create({ title: "first high", projectId: "one", priority: 0 });
    await f.service.create({ title: "second high", projectId: "one", priority: 0 });
    await f.service.create({ title: "middle", projectId: "one", priority: 2 });
    expect(f.starts).toHaveLength(0);
    expect(PROJECT_PARALLEL_LIMIT).toBe(3);
    await enable(f.service);
    expect(f.starts.map((item) => item.title)).toEqual(["first high", "second high", "middle"]);
    await f.service.tick();
    expect(f.starts).toHaveLength(3);
    expect((await f.board()).tasks.map((task) => task.status)).toEqual(["queued", "queued", "running", "running", "running"]);
  }));

  test("manual start picks the clicked TODO in a paused project; planning occupies a parallel slot", () => fixture(async (f) => {
    const first = (await f.service.create({ title: "automatic priority", projectId: "one", priority: 0 })).tasks[0]!;
    const selected = (await f.service.create({ title: "user selected", description: "验收说明", projectId: "one", priority: 3 })).tasks[1]!;
    const started = await f.service.action({ action: "start", id: selected.id });
    expect(started.projects.find((item) => item.id === "one")?.enabled).toBe(false);
    expect(started.tasks[1]).toMatchObject({ status: "planning", run: { worktreePath: `/tasks/${selected.id}`, threadUrl: expect.stringContaining("http://127.0.0.1") } });
    expect(f.starts[0]).toMatchObject({ projectId: "one", title: selected.title, cwd: `/tasks/${selected.id}`, plan: true });
    expect(f.starts[0]?.prompt).toContain("验收说明");
    expect(f.starts[0]?.prompt).toContain("明确确认需求和计划");
    await expect(f.service.action({ action: "start", id: selected.id })).rejects.toThrow("只有待处理");
    await enable(f.service);
    expect(f.starts.map((item) => item.title)).toEqual(["user selected", "automatic priority"]);
    expect((await f.board()).tasks.map((task) => task.status)).toEqual(["running", "planning"]);
  }));

  test("unassigned manual start persists its home directory and never uses Git", () => fixture(async (f) => {
    f.options.git.prepare = async () => { throw new Error("unexpected git prepare"); };
    f.options.git.review = async () => { throw new Error("unexpected git review"); };
    const queued = (await f.service.create({ title: "文档梳理" })).tasks[0]!;
    f.setStartFailure(true);
    const failed = (await f.service.action({ action: "start", id: queued.id })).tasks[0]!;
    expect(failed.status).toBe("failed");
    const first = f.starts[0]!;
    expect(first).toMatchObject({ projectId: null, branch: null, cwd: "/Users/hong", plan: true });
    f.setStartFailure(false);
    await f.service.action({ action: "retry", id: queued.id });
    await f.service.tick();
    expect(f.starts[1]?.requestId).toBe(first.requestId);
    const planning = (await f.board()).tasks[0]!;
    expect(planning).toMatchObject({ projectId: null, status: "planning", run: { branch: null, worktreePath: null, projectCwd: "/Users/hong" } });
    await expect(f.service.action({ action: "approve", id: queued.id, reviewSha: SHA })).rejects.toThrow("不参与代码核对和合并");
    f.states.set(planning.run!.threadId!, "ready");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "done", run: { summary: "验证结果", reviewSha: null } });
    expect(f.merges).toHaveLength(0);
  }));

  test("a TODO can register a new T3 project; a folder already in T3 is reused instead", () => fixture(async (f) => {
    let board = await f.service.create({ title: "new repo", newProject: { name: "Fresh" } });
    expect(f.created).toEqual([{ id: "new-1", name: "Fresh", cwd: "/t3/Fresh" }]);
    expect(board.tasks[0]?.projectId).toBe("new-1");
    expect(board.projects.find((item) => item.id === "new-1")?.enabled).toBe(false);
    board = await f.service.create({ title: "existing folder", newProject: { name: "whatever", cwd: "/repo/two/" } });
    expect(f.created).toHaveLength(1);
    expect(board.tasks[1]?.projectId).toBe("two");
    board = await f.service.update({ id: board.tasks[1]!.id, newProject: { name: "Legal", cwd: "/repo/legal" } });
    expect(board.tasks[1]?.projectId).toBe("new-2");
    await expect(f.service.create({ title: "both", projectId: "one", newProject: { name: "X" } })).rejects.toThrow("二选一");
    f.setOnline(false);
    await expect(f.service.create({ title: "offline", newProject: { name: "Y" } })).rejects.toThrow("T3 offline");
    expect(f.created).toHaveLength(2);
  }));

  test("same-millisecond tasks retain arrival order even when UUID order differs", () => fixture(async (f) => {
    f.options.id = () => "z-first";
    await f.service.create({ title: "first", projectId: "one" });
    f.options.id = () => "a-second";
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    expect(f.starts[0]?.title).toBe("first");
  }));

  test("manual completion persists offline and defers cleanup until the T3 thread is idle", () => fixture(async (f) => {
    const task = (await f.service.create({ title: "manual completion", projectId: "one" })).tasks[0]!;
    const started = (await f.service.action({ action: "start", id: task.id })).tasks[0]!;
    f.states.set(started.run!.threadId!, "failed");
    await f.service.tick();
    const failed = (await f.board()).tasks[0]!;
    expect(failed.status).toBe("failed");
    const { projects, inspect } = f.options.automation;
    let externalCalls = 0;
    const unavailable = async (): Promise<never> => { externalCalls += 1; throw new Error("offline"); };
    f.options.automation.projects = unavailable;
    f.options.automation.inspect = unavailable;
    f.options.git.isMerged = unavailable;
    f.options.git.review = unavailable;
    f.options.git.merge = unavailable;
    const completed = (await f.service.action({ action: "complete", id: task.id })).tasks[0]!;
    expect(completed).toMatchObject({ status: "done", completedManually: true, pendingCleanupProjectIds: ["one"], error: null });
    expect(completed.run).toEqual({ ...failed.run!, error: null });
    expect((await f.options.store.read()).tasks[0]).toEqual(completed);
    expect(externalCalls).toBe(0);
    expect(f.cleanups).toHaveLength(0);
    f.options.automation.projects = projects;
    f.options.automation.inspect = inspect;
    let now = f.options.now().getTime();
    f.options.now = () => new Date(now);
    f.states.set(started.run!.threadId!, "running");
    await f.service.tick();
    expect(f.cleanups).toHaveLength(0);
    f.states.set(started.run!.threadId!, "ready");
    now += 60_000;
    await f.service.tick();
    expect(f.cleanups).toEqual([`task/${task.id}`]);
    expect((await f.options.store.read()).tasks[0]?.pendingCleanupProjectIds).toBeUndefined();
    now += 60_000;
    await f.service.tick();
    expect(f.cleanups).toHaveLength(1);
    expect(f.publishes).toHaveLength(0);
    expect(externalCalls).toBe(0);
    expect(f.starts).toHaveLength(1);
    expect(f.followups).toHaveLength(0);
  }));

  test("manual completion without a task worktree never queues Git cleanup", () => fixture(async (f) => {
    const queued = (await f.service.create({ title: "queued", projectId: "one" })).tasks[0]!;
    await f.service.action({ action: "complete", id: queued.id });
    const standalone = (await f.service.create({ title: "standalone" })).tasks[1]!;
    await f.service.action({ action: "start", id: standalone.id });
    const board = await f.service.action({ action: "complete", id: standalone.id });
    expect(board.tasks.every((task) => task.status === "done" && !task.pendingCleanupProjectIds)).toBe(true);
    await f.service.tick();
    expect(f.cleanups).toHaveLength(0);
  }));

  test("unknown dispatch outcome never authorizes deleting a worktree", () => fixture(async (f) => {
    const { id } = (await f.service.create({ title: "uncertain", projectId: "one" })).tasks[0]!;
    f.setStartFailure(true);
    await f.service.action({ action: "start", id });
    await f.service.action({ action: "complete", id });
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "done", pendingCleanupProjectIds: ["one"], error: expect.stringContaining("无法确认 T3 会话") });
    expect(f.starts).toHaveLength(1);
    expect(f.cleanups).toHaveLength(0);
  }));

  test("approved merge keeps the original TODO, its attachment and its T3 result", () => fixture(async (f) => {
    const screenshot = Buffer.from("89504e470d0a1a0a", "hex");
    const created = (await f.service.create({ title: "first", description: "验收说明", projectId: "one", priority: 1 }, [
      new File([screenshot], "screenshot.png", { type: "image/png" }),
    ])).tasks[0]!;
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const review = await f.ready();
    expect(review.status).toBe("review");
    await f.service.tick();
    expect(f.merges).toHaveLength(0);
    expect(f.starts).toHaveLength(2);
    await expect(f.service.action({ action: "approve", id: review.id, reviewSha: BASE })).rejects.toThrow("核对版本已变化");
    expect(f.merges).toHaveLength(0);
    const detail = await f.service.review(review.id);
    const approved = await f.service.action({ action: "approve", id: review.id, reviewSha: detail.headSha });
    const completed = approved.tasks.find((item) => item.id === created.id);
    expect(completed).toEqual({ ...created, status: "done", error: null, run: { ...detail.task.run!, merged: true } });
    expect((await f.options.store.read()).tasks[0]).toEqual(completed);
    const attachment = await f.service.image(created.id, created.images![0]!.id);
    expect(Buffer.from(attachment.bytes)).toEqual(screenshot);
    expect(f.publishes).toEqual([`task/${review.id}`]);
    expect(f.cleanups).toEqual([`task/${review.id}`]);
    await f.service.tick();
    expect(f.merges).toEqual([SHA]);
    expect(f.starts.map((item) => item.title)).toEqual(["first", "second"]);
  }));

  test("refreshes the old worktree error and clears the counts when T3 resumes", () => fixture(async (f) => {
    const legacyError = "任务工作树有未提交或未跟踪的内容，请在 T3 中提交后重新检查";
    const counts = { uncommitted: 0, untracked: 1 };
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    f.options.git.review = async () => { throw new Error(legacyError); };
    const task = await f.ready();
    expect(task).toMatchObject({ status: "failed", error: legacyError });
    expect(task.worktreeBlock).toBeUndefined();

    f.options.git.review = async () => { throw new TaskDirtyWorktreeError(counts); };
    await f.service.tick();
    expect((await f.options.store.read()).tasks[0]).toMatchObject({ status: "failed", worktreeBlock: counts });
    expect(f.starts).toHaveLength(2);

    f.states.set(task.run!.threadId!, "running");
    await f.service.tick();
    const running = (await f.board()).tasks[0]!;
    expect(running).toMatchObject({ status: "running", error: null, run: { error: null } });
    expect(running.worktreeBlock).toBeUndefined();
  }));

  test("a dirty worktree is rechecked automatically and enters review once cleaned", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const review = f.options.git.review;
    const counts = { uncommitted: 0, untracked: 1 };
    f.options.git.review = async () => { throw new TaskDirtyWorktreeError(counts); };
    const blocked = await f.ready();
    expect(blocked).toMatchObject({ status: "failed", worktreeBlock: counts });

    // 现场没变时不重复写盘。
    const write = f.options.store.write;
    let writes = 0;
    f.options.store.write = async (state) => { writes += 1; await write(state); };
    await f.service.tick();
    expect(writes).toBe(0);

    const fewer = { uncommitted: 1, untracked: 0 };
    f.options.git.review = async () => { throw new TaskDirtyWorktreeError(fewer); };
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "failed", worktreeBlock: fewer });

    f.options.git.review = review;
    await f.service.tick();
    const task = (await f.board()).tasks[0]!;
    expect(task).toMatchObject({ status: "review", error: null, run: { error: null, reviewSha: SHA } });
    expect(task.worktreeBlock).toBeUndefined();
  }));

  test("asks the original T3 thread to commit a dirty worktree and re-enters review once it does", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const review = f.options.git.review;
    const block = { uncommitted: 2, untracked: 1, files: ["a.ts", "b.ts", "new.ts"] };
    f.options.git.review = async () => { throw new TaskDirtyWorktreeError(block); };
    const blocked = await f.ready();
    expect(blocked).toMatchObject({ status: "failed", worktreeBlock: block });

    // 文件变了、数量没变，也要更新卡片上的清单。
    const renamed = { ...block, files: ["a.ts", "c.ts", "new.ts"] };
    f.options.git.review = async () => { throw new TaskDirtyWorktreeError(renamed); };
    await f.service.tick();
    expect((await f.board()).tasks[0]!.worktreeBlock).toEqual(renamed);

    // 用户已在 T3 里让它继续时不插话。
    f.states.set(blocked.run!.threadId!, "running");
    await expect(f.service.action({ action: "commit", id: blocked.id })).rejects.toThrow("正在处理");
    expect(f.followups).toHaveLength(0);
    f.states.set(blocked.run!.threadId!, "ready");

    await f.service.action({ action: "commit", id: blocked.id });
    expect(f.followups).toHaveLength(1);
    expect(f.followups[0]).toMatchObject({ threadId: blocked.run!.threadId! });
    expect(f.followups[0]!.prompt).toContain("2 个有未提交改动的文件和 1 个未跟踪文件");
    expect(f.followups[0]!.prompt).toContain("a.ts、c.ts、new.ts");
    expect(f.followups[0]!.prompt).toContain("先不要提交");
    expect(f.followups[0]!.prompt).toContain("保留原样，不要撤销或删除");
    expect(f.followups[0]!.prompt).toContain("提交请求时间：");
    const running = (await f.board()).tasks[0]!;
    expect(running).toMatchObject({ status: "running", error: null, run: { error: null } });
    expect(running.worktreeBlock).toBeUndefined();
    await expect(f.service.action({ action: "commit", id: blocked.id })).rejects.toThrow("未提交内容");

    f.options.git.review = review;
    f.states.set(blocked.run!.threadId!, "ready");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "review", run: { reviewSha: SHA } });
  }));

  test("only dirty-worktree failures can be handed to T3 for committing", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    f.options.git.review = async () => { throw new Error("boom"); };
    const failed = await f.ready();
    expect(failed).toMatchObject({ status: "failed" });
    await expect(f.service.action({ action: "commit", id: failed.id })).rejects.toThrow("未提交内容");
    expect(f.followups).toHaveLength(0);
  }));

  test("a merge blocked by develop history leaves the task reviewable until it is fixed and reapproved", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    const merge = f.options.git.merge;
    const mergeError = "本地 develop 已退回到任务起点之前";
    f.options.git.merge = async () => { throw new TaskMergeBlockedError(mergeError); };
    const detail = await f.service.review(task.id);
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: detail.headSha })).rejects.toThrow(mergeError);
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "review", error: mergeError });
    expect((await f.service.review(task.id)).diff).toBe(detail.diff);
    expect(f.starts).toHaveLength(2);
    expect(f.merges).toHaveLength(0);
    expect(f.syncs).toHaveLength(0);

    const synced = "c".repeat(40);
    f.options.git.review = async () => ({ headSha: synced, baseSha: BASE, stat: "1 file", diff: "+change", truncated: false });
    f.options.git.merge = merge;
    expect((await f.service.review(task.id)).task).toMatchObject({ status: "review", error: null, run: { error: null } });
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: detail.headSha })).rejects.toThrow("核对版本已变化");
    await f.service.action({ action: "approve", id: task.id, reviewSha: synced });
    expect(f.merges).toEqual([synced]);
  }));

  test("rechecking a previously blocked review uses the same T3 turn", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const review = f.options.git.review;
    f.options.git.review = async () => { throw new Error("develop 已发生分歧，请先在 T3 中处理后重新核对"); };
    const blocked = await f.ready();
    expect(blocked.status).toBe("failed");
    f.options.git.review = review;
    await f.service.action({ action: "retry", id: blocked.id });
    await f.service.tick();
    expect((await f.service.review(blocked.id)).task).toMatchObject({ status: "review", error: null, run: { threadId: blocked.run?.threadId } });
    expect(f.starts).toHaveLength(1);
    expect(f.followups).toHaveLength(0);
    expect(f.merges).toHaveLength(0);
  }));

  test("a task waiting for review checks Git for an outside merge at most once a minute", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    expect(task.status).toBe("review");
    let checks = 0;
    let merged = false;
    f.options.git.isMerged = async () => { checks += 1; return merged; };
    let now = Date.parse("2026-11-16T00:00:00Z");
    f.options.now = () => new Date(now);
    await f.service.tick();
    await f.service.tick();
    await f.service.tick();
    expect(checks).toBe(1);
    merged = true;
    now += 30_000;
    await f.service.tick();
    expect(checks).toBe(1);
    now += 30_000;
    await f.service.tick();
    expect(checks).toBe(2);
    expect((await f.board()).tasks.find((item) => item.id === task.id)).toMatchObject({ status: "done", run: { merged: true } });
  }));

  test("recovers a saved false failure when the task is already merged outside the board", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    f.options.git.review = async () => { throw new TaskNoCommitError(); };
    await expect(f.service.review(task.id)).rejects.toThrow("没有可核对的提交");
    expect((await f.board()).tasks[0]?.status).toBe("failed");
    await f.service.stop();

    f.options.git.isMerged = async (_project, run) => run.branch === task.run?.branch;
    const resumed = new TaskService(f.options);
    try {
      await resumed.tick();
      expect((await resumed.board()).tasks.find((item) => item.id === task.id)).toMatchObject({ status: "done", run: { merged: true } });
      expect(f.publishes).toEqual([`task/${task.id}`]);
      expect(f.cleanups).toEqual([`task/${task.id}`]);
      expect(f.merges).toHaveLength(0);
      expect(f.followups).toHaveLength(0);
      await resumed.tick();
      expect(f.starts.map((item) => item.title)).toEqual(["first", "second"]);
    } finally { await resumed.stop(); }
  }));

  test.each(["completed turn", "opened review"])("records an external merge found on %s", (stage) => fixture(async (f) => {
    const task = (await f.service.create({ title: "task", projectId: "one" })).tasks[0]!;
    await enable(f.service);
    if (stage === "opened review") await f.ready();
    f.options.git.review = async () => { throw new TaskAlreadyMergedError(); };

    if (stage === "opened review") {
      await expect(f.service.review(task.id)).rejects.toThrow("任务提交已合入本地 develop");
    } else {
      await f.ready();
    }
    expect((await f.board()).tasks).toMatchObject([{ id: task.id, status: "done", run: { merged: true, summary: "验证结果" } }]);
    expect(f.publishes).toEqual([`task/${task.id}`]);
    expect(f.cleanups).toEqual([`task/${task.id}`]);
    expect(f.merges).toHaveLength(0);
  }));

  test("pause lets current task finish but prevents next claim", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await enable(f.service);
    await f.service.action({ action: "project", projectId: "one", enabled: false });
    await f.service.create({ title: "second", projectId: "one" });
    const task = await f.ready();
    await f.service.action({ action: "approve", id: task.id, reviewSha: SHA });
    await f.service.tick();
    expect(f.merges).toHaveLength(1);
    expect(f.starts).toHaveLength(1);
  }));

  test("concurrent ticks never claim a task twice or exceed the parallel limit", () => fixture(async (f) => {
    for (const title of ["one", "two", "three", "four"]) await f.service.create({ title, projectId: "one" });
    await Promise.all([enable(f.service), f.service.tick(), f.service.tick()]);
    expect(f.starts.map((item) => item.title)).toEqual(["one", "two", "three"]);
    expect(new Set(f.starts.map((item) => item.requestId)).size).toBe(3);
    expect((await f.board()).tasks[3]?.status).toBe("queued");
    await expect(f.service.update({ id: f.starts[0]!.requestId, title: "changed" })).rejects.toThrow();
    const task = (await f.board()).tasks.find((item) => item.status === "running")!;
    await expect(f.service.update({ id: task.id, title: "changed" })).rejects.toThrow("只有待处理");
  }));

  test("different projects can advance independently", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "other", projectId: "two" });
    await enable(f.service);
    await enable(f.service, "two");
    expect(f.starts).toHaveLength(2);
  }));

  test("rejection reuses original thread and uncertain followup retries with same command ID", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    f.setFollowupFailure(true);
    await expect(f.service.action({ action: "reject", id: task.id, feedback: "补上校验" })).rejects.toThrow("feedback uncertain");
    expect((await f.board()).tasks[0]?.status).toBe("failed");
    expect(f.merges).toHaveLength(0);
    f.setFollowupFailure(false);
    await f.service.action({ action: "retry", id: task.id });
    await f.service.tick();
    expect(f.followups).toHaveLength(2);
    expect(f.followups[0]?.commandId).toBe(f.followups[1]?.commandId);
    expect(f.followups[1]?.threadId).toBe(task.run!.threadId!);
    expect(f.starts).toHaveLength(1);
    expect((await f.board()).tasks[0]?.status).toBe("running");
  }));

  test("a failed turn frees its slot and explicit retry continues the same T3 thread", () => fixture(async (f) => {
    for (const title of ["first", "second", "third", "fourth"]) await f.service.create({ title, projectId: "one" });
    await enable(f.service);
    expect(f.starts).toHaveLength(3);
    const first = (await f.board()).tasks[0]!;
    f.states.set(first.run!.threadId!, "failed");
    await f.service.tick();
    expect((await f.board()).tasks[0]?.status).toBe("failed");
    expect(f.starts.map((item) => item.title)).toEqual(["first", "second", "third", "fourth"]);
    await f.service.action({ action: "retry", id: first.id });
    await f.service.tick();
    expect(f.followups).toHaveLength(1);
    expect(f.followups[0]?.threadId).toBe(first.run!.threadId!);
    expect(f.starts).toHaveLength(4);
    await expect(f.service.create({ title: "fifth", projectId: "one" })).resolves.toBeDefined();
    await f.service.tick();
    expect(f.starts).toHaveLength(4);
  }));

  test("a dispatch that fails before T3 accepts it keeps its slot instead of failing the whole queue", () => fixture(async (f) => {
    for (const title of ["first", "second", "third", "fourth", "fifth"]) await f.service.create({ title, projectId: "one" });
    f.setStartFailure(true);
    await enable(f.service);
    await f.service.tick();
    await f.service.tick();
    await f.service.tick();
    expect(f.starts.map((item) => item.title)).toEqual(["first", "second", "third"]);
    expect((await f.board()).tasks.map((task) => task.status)).toEqual(["failed", "failed", "failed", "queued", "queued"]);
    await expect(f.service.action({ action: "start", id: (await f.board()).tasks[3]!.id })).rejects.toThrow("项目已有 3 个");
  }));

  test("approving a task whose branch is behind develop syncs develop in, then merges, pushes and completes it", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const merge = f.options.git.merge;
    f.options.git.merge = async (...args) => {
      if (f.syncs.length === 0) throw new TaskBehindDevelopError("任务分支尚未包含最新的 develop");
      return merge(...args);
    };
    const task = await f.ready();
    const synced = "c".repeat(40);
    f.options.git.review = async () => ({ headSha: synced, baseSha: SHA, stat: "1 file", diff: "+change", truncated: false });
    const board = await f.service.action({ action: "approve", id: task.id, reviewSha: SHA });
    // 同步 develop 后以合并提交为准继续快进，不再回 T3、不再要求重新核对。
    expect(f.syncs).toEqual(["merged"]);
    expect(f.followups).toHaveLength(0);
    expect(f.merges).toEqual([synced]);
    expect(f.publishes).toEqual([`task/${task.id}`]);
    expect(f.cleanups).toEqual([`task/${task.id}`]);
    expect(board.tasks.find((item) => item.id === task.id)).toMatchObject({ status: "done", run: { reviewSha: synced, merged: true } });
  }));

  test("a push failure keeps the merged task for manual handling; retry only pushes again", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    let pushFails = true;
    f.options.git.publish = async (_project, run) => {
      f.publishes.push(run.branch);
      if (pushFails) throw new Error("已合并到本地 develop，但推送到 origin 失败：non-fast-forward。请人工处理后点“重试”");
      return "pushed";
    };
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: SHA })).rejects.toThrow("推送到 origin 失败");
    expect((await f.board()).tasks[0]).toMatchObject({ status: "failed", run: { merged: true } });
    expect(f.merges).toEqual([SHA]);
    expect(f.cleanups).toHaveLength(0);
    // 轮询不会自动反复推送。
    await f.service.tick();
    await f.service.tick();
    expect(f.publishes).toHaveLength(1);
    expect((await f.board()).tasks[0]?.status).toBe("failed");

    pushFails = false;
    const board = await f.service.action({ action: "retry", id: task.id });
    expect(board.tasks).toMatchObject([{ id: task.id, status: "done", error: null, run: { merged: true, error: null } }]);
    expect(f.publishes).toHaveLength(2);
    expect(f.cleanups).toEqual([`task/${task.id}`]);
    expect(f.merges).toEqual([SHA]);
  }));

  test("a conflicting develop sync is undone and T3 is asked to merge and resolve it", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    f.options.git.merge = async () => { throw new TaskBehindDevelopError("任务分支尚未包含最新的 develop"); };
    f.options.git.syncDevelop = async () => "conflict";
    const task = await f.ready();
    f.setFollowupFailure(true);
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: SHA })).rejects.toThrow("feedback uncertain");
    expect((await f.board()).tasks[0]).toMatchObject({ status: "failed", run: { reviewSha: null } });
    f.setFollowupFailure(false);
    await f.service.action({ action: "retry", id: task.id });
    await f.service.tick();
    expect(f.followups).toHaveLength(2);
    expect(f.followups[0]?.commandId).toBe(f.followups[1]?.commandId);
    expect(f.followups[1]?.prompt).toContain("git merge develop");
    expect(f.followups[1]?.prompt).toContain("不要 rebase");
    expect((await f.board()).tasks[0]?.status).toBe("running");
    expect(f.merges).toHaveLength(0);
  }));

  test("develop moving again during sync keeps the task reviewable", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    f.options.git.merge = async () => { throw new TaskBehindDevelopError("任务分支尚未包含最新的 develop"); };
    f.options.git.syncDevelop = async () => "current";
    const task = await f.ready();
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: SHA })).rejects.toThrow("刚刚发生变化");
    expect((await f.board()).tasks[0]).toMatchObject({ status: "review" });
    expect(f.followups).toHaveLength(0);
  }));

  test("turn ends without a commit: waits as requirement confirmation instead of failing", () => fixture(async (f) => {
    await f.service.create({ title: "ask first", projectId: "one" });
    await enable(f.service);
    const task = (await f.board()).tasks[0]!;
    const review = f.options.git.review;
    f.options.git.review = async () => { throw new TaskNoCommitError(); };
    f.states.set(task.run!.threadId!, "ready");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "planning" });
    f.options.git.review = review;
    await f.service.tick();
    expect((await f.board()).tasks[0]?.status).toBe("review");
  }));

  test("a failed TODO returns to work by itself once its T3 thread runs again", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const first = (await f.board()).tasks[0]!;
    f.options.git.review = async () => { throw new Error("develop 已发生分歧"); };
    f.states.set(first.run!.threadId!, "ready");
    await f.service.tick();
    expect((await f.board()).tasks[0]?.status).toBe("failed");
    await f.service.tick();
    expect((await f.board()).tasks[0]?.status).toBe("failed");
    f.states.set(first.run!.threadId!, "running");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "running", error: null });
    expect(f.starts).toHaveLength(2);
    expect(f.followups).toHaveLength(0);
  }));

  test("a TODO waiting for review goes back to work when the user continues in T3", () => fixture(async (f) => {
    await f.service.create({ title: "first", projectId: "one" });
    await f.service.create({ title: "second", projectId: "one" });
    await enable(f.service);
    const reviewed = await f.ready();
    expect(reviewed).toMatchObject({ status: "review", run: { reviewSha: SHA } });
    await f.service.tick();
    expect((await f.board()).tasks[0]?.status).toBe("review");
    f.states.set(reviewed.run!.threadId!, "running");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "running", run: { reviewSha: null } });
    expect(f.starts).toHaveLength(2);
    await expect(f.service.action({ action: "approve", id: reviewed.id, reviewSha: SHA })).rejects.toThrow();
    f.states.set(reviewed.run!.threadId!, "ready");
    await f.service.tick();
    expect((await f.board()).tasks[0]).toMatchObject({ status: "review", run: { reviewSha: SHA } });
  }));

  test("uncertain initial dispatch persists and retries same thread", () => fixture(async (f) => {
    f.setStartFailure(true);
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const task = (await f.board()).tasks[0]!;
    expect(task.status).toBe("failed");
    expect(task.run?.requestId).toBe(f.starts[0]?.requestId);
    expect(task.run?.threadId).toBeNull();
    f.setStartFailure(false);
    await f.service.action({ action: "retry", id: task.id });
    await f.service.tick();
    expect(f.starts).toHaveLength(2);
    expect(f.starts[0]?.requestId).toBe(f.starts[1]?.requestId);
    expect((await f.board()).tasks[0]?.run?.threadId).toBe(`thread-${f.starts[0]?.requestId}`);
  }));

  test("daemon restart resumes monitoring without duplicate dispatch", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    await f.service.stop();
    const resumed = new TaskService(f.options);
    try {
      await resumed.tick();
      expect(f.starts).toHaveLength(1);
      f.states.set(`thread-${f.starts[0]!.requestId}`, "ready");
      await resumed.tick();
      expect((await resumed.board()).tasks[0]?.status).toBe("review");
      expect(f.merges).toHaveLength(0);
    } finally { await resumed.stop(); }
  }));

  test("T3 offline preserves queue and performs no repository operation", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    f.setOnline(false);
    await f.service.tick();
    const board = await f.board();
    expect(board.connectionError).toBe("T3 offline");
    expect(board.tasks[0]?.status).toBe("queued");
    expect(f.starts).toHaveLength(0);
  }));

  test("pausing offline persists locally and prevents a later claim", () => fixture(async (f) => {
    await enable(f.service);
    f.setOnline(false);
    await f.service.action({ action: "project", projectId: "one", enabled: false });
    f.setOnline(true);
    await f.service.create({ title: "must stay queued", projectId: "one" });
    await f.service.tick();
    expect(f.starts).toHaveLength(0);
    expect((await f.board()).projects[0]?.enabled).toBe(false);
  }));

  test("a changed T3 project directory disables automatic claiming", () => fixture(async (f) => {
    await enable(f.service);
    f.setProjectCwd("/repo/another");
    await f.service.create({ title: "must not start in another repository", projectId: "one" });
    await f.service.tick();
    expect(f.starts).toHaveLength(0);
    expect((await f.board()).projects[0]?.enabled).toBe(false);
  }));

  test.each(["approved", "external"])("a failed completion write after an %s merge resumes without the branch or T3 thread", (source) => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const task = (await f.board()).tasks[0]!;
    f.failNextCompletionWrite();
    if (source === "approved") {
      await f.ready();
      await expect(f.service.action({ action: "approve", id: task.id, reviewSha: SHA })).rejects.toThrow("状态保存失败");
    } else {
      f.options.git.review = async () => { throw new TaskAlreadyMergedError(); };
      await expect(f.ready()).rejects.toThrow("状态保存失败");
    }
    expect(f.merges).toEqual(source === "approved" ? [SHA] : []);
    expect((await f.board()).tasks[0]?.status).toBe("merging");
    expect((await f.board()).tasks[0]?.run).toMatchObject({ reviewSha: source === "approved" ? SHA : null, merged: true });
    await expect(f.service.action({ action: "complete", id: task.id })).rejects.toThrow("合并中");
    const merging = (await f.board()).tasks[0]!;
    await expect(f.service.action({ action: "delete", id: merging.id, updatedAt: merging.updatedAt })).rejects.toThrow("合并中");
    f.options.automation.inspect = async () => { throw new Error("T3 thread unavailable"); };
    await f.service.tick();
    expect((await f.options.store.read()).tasks).toMatchObject([{ id: task.id, status: "done", run: { merged: true } }]);
    expect(f.merges).toEqual(source === "approved" ? [SHA] : []);
    expect(f.starts).toHaveLength(1);
  }));

  test("shutdown refuses late approvals before they can reach T3 or Git", () => fixture(async (f) => {
    await f.service.create({ title: "task", projectId: "one" });
    await enable(f.service);
    const task = await f.ready();
    await f.service.stop();
    await expect(f.service.action({ action: "approve", id: task.id, reviewSha: SHA })).rejects.toThrow("正在退出");
    expect(f.merges).toHaveLength(0);
  }));

  test("corrupt queue file fails closed and is not replaced", () => fixture(async (f) => {
    await f.service.stop();
    await writeFile(join(f.dir, "tasks", "board.json"), "invalid json").catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(f.dir, "tasks"), { recursive: true });
      await writeFile(join(f.dir, "tasks", "board.json"), "invalid json");
    });
    const resumed = new TaskService(f.options);
    try {
      await expect(resumed.board()).rejects.toThrow();
      expect(await readFile(join(f.dir, "tasks", "board.json"), "utf8")).toBe("invalid json");
    } finally { await resumed.stop(); }
  }));

  test("manual start classifies once, persists requirementKind for retry, skips grill-me for other, and never classifies automatic claims", () => fixture(async (f) => {
    let nextKind: TaskRequirementKind = "requirement";
    f.setClassifier(async () => nextKind);

    const reqTask = (await f.service.create({ title: "新增导出", description: "支持导出 CSV", projectId: "one" })).tasks[0]!;
    f.setStartFailure(true);
    await f.service.action({ action: "start", id: reqTask.id });
    expect(f.classifyCalls).toHaveLength(1);
    expect((await f.board()).tasks[0]?.run?.requirementKind).toBe("requirement");

    f.setStartFailure(false);
    nextKind = "other";
    await f.service.action({ action: "retry", id: reqTask.id });
    await f.service.tick();
    expect(f.classifyCalls).toHaveLength(1);
    expect(f.starts[1]?.requirementKind).toBe("requirement");
    expect(f.starts[1]?.prompt).toContain("已判定为需求型 TODO");

    const bugTask = (await f.service.create({ title: "修复乱码", description: "仅修复字符编码", projectId: "one" })).tasks[1]!;
    await f.service.action({ action: "start", id: bugTask.id });
    expect(f.classifyCalls).toHaveLength(2);
    expect(f.starts[2]?.requirementKind).toBe("other");
    expect(f.starts[2]?.prompt).not.toContain("grill-me");

    const thrownTask = (await f.service.create({ title: "未明任务", projectId: "one" })).tasks[2]!;
    f.setClassifier(async () => { throw new Error("llm down"); });
    await f.service.action({ action: "start", id: thrownTask.id });
    expect(f.starts[3]?.requirementKind).toBe("uncertain");
    expect(f.starts[3]?.prompt).toContain("判断任务类型");

    // 自动领取不调用前置分类
    const autoTask = (await f.service.create({ title: "自动任务", projectId: "one" })).tasks[3]!;
    await enable(f.service, "one");
    const autoStart = f.starts.find((s) => s.title === autoTask.title);
    expect(autoStart?.requirementKind).toBeUndefined();
    expect(f.classifyCalls).toHaveLength(3);
  }));

  test("supports general file attachments alongside images and passes both to T3", () => fixture(async (f) => {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const specText = "# 需求文档\n支持任意文件上传\n";
    const created = (await f.service.create({ title: "带文件附件的 TODO", projectId: "one" }, [
      new File([png], "ui.png", { type: "image/png" }),
      new File([specText], "spec.md", { type: "text/markdown" }),
    ])).tasks[0]!;
    expect(created.images).toHaveLength(2);
    expect(created.images![0]).toMatchObject({ name: "ui.png", mimeType: "image/png", kind: "image" });
    expect(created.images![1]).toMatchObject({ name: "spec.md", mimeType: "text/markdown", kind: "file" });

    const readSpec = await f.service.image(created.id, created.images![1]!.id);
    expect(Buffer.from(readSpec.bytes).toString("utf8")).toBe(specText);

    await f.service.action({ action: "start", id: created.id });
    expect(f.starts).toHaveLength(1);
    expect(f.starts[0]?.images).toHaveLength(2);
    expect(f.starts[0]?.images?.[1]?.kind).toBe("file");
  }));
});
