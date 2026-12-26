import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  T3Automation,
  formatTaskLaunchMessage,
  hasLaunchReference,
  resolveProviderGrillMeTrigger,
  resolveProviderRuntimeMode,
} from "../../src/deck/t3/automation.js";
import { fakeT3, fakeThread, type FakeProject, type FakeProviderCapability, type FakeThread } from "./t3-mcp-fake.js";

const baseUrl = "http://127.0.0.1:3773/";
const selection = { instanceId: "codex", model: "configured-model" };
const project: FakeProject = { id: "project-1", title: "Project", workspaceRoot: "/repo", defaultModelSelection: null };
const startInput = { projectId: project.id, title: "Implement", prompt: "Do the task", cwd: "/worktrees/new", branch: "todo/new", requestId: "req-1" };

function harness(input: { projects?: FakeProject[]; threads?: FakeThread[]; providers?: FakeProviderCapability[] } = {}) {
  const t3 = fakeT3({ projects: input.projects ?? [project], threads: input.threads ?? [], ...(input.providers ? { providers: input.providers } : {}) });
  const client = new T3Automation({ getUrl: async () => baseUrl, getToken: async () => t3.token, fetch: t3.fetch });
  const launches = () => t3.calls.filter((call) => call.name === "t3_thread_launch");
  const sends = () => t3.calls.filter((call) => call.name === "t3_thread_send");
  return { client, t3, launches, sends };
}

describe("T3 TODO automation MCP adapter", () => {
  test("only reads or interrupts the mission's own turn", async () => {
    const expected = createHash("sha256").update("Do it").digest("hex");
    const { client } = harness({ threads: [fakeThread()] });
    expect(await client.missionState("task-thread", undefined, expected)).toEqual({
      state: "completed", summary: "Implemented and tested.",
    });
    const next = fakeThread({ status: "running", activeRunId: "run-2", latestRunId: "run-2" });
    next.items.push({ type: "user_message", text: "New request", runId: "run-2" });
    const changed = harness({ threads: [next] });
    await expect(changed.client.missionState("task-thread", undefined, expected)).rejects.toThrow("其他轮次");
    await expect(changed.client.missionState("task-thread", "run-2", expected)).rejects.toThrow("其他轮次");
    expect(changed.t3.calls.some(c => c.name === "t3_thread_interrupt")).toBe(false);
    const active = harness({ threads: [fakeThread({ status: "running", activeRunId: "run-1", pendingRequestCount: 1 })] });
    expect(await active.client.missionState("task-thread", undefined, expected)).toMatchObject({ state: "waiting", runId: "run-1" });
    await expect(active.client.missionState("task-thread", "run-0", expected)).rejects.toThrow("轮次已变化");
    expect(await active.client.missionState("task-thread", "run-1", expected)).toMatchObject({ state: "stopping" });
    expect(await active.client.missionState("task-thread", undefined, expected)).toMatchObject({ state: "stopped" });
    expect(active.t3.calls.filter(c => c.name === "t3_thread_interrupt")).toHaveLength(1);
  });

  test("long mission runs and repeated instructions stay bound to the right run", async () => {
    const expected = createHash("sha256").update("Do it").digest("hex");
    const thread = fakeThread();
    for (let i = 0; i < 160; i++) thread.items.push({ type: "assistant_message", text: "progress " + i, runId: "run-1" });
    const { client, sends } = harness({ threads: [thread] });
    expect(await client.missionState("task-thread", undefined, expected)).toMatchObject({ state: "completed", summary: "progress 159" });
    const run = await client.missionFollowup("task-thread", "Do it", "again");
    expect(sends()).toHaveLength(1);
    await expect(client.missionState("task-thread", undefined, expected, "run-1")).rejects.toThrow("其他轮次");
    await expect(client.missionState("task-thread", undefined, expected)).rejects.toThrow("其他轮次");
    expect(await client.missionState("task-thread", undefined, expected, run)).toMatchObject({ state: "running", runId: run });
  });

  test("mission links use the T3 session link instead of a URL on the target's localhost", async () => {
    const { client } = harness({ projects: [{ ...project, defaultModelSelection: selection }] });
    const started = await client.launchThread({ projectId: project.id, title: "Launch", prompt: "Check",
      requestId: "d-mission-sample", runtimeMode: "auto-accept-edits" });
    expect(started.threadUrl).toBe("https://app.t3.codes/threads/env/" + started.threadId);
  });

  test("loads projects through one MCP session without reading T3 storage", async () => {
    const { client, t3 } = harness({ projects: [project, { ...project, id: "gone", deletedAt: "2026-11-16T00:00:00.000Z" }] });
    expect(await client.projects()).toEqual([{ id: project.id, name: project.title, cwd: "/repo" }]);
    await client.projects();
    expect(t3.state.initializes).toBe(1);
  });

  test("reopens an expired MCP session once", async () => {
    const { client, t3 } = harness();
    await client.projects();
    t3.state.expireSession = true;
    expect(await client.projects()).toHaveLength(1);
    expect(t3.state.initializes).toBe(2);
  });

  test("registers an existing folder without creating it, or lets T3 create a fresh repository by name", async () => {
    const { client, t3 } = harness();
    expect(await client.createProject({ name: " Legal AI ", cwd: "/Users/me/legal-ai" })).toEqual({ id: "project-2", name: "Legal AI", cwd: "/Users/me/legal-ai" });
    expect(t3.calls.at(-1)?.args).toEqual({ title: "Legal AI", workspaceRoot: "/Users/me/legal-ai", createWorkspaceRootIfMissing: false });
    expect(await client.createProject({ name: "Fresh" })).toMatchObject({ name: "Fresh", cwd: "/t3-projects/Fresh" });
    expect(t3.calls.at(-1)?.args).toEqual({ title: "Fresh" });
    await expect(client.createProject({ name: "Dup", cwd: "/repo" })).rejects.toThrow("T3 拒绝了请求");
    await expect(client.createProject({ name: "Rel", cwd: "relative/dir" })).rejects.toThrow("绝对路径");
  });

  test("launches into the task worktree with a stable request key and a local thread link", async () => {
    const { client, launches } = harness({ projects: [{ ...project, defaultModelSelection: selection }] });
    const started = await client.start(startInput);
    expect(started).toEqual({ threadId: "thread-u-brain-todo-start-req-1", threadUrl: `${baseUrl}local-env/thread-u-brain-todo-start-req-1` });
    expect(launches()).toHaveLength(1);
    expect(launches()[0]?.args).toMatchObject({
      projectId: project.id, title: "Implement", message: "Do the task", modelSelection: selection, runtimeMode: "auto",
      interactionMode: "default", clientRequestId: "u-brain-todo-start-req-1",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/worktrees/new", branch: "todo/new" },
    });
  });

  test("recovers a thread already launched for this task worktree instead of launching again", async () => {
    const existing = fakeThread({ threadId: "launched", title: "Implement", worktreePath: "/worktrees/new", status: "running" });
    const { client, launches } = harness({ threads: [existing, fakeThread({ threadId: "other", title: "Implement", worktreePath: "/elsewhere" })] });
    expect((await client.start(startInput)).threadId).toBe("launched");
    expect(launches()).toHaveLength(0);
  });

  test("uploads exact image bytes and launches with a native T3 attachment only once", async () => {
    const { client, t3, launches } = harness({ projects: [{ ...project, defaultModelSelection: selection }] });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const metadata = { name: "Screenshot.png", mimeType: "image/png" as const, sizeBytes: bytes.length };
    const input = { ...startInput, images: [{ id: "local-image", ...metadata, bytes }] };
    expect(await client.start(input)).toEqual(await client.start(input));
    expect(t3.calls.find((call) => call.name === "t3_attachment_prepare_upload")?.args).toEqual({ upload: { type: "image", ...metadata } });
    expect(t3.uploads).toEqual([{ contentType: "image/png", bytes }]);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]?.args.attachments).toEqual([{ id: "uploaded-image", type: "image", ...metadata }]);
  });

  test("does not launch without the image if upload fails or offers a different origin", async () => {
    const { client, t3, launches } = harness({ projects: [{ ...project, defaultModelSelection: selection }] });
    const input = { ...startInput, images: [{ id: "local-image", name: "Screenshot.png", mimeType: "image/png" as const, sizeBytes: 1, bytes: new Uint8Array([1]) }] };
    t3.state.uploadUrl = "//elsewhere.invalid/signed-upload";
    await expect(client.start(input)).rejects.toThrow("T3 接口返回格式不兼容");
    expect(t3.uploads).toHaveLength(0);
    t3.state.uploadUrl = "/signed-upload";
    t3.state.uploadStatus = 500;
    await expect(client.start(input)).rejects.toThrow("TODO 附件未能上传到 T3");
    expect(launches()).toHaveLength(0);
  });

  test("prepends provider-native grill-me triggers only for requirement plan TODOs and preserves home dispatch recovery", async () => {
    expect(resolveProviderGrillMeTrigger("codex")).toBe("/skill:grill-me");
    expect(resolveProviderGrillMeTrigger("antigravity")).toBe("/grill-me");
    expect(resolveProviderGrillMeTrigger("claudeAgent")).toBe("/grill-me");
    expect(resolveProviderGrillMeTrigger("cursor")).toBeNull();
    expect(resolveProviderGrillMeTrigger("grok")).toBeNull();
    expect(resolveProviderGrillMeTrigger(null)).toBeNull();

    expect(
      formatTaskLaunchMessage({ prompt: "Auto task", plan: false, requirementKind: "requirement", driverKind: "codex" }),
    ).toBe("Auto task");
    expect(
      formatTaskLaunchMessage({ prompt: "Bugfix", plan: true, requirementKind: "other", driverKind: "antigravity" }),
    ).toBe("Bugfix");
    expect(
      formatTaskLaunchMessage({ prompt: "Unclear", plan: true, requirementKind: "uncertain", driverKind: "antigravity" }),
    ).toContain("`/grill-me`");
    expect(
      formatTaskLaunchMessage({ prompt: "Unclear", plan: true, requirementKind: "uncertain", driverKind: "antigravity" }).startsWith("/"),
    ).toBe(false);

    const cases: Array<{
      label: string;
      selection?: { instanceId: string; model: string };
      providers?: FakeProviderCapability[];
      expectedPrefix: string | null;
    }> = [
      { label: "codex", selection: { instanceId: "codex", model: "dzg/gpt-6.2-sol" }, expectedPrefix: "/skill:grill-me\n\n" },
      { label: "antigravity", selection: { instanceId: "antigravity", model: "gemini-4-neon" }, expectedPrefix: "/grill-me\n\n" },
      { label: "claudeAgent", selection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, expectedPrefix: "/grill-me\n\n" },
      {
        label: "custom-codex-by-capability",
        selection: { instanceId: "my-codex-proxy", model: "gpt-6.2" },
        providers: [{ providerInstanceId: "my-codex-proxy", driverKind: "codex" }],
        expectedPrefix: "/skill:grill-me\n\n",
      },
      {
        label: "custom-agy-by-capability",
        selection: { instanceId: "my-agy", model: "gemini-4-neon" },
        providers: [{ providerInstanceId: "my-agy", driverKind: "antigravity" }],
        expectedPrefix: "/grill-me\n\n",
      },
      { label: "cursor", selection: { instanceId: "cursor", model: "default" }, expectedPrefix: null },
      { label: "grok", selection: { instanceId: "grok", model: "grok-4.7-build-fast" }, expectedPrefix: null },
      { label: "unconfigured-model", expectedPrefix: null },
    ];

    for (const item of cases) {
      const { client, launches } = harness({
        projects: [{ ...project, defaultModelSelection: item.selection ?? null }],
        ...(item.providers ? { providers: item.providers } : {}),
      });
      await client.start({ ...startInput, plan: true, requirementKind: "requirement", requestId: `req-${item.label}` });
      const launchedMessage = String(launches()[0]?.args.message ?? "");
      if (item.expectedPrefix) {
        expect(launchedMessage.startsWith(item.expectedPrefix)).toBe(true);
        expect(launchedMessage.slice(item.expectedPrefix.length)).toBe("Do the task");
      } else {
        expect(launchedMessage.startsWith("/")).toBe(false);
        expect(launchedMessage).toContain("~/.agents/skills/grill-me/SKILL.md");
      }
    }

    // 未关联项目（branch: null）：触发前缀必须在第 0 位，派发编号紧随其后，且重启恢复仍可匹配原会话。
    for (const provider of [
      { instanceId: "codex", model: "dzg/gpt-6.2-sol", prefix: "/skill:grill-me" },
      { instanceId: "antigravity", model: "gemini-4-neon", prefix: "/grill-me" },
    ]) {
      const { client, t3, launches } = harness({
        projects: [{ id: "home-1", title: "hong", workspaceRoot: "/Users/hong", defaultModelSelection: { instanceId: provider.instanceId, model: provider.model } }],
      });
      const homeReq = {
        projectId: null,
        branch: null,
        cwd: "/Users/hong",
        title: `home-${provider.instanceId}`,
        prompt: "需求说明",
        requestId: `home-req-${provider.instanceId}`,
        plan: true as const,
        requirementKind: "requirement" as const,
      };
      const first = await client.start(homeReq);
      const sentMessage = String(launches()[0]?.args.message ?? "");
      expect(sentMessage.startsWith(`${provider.prefix}\n\nU-Brain TODO 派发编号：${homeReq.requestId}\n\n需求说明`)).toBe(true);

      const restarted = new T3Automation({ getUrl: async () => baseUrl, getToken: async () => t3.token, fetch: t3.fetch });
      expect(await restarted.start(homeReq)).toEqual(first);
      expect(launches()).toHaveLength(1);
    }

    expect(hasLaunchReference("U-Brain TODO 派发编号：r1\n\nbody", "U-Brain TODO 派发编号：r1\n\n")).toBe(true);
    expect(hasLaunchReference("/skill:grill-me\n\nU-Brain TODO 派发编号：r1\n\nbody", "U-Brain TODO 派发编号：r1\n\n")).toBe(true);
    expect(hasLaunchReference("/grill-me\n\nU-Brain TODO 派发编号：r1\n\nbody", "U-Brain TODO 派发编号：r1\n\n")).toBe(true);
    expect(hasLaunchReference("正文提到了 U-Brain TODO 派发编号：r1\n\n", "U-Brain TODO 派发编号：r1\n\n")).toBe(false);
  });

  test("starts a manual project TODO in plan mode in the owned worktree", async () => {
    const { client, launches } = harness();
    await client.start({ ...startInput, plan: true });
    expect(launches()[0]?.args).toMatchObject({
      projectId: project.id, interactionMode: "plan",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/worktrees/new", branch: "todo/new" },
    });
    expect(launches()[0]?.args).not.toHaveProperty("modelSelection");
  });

  test("reuses the existing home folder without a worktree and recovers by dispatch reference, not title alone", async () => {
    const { client, t3, launches } = harness();
    const homeTask = { ...startInput, projectId: null, branch: null, cwd: "/Users/hong", plan: true } as const;
    const first = await client.start(homeTask);
    expect(t3.calls.filter((call) => call.name === "t3_project_create").map((call) => call.args)).toEqual([
      { title: "hong", workspaceRoot: "/Users/hong", createWorkspaceRootIfMissing: false },
    ]);
    expect(launches()[0]?.args).toMatchObject({ projectId: "project-2", interactionMode: "plan", workspaceStrategy: { type: "root" } });
    expect(launches()[0]?.args).not.toHaveProperty("modelSelection");
    const second = await client.start({ ...homeTask, requestId: "other-todo" });
    expect(second.threadId).not.toBe(first.threadId);
    const resumed = new T3Automation({ getUrl: async () => baseUrl, getToken: async () => t3.token, fetch: t3.fetch });
    expect(await resumed.start(homeTask)).toEqual(first);
    expect(launches()).toHaveLength(2);
    expect(t3.calls.filter((call) => call.name === "t3_project_create")).toHaveLength(1);
  });

  test("manual TODO waits in plan mode or after changing mode without starting a new turn", async () => {
    const { client, t3 } = harness({ threads: [fakeThread({ interactionMode: "plan" })] });
    const thread = t3.threads[0]!;
    expect((await client.inspect(thread.threadId, true)).state).toBe("planning");
    thread.interactionMode = "default";
    expect((await client.inspect(thread.threadId, true)).state).toBe("planning");
    await client.followup(thread.threadId, "需求和计划已确认，开始执行", "user-confirmed");
    expect((await client.inspect(thread.threadId, true)).state).toBe("running");
    t3.complete(thread.threadId, "已按计划完成");
    expect(await client.inspect(thread.threadId, true)).toEqual({ state: "ready", summary: "已按计划完成" });
  });

  test("new tasks inherit the latest project model and permission mode, default to auto without history", async () => {
    for (const [threads, expected] of [
      [[fakeThread({ threadId: "latest", runtimeMode: "auto-accept-edits", title: "x" }), fakeThread({ threadId: "older", runtimeMode: "full-access", title: "y" })], "auto-accept-edits"],
      [[fakeThread({ threadId: "other-project", projectId: "other", runtimeMode: "full-access" })], "auto"],
      [[fakeThread({ threadId: "unknown-mode", runtimeMode: "unsupported", title: "x" })], "auto"],
    ] as const) {
      const { client, launches } = harness({ projects: [{ ...project, defaultModelSelection: selection }], threads: [...threads] });
      await client.start(startInput);
      expect(launches()[0]?.args).toMatchObject({ runtimeMode: expected });
    }
    const inherited = harness({ threads: [fakeThread({ title: "x", providerInstanceId: "claude", model: "opus" })] });
    await inherited.client.start(startInput);
    expect(inherited.launches()[0]?.args).toMatchObject({ modelSelection: { instanceId: "claude", model: "opus" } });
  });

  test("skips disabled providers and removed models in project defaults and history", async () => {
    const disabled = { instanceId: "antigravity", model: "gemini-4-neon" };
    const { client, t3, launches } = harness({
      projects: [{ ...project, defaultModelSelection: disabled }],
      threads: [fakeThread({ providerInstanceId: disabled.instanceId, model: disabled.model }), fakeThread({ model: "removed-model" })],
      providers: [
        { providerInstanceId: disabled.instanceId, models: [{ id: disabled.model }], canRunChildTask: false, constraints: ["Provider instance is disabled."] },
        { providerInstanceId: selection.instanceId, models: [{ id: selection.model }] },
      ],
    });
    t3.blockedProviders.add(disabled.instanceId);
    await client.start({ ...startInput, plan: true, requirementKind: "requirement" });
    expect(launches().map(({ args }) => args.modelSelection)).toEqual([selection]);
    expect(launches()[0]?.args.message).toBe("/skill:grill-me\n\nDo the task");
  });

  test("prefers an available history model even when the catalog shortlist omits it", async () => {
    const { client, launches } = harness({
      threads: [fakeThread({ providerInstanceId: "claude", model: "custom-opus" })],
      providers: [
        { providerInstanceId: selection.instanceId, models: [{ id: selection.model }] },
        { providerInstanceId: "claude", models: [{ id: "opus" }], omittedModels: 2 },
      ],
    });
    await client.start(startInput);
    expect(launches()[0]?.args.modelSelection).toEqual({ instanceId: "claude", model: "custom-opus" });
  });

  test("falls back on an explicit project rejection using the same request, attachments and worktree", async () => {
    const blocked = { instanceId: "antigravity", model: "gemini-4-neon" };
    const { client, t3, launches } = harness({
      projects: [{ ...project, defaultModelSelection: blocked }],
      providers: [
        { providerInstanceId: blocked.instanceId, models: [{ id: blocked.model }] },
        { providerInstanceId: selection.instanceId, models: [{ id: selection.model }], runtimeModes: ["approval-required", "full-access"] },
      ],
    });
    t3.blockedProviders.add(blocked.instanceId);
    const input = { ...startInput, plan: true, requirementKind: "requirement", images: [
      { id: "image", name: "Screenshot.png", mimeType: "image/png", sizeBytes: 1, bytes: new Uint8Array([1]) },
    ] } satisfies Parameters<T3Automation["start"]>[0];
    expect(await client.start(input)).toEqual(await client.start(input));
    expect(launches().map(({ args }) => args.modelSelection)).toEqual([blocked, selection]);
    expect(launches().map(({ args }) => args.clientRequestId)).toEqual(["u-brain-todo-start-req-1", "u-brain-todo-start-req-1"]);
    expect(launches()[1]?.args).toMatchObject({ runtimeMode: "approval-required", message: "/skill:grill-me\n\nDo the task", workspaceStrategy: launches()[0]?.args.workspaceStrategy });
    expect(launches()[1]?.args.attachments).toEqual(launches()[0]?.args.attachments);
    expect(t3.uploads).toHaveLength(1);
  });

  test("reports when there is no usable catalog provider and does not launch", async () => {
    const { client, launches } = harness({
      providers: [{ providerInstanceId: "unavailable", models: [{ id: "model" }], canRunChildTask: false }],
    });
    await expect(client.start({ ...startInput, plan: true })).rejects.toThrow("没有可用的模型");
    expect(launches()).toHaveLength(0);
    await expect(harness().client.start(startInput)).rejects.toThrow("选择模型");
  });

  test("does not switch providers when launch might already have succeeded", async () => {
    const { client, t3, launches } = harness({
      providers: [
        { providerInstanceId: selection.instanceId, models: [{ id: selection.model }] },
        { providerInstanceId: "cursor", models: [{ id: "default" }] },
      ],
    });
    t3.state.loseLaunchResponse = true;
    await expect(client.start(startInput)).rejects.toThrow("任务派发编号已保留");
    expect(launches().map(({ args }) => args.modelSelection)).toEqual([selection]);
    expect((await client.start(startInput)).threadId).toBe("thread-u-brain-todo-start-req-1");
    expect(launches()).toHaveLength(1);
  });

  test("only a completed latest run with its own answer is ready", async () => {
    const cases: Array<[Partial<FakeThread>, "ready" | "running" | "failed"]> = [
      [{}, "ready"],
      [{ status: "running", activeRunId: "run-1" }, "running"],
      [{ status: "waiting" }, "running"],
      [{ pendingRequestCount: 1 }, "running"],
      [{ items: [{ type: "user_message", runId: "run-1", text: "Do it" }] }, "running"],
      [{ items: [{ type: "assistant_message", runId: "run-1", text: "old" }, { type: "user_message", runId: "run-2", text: "again" }] }, "running"],
      [{ latestRunId: "run-2" }, "running"],
    ];
    for (const [overrides, expected] of cases) {
      const { client } = harness({ threads: [fakeThread(overrides)] });
      expect((await client.inspect("task-thread")).state).toBe(expected);
    }
    expect((await harness({ threads: [fakeThread()] }).client.inspect("task-thread")).summary).toBe("Implemented and tested.");
  });

  test("failure, interruption, archive and deletion cannot be accepted for review", async () => {
    for (const [overrides, message] of [
      [{ status: "failed" }, "执行失败"],
      [{ status: "interrupted" }, "已中断"],
      [{ status: "cancelled" }, "已中断"],
      [{ archived: true }, "已删除或归档"],
    ] as const) {
      const result = await harness({ threads: [fakeThread(overrides)] }).client.inspect("task-thread");
      expect(result.state).toBe("failed");
      expect(result.error).toContain(message);
    }
    expect(await harness().client.inspect("missing")).toMatchObject({ state: "failed", error: expect.stringContaining("已删除或归档") });
  });

  test("rework is queued with a stable request key and refused while the thread is busy", async () => {
    const { client, sends } = harness({ threads: [fakeThread()] });
    await client.followup("task-thread", "Fix the issue", "feedback-1");
    expect(sends()[0]?.args).toEqual({ threadId: "task-thread", message: "Fix the issue", mode: "queue", clientRequestId: "u-brain-todo-feedback-feedback-1" });
    const busy = harness({ threads: [fakeThread({ status: "running", activeRunId: "run-1" })] });
    await expect(busy.client.followup("task-thread", "Fix", "feedback-2")).rejects.toThrow("仍在执行");
  });

  test("an already delivered rework is not sent twice, a failed one is sent again", async () => {
    const delivered = fakeThread({ status: "running", activeRunId: "run-2", latestRunId: "run-2", items: [{ type: "user_message", runId: "run-2", text: "Fix it" }] });
    const recovered = harness({ threads: [delivered] });
    await recovered.client.followup("task-thread", "Fix it", "feedback-1");
    expect(recovered.sends()).toHaveLength(0);
    const failed = harness({ threads: [fakeThread({ status: "failed", items: [{ type: "user_message", runId: "run-1", text: "Fix it" }] })] });
    await failed.client.followup("task-thread", "Fix it", "feedback-2");
    expect(failed.sends()).toHaveLength(1);
  });

  test("surfaces T3 refusals, rejects unsupported responses and withholds unauthenticated contents", async () => {
    const refused = harness();
    refused.t3.state.toolFailure = { code: "invalid_request", message: "worktreePath must be one of the project's git worktrees." };
    await expect(refused.client.projects()).rejects.toThrow("T3 拒绝了请求：worktreePath");
    const invalid = harness();
    invalid.t3.state.invalid = true;
    await expect(invalid.client.projects()).rejects.toThrow("格式不兼容");
    const t3 = fakeT3({ projects: [project] });
    const unauthorized = new T3Automation({ getUrl: async () => baseUrl, getToken: async () => "wrong-token", fetch: t3.fetch });
    await expect(unauthorized.projects()).rejects.toThrow("T3 未授权");
  });

  test("rejects nonlocal endpoints before requesting a credential or fetching", async () => {
    let accessed = false;
    const client = new T3Automation({ getUrl: async () => "https://remote.example/", getToken: async () => { accessed = true; return "synthetic"; } });
    await expect(client.projects()).rejects.toThrow("本机");
    expect(accessed).toBe(false);
  });

  test("exchanges one CLI pairing code for an MCP credential, shares it, and revokes it on close", async () => {
    const t3 = fakeT3({ projects: [project], token: "issued-mcp-token" });
    const cli: string[][] = [];
    const oauth: string[] = [];
    let pairingLabel = "";
    let challenge = "";
    const client = new T3Automation({
      getUrl: async () => baseUrl,
      runCli: async (args) => {
        cli.push(args);
        if (args[1] === "pairing") { pairingLabel = args[args.indexOf("--label") + 1]!; return JSON.stringify({ id: "p", credential: "PAIRCODE" }); }
        if (args[2] === "list") return JSON.stringify([
          { sessionId: "stale", client: { label: "U-Brain TODO" } },
          { sessionId: "current", client: { label: pairingLabel } },
          { sessionId: "unrelated", client: { label: "Browser" } },
        ]);
        return "";
      },
      fetch: (async (value: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(value));
        if (!url.pathname.startsWith("/oauth/")) return t3.fetch(value, init);
        oauth.push(url.pathname);
        if (url.pathname === "/oauth/mcp/register") return Response.json({ client_id: "client-1" }, { status: 201 });
        if (url.pathname === "/oauth/mcp/decision") {
          const body = JSON.parse(String(init?.body)) as { authorization: { state: string; code_challenge: string }; decision: unknown };
          expect(body.decision).toEqual({ _tag: "pairing-code", access: "full-access", code: "PAIRCODE" });
          challenge = body.authorization.code_challenge;
          return Response.json({ redirectTo: `http://127.0.0.1/u-brain-todo?code=auth-code&state=${body.authorization.state}` });
        }
        const form = new URLSearchParams(String(init?.body));
        expect(form.get("code")).toBe("auth-code");
        expect(new Bun.CryptoHasher("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(challenge);
        return Response.json({ access_token: "issued-mcp-token", token_type: "Bearer", expires_in: 2_592_000, scope: "orchestration:read" });
      }) as typeof fetch,
    });
    await Promise.all([client.projects(), client.projects()]);
    expect(oauth).toEqual(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token"]);
    expect(cli.filter((args) => args[1] === "pairing")).toHaveLength(1);
    expect(cli).toContainEqual(["auth", "session", "revoke", "stale"]);
    expect(cli).not.toContainEqual(["auth", "session", "revoke", "unrelated"]);
    await client.close();
    expect(cli.at(-1)).toEqual(["auth", "session", "revoke", "current"]);
  });
});

describe("T3 adapter for phone notices", () => {
  test("lists thread states across projects, reads the latest answer and queues a message", async () => {
    const { client, sends } = harness({ threads: [fakeThread({ threadId: "a", title: "Alpha", status: "running", latestRunId: "run-1" })] });
    expect(await client.threadStates()).toEqual([
      { threadId: "a", title: "Alpha", status: "running", latestRunId: "run-1", snoozed: false, link: "https://app.t3.codes/threads/env/a" },
    ]);
    expect(await client.latestAnswer("a")).toBe("Implemented and tested.");
    expect(await client.sendMessage("a", "继续", "c-1")).toBe("started");
    expect(sends().at(-1)?.args).toEqual({ threadId: "a", message: "继续", mode: "queue", clientRequestId: "u-brain-telegram-c-1" });
  });

  test("reads conversation in one t3_thread_read when item count fits limit, caches projects, and sets low effort for fastOrchestrator", async () => {
    const { client, t3, launches } = harness({
      projects: [{ ...project, defaultModelSelection: selection }],
      threads: [fakeThread({ threadId: "ag-t", status: "running", activeRunId: "run-1" })],
    });
    const conv = await client.readMessages("ag-t");
    expect(conv.state).toBe("running");
    expect(conv.activity).toBe("正在整理回复…");
    expect(conv.messages).toHaveLength(2);
    expect(t3.calls.filter((c) => c.name === "t3_thread_read")).toHaveLength(1);

    await client.projects();
    await client.launchThread({
      projectId: project.id,
      title: "主控",
      prompt: "查在线设备",
      requestId: "req-fast-1",
      runtimeMode: "auto",
      fastOrchestrator: true,
    });
    expect(t3.calls.filter((c) => c.name === "t3_project_list")).toHaveLength(1);
    expect(launches()).toHaveLength(1);
    expect(launches()[0]?.args.modelSelection).toEqual({
      instanceId: "codex",
      model: "configured-model",
      options: [
        { id: "effort", value: "low" },
        { id: "reasoningEffort", value: "low" },
      ],
    });
  });

  test("honors explicit modelSelection, maps unsupported antigravity auto mode within maxMode, and adapts antigravity thought_level", async () => {
    expect(resolveProviderRuntimeMode("auto", ["approval-required", "auto-accept-edits", "full-access"], "full-access")).toBe("full-access");
    expect(resolveProviderRuntimeMode("auto", ["approval-required", "auto-accept-edits", "full-access"], "auto")).toBe("auto-accept-edits");
    expect(resolveProviderRuntimeMode("auto", ["approval-required", "auto", "full-access"], "full-access")).toBe("auto");

    const { client, launches } = harness({
      projects: [{ ...project, defaultModelSelection: selection }],
      providers: [
        { providerInstanceId: "antigravity", runtimeModes: ["approval-required", "auto-accept-edits", "full-access"] },
      ],
    });

    await client.launchThread({
      projectId: project.id,
      title: "主控-medium",
      prompt: "查状态",
      requestId: "req-agy-1",
      runtimeMode: "auto",
      maxMode: "full-access",
      modelSelection: {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
      fastOrchestrator: false,
    });
    expect(launches()[0]?.args).toMatchObject({
      runtimeMode: "full-access",
      modelSelection: {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
    });

    await client.launchThread({
      projectId: project.id,
      title: "主控-fast-agy",
      prompt: "查状态",
      requestId: "req-agy-2",
      runtimeMode: "auto",
      maxMode: "auto",
      modelSelection: {
        instanceId: "antigravity",
        model: "gemini-4-neon",
      },
      fastOrchestrator: true,
    });
    expect(launches()[1]?.args).toMatchObject({
      runtimeMode: "auto-accept-edits",
      modelSelection: {
        instanceId: "antigravity",
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "low" }],
      },
    });
  });
});
