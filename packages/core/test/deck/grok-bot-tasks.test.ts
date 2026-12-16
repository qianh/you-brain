import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decodeGrokBotBlobKey,
  encodeGrokBotBlobKey,
  parseGrokBotEntries,
  readGrokBotReplica,
  readGrokBotRoster,
  resolveGrokBotAgent,
} from "../../src/adapters/grok-bot.js";
import { GrokBotTaskManager } from "../../src/deck/grok-bot-tasks.js";
import type { AxRequest, AxResult } from "../../src/deck/gui-ax.js";
import {
  GUI_APPS,
  dispatchToGuiApp,
  recoverGrokBotReplicaUpdate,
} from "../../src/deck/gui-bridge.js";
import { SessionNoticeWatcher, reconcileOpenNotices } from "../../src/deck/session-notices.js";
import { pushable } from "../../src/deck/telegram/bridge.js";
import { createToolHandlers, type McpServices } from "../../src/mcp/server.js";

describe("grok-bot metadata and rich entries", () => {
  it("encodes and decodes base32 blob keys", () => {
    const key = "sand.client.slice.account.grok%7Cuser_1.roster.last-roster";
    const file = encodeGrokBotBlobKey(key);
    expect(file.endsWith(".blob")).toBe(true);
    expect(decodeGrokBotBlobKey(file)).toBe(key);
    expect(decodeGrokBotBlobKey("not-valid-***")).toBeNull();
  });

  it("parses text, images, attachments, widgets, streaming, and unresolved waiting signals", () => {
    const entries = parseGrokBotEntries({
      entries: [
        { kind: "message", seq: 1, role: "user", content: "生成一段宣传视频", timestampMs: 1000 },
        { kind: "message", seq: 2, role: "assistant", content: "处理中…", isStreaming: true, timestampMs: 1500 },
        {
          kind: "send-message",
          seq: 3,
          timestampMs: 2000,
          message: { type: "text", content: "初稿已完成", images: [{ url: "https://cdn.example/frame.png", alt: "封面" }] },
        },
        {
          kind: "send-message",
          seq: 4,
          timestampMs: 2100,
          message: {
            type: "attachment",
            file_name: "demo.mp4",
            url: "https://cdn.example/demo.mp4",
            width: 1920,
            height: 1080,
          },
        },
        {
          kind: "send-message",
          seq: 5,
          timestampMs: 2200,
          message: { type: "widget", widget: { title: "导出确认", description: "选择分辨率" } },
        },
        {
          kind: "send-message",
          seq: 6,
          timestampMs: 2300,
          secretProvided: true,
          message: { type: "secret-request", secretRequest: { name: "OLD_KEY" } },
        },
        {
          kind: "send-message",
          seq: 7,
          timestampMs: 2400,
          message: { type: "auto-review-approval", approval: { title: "发布到外部平台" } },
        },
      ],
    });

    expect(entries).toHaveLength(6); // 已解决的 secret-request 被跳过
    expect(entries[1]).toMatchObject({ seq: 2, role: "assistant", isStreaming: true });
    expect(entries[2]).toMatchObject({
      seq: 3,
      text: "初稿已完成",
      artifacts: [{ kind: "image", url: "https://cdn.example/frame.png", alt: "封面" }],
    });
    expect(entries[3]?.artifacts[0]).toMatchObject({
      kind: "attachment",
      fileName: "demo.mp4",
      url: "https://cdn.example/demo.mp4",
      width: 1920,
    });
    expect(entries[4]?.artifacts[0]).toMatchObject({
      kind: "widget",
      summary: "导出确认：选择分辨率",
    });
    expect(entries[5]?.waiting).toMatchObject({
      kind: "auto-review-approval",
      summary: "等待审批确认：发布到外部平台",
    });
  });

  it.skipIf(process.platform !== "darwin")(
    "reads roster, sections, selected agent, and replica O(1) by agentId",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "grok-roster-"));
      const root = join(home, "Library", "Application Support", "Grok Bot", "sand-client-persistence");
      const prefix = "sand.client.slice.account.grok%7Cuser_demo";
      try {
        await mkdir(root, { recursive: true });
        await writeFile(
          join(root, encodeGrokBotBlobKey(`${prefix}.roster.last-roster`)),
          JSON.stringify({
            schemaVersion: 1,
            value: {
              rows: [
                { id: "agent-video", name: "视频制作", title: "视频专岗", description: "剪辑与生成视频", updatedAt: 200, hasUnread: true },
                { id: "agent-search", name: "内容搜索", title: "搜索专岗", description: "多平台调研", updatedAt: 100, hasUnread: false },
                { id: "agent-dup-1", name: "助手", title: "助手", description: "", updatedAt: 50 },
                { id: "agent-dup-2", name: "助手", title: "助手", description: "", updatedAt: 40 },
              ],
            },
          }),
        );
        await writeFile(
          join(root, encodeGrokBotBlobKey(`${prefix}.sidebar.last-sections`)),
          JSON.stringify({
            schemaVersion: 1,
            value: { sections: [{ id: "sec-1", name: "内容生产", agentIds: ["agent-video"] }] },
          }),
        );
        await writeFile(
          join(root, encodeGrokBotBlobKey(`${prefix}.selection.last-agent`)),
          JSON.stringify({ schemaVersion: 1, value: { agentId: "agent-search" } }),
        );
        await writeFile(
          join(root, encodeGrokBotBlobKey(`${prefix}.transcript.replicas.agent-video`)),
          JSON.stringify({
            schemaVersion: 1,
            value: {
              entries: [
                { kind: "message", seq: 10, role: "user", content: "做个 15 秒片头", timestampMs: 10_000 },
                { kind: "send-message", seq: 11, timestampMs: 12_000, message: { type: "text", content: "好了" } },
                {
                  kind: "send-message",
                  seq: 12,
                  timestampMs: 12_100,
                  message: { type: "attachment", file_name: "intro.mp4", url: "https://x.test/intro.mp4" },
                },
              ],
            },
          }),
        );

        const roster = await readGrokBotRoster(home);
        expect(roster).not.toBeNull();
        expect(roster?.selectedAgentId).toBe("agent-search");
        expect(roster?.agents[0]).toMatchObject({ id: "agent-video", sectionName: "内容生产", hasUnread: true });

        expect(resolveGrokBotAgent("视频专岗", roster!)).toMatchObject({ ok: true, agent: { id: "agent-video" } });
        expect(resolveGrokBotAgent("agent-search", roster!)).toMatchObject({ ok: true, agent: { id: "agent-search" } });
        expect(resolveGrokBotAgent("助手", roster!)).toMatchObject({ ok: false });
        expect(resolveGrokBotAgent("不存在", roster!)).toMatchObject({ ok: false });

        const replica = await readGrokBotReplica("agent-video", home);
        expect(replica?.maxSeq).toBe(12);
        const update = await recoverGrokBotReplicaUpdate("agent-video", 9, 9_000, home);
        expect(update).toMatchObject({
          replies: ["好了"],
          artifacts: [{ kind: "attachment", fileName: "intro.mp4", url: "https://x.test/intro.mp4" }],
          streaming: false,
          waiting: null,
          hasUserEcho: true,
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(process.platform !== "darwin")("agent-aware silent dispatch & mutex", () => {
  const grok = GUI_APPS.find((app) => app.id === "grok-bot")!;
  const okResult: AxResult = { ok: true, hasWindow: true, hasComposer: true, openedWindow: false, refocused: false };

  it("switches sidebar agent and verifies selection before sending", async () => {
    let selected = "agent-old";
    const actions: AxRequest[] = [];
    const res = await dispatchToGuiApp(
      grok,
      "新任务",
      async (req) => {
        actions.push(req);
        if (req.action === "select-agent") selected = "agent-video";
        return okResult;
      },
      {
        agentId: "agent-video",
        agentLabels: ["视频制作"],
        readSelected: async () => selected,
        waitSwitchMs: 500,
      },
    );
    expect(res.switchedAgent).toBe(true);
    expect(actions.map((a) => a.action)).toEqual(["select-agent", "send"]);
  });

  it("aborts without sending when selection does not confirm the target agent", async () => {
    const actions: string[] = [];
    await expect(
      dispatchToGuiApp(
        grok,
        "不能发错",
        async (req) => {
          actions.push(req.action);
          return okResult;
        },
        {
          agentId: "agent-video",
          agentLabels: ["视频制作"],
          readSelected: async () => "agent-other",
          waitSwitchMs: 120,
        },
      ),
    ).rejects.toThrow("切换");
    expect(actions).toEqual(["select-agent"]);
  });

  it("serializes concurrent dispatches to the same app", async () => {
    const trace: string[] = [];
    const runner = async (req: AxRequest): Promise<AxResult> => {
      trace.push(`start:${req.text}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      trace.push(`end:${req.text}`);
      return okResult;
    };
    await Promise.all([
      dispatchToGuiApp(grok, "A", runner),
      dispatchToGuiApp(grok, "B", runner),
    ]);
    expect(trace).toEqual(["start:A", "end:A", "start:B", "end:B"]);
  });
});

describe("GrokBotTaskManager & external notices", () => {
  it("tracks dispatch -> waiting -> followup -> done and emits summarized notices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gb-tasks-"));
    const notices: Array<{ kind: string; title: string; body: string; taskId: string }> = [];
    const reopened: string[] = [];
    const sentPrompts: string[] = [];
    let stage: "running" | "waiting" | "done" = "running";

    try {
      const manager = new GrokBotTaskManager({
        dataDir: dir,
        homeDir: dir,
        resolveContextRef: async (uri) => ({ title: `话题(${uri})`, content: "关键背景口径" }),
        noticeLlm: async () => ({
          complete: async () => "已完成视频剪辑并输出 mp4 链接，可直接审阅。",
        }),
        onNotice: ({ task, kind, title, body }) => notices.push({ kind, title, body, taskId: task.id }),
        onTaskReopened: (taskId) => reopened.push(taskId),
        deps: {
          watchDir: false,
          appStatus: async () => ({ id: "grok-bot", displayName: "Grok Bot", available: true, detail: "就绪" }),
          readRoster: async () => ({
            persistenceRoot: dir,
            selectedAgentId: "agent-video",
            sections: [],
            agents: [
              {
                id: "agent-video",
                name: "视频制作",
                title: "视频制作",
                description: "负责视频",
                createdAtMs: 1,
                updatedAtMs: 1,
                hasUnread: false,
                lastMessageId: null,
                newestEntryId: null,
                sectionId: null,
                sectionName: null,
              },
            ],
          }),
          readBaselineSeq: async () => 5,
          dispatch: async (prompt) => {
            sentPrompts.push(prompt);
            return { sentAtMs: 100_000, switchedAgent: false };
          },
          recover: async () => {
            if (stage === "running") {
              return { replies: [], artifacts: [], waiting: null, streaming: true, latestSeq: 6, hasUserEcho: true };
            }
            if (stage === "waiting") {
              return {
                replies: [],
                artifacts: [],
                waiting: { kind: "auto-review-approval", summary: "等待审批确认：导出成片", seq: 7, atMs: 101_000 },
                streaming: false,
                latestSeq: 7,
                hasUserEcho: true,
              };
            }
            return {
              replies: ["已导出一版 1080p 成片"],
              artifacts: [{ kind: "attachment", fileName: "final.mp4", url: "https://cdn.example/final.mp4" }],
              waiting: null,
              streaming: false,
              latestSeq: 9,
              hasUserEcho: true,
            };
          },
        },
      });

      const created = await manager.dispatch({
        agent: "视频制作",
        prompt: "剪一个产品演示视频",
        contextRefs: ["you-brain://topic/t1"],
      });
      expect(created.status).toBe("dispatched");
      expect(sentPrompts[0]).toContain("【参考上下文：话题(you-brain://topic/t1)】");
      expect(sentPrompts[0]).toContain("关键背景口径");

      // streaming 阶段不发完成提醒
      await manager.pollActiveTasks();
      expect((await manager.get(created.id))?.status).toBe("running");
      expect(notices).toHaveLength(0);

      // waiting 阶段发等待确认提醒
      stage = "waiting";
      await manager.pollActiveTasks();
      expect((await manager.get(created.id))?.status).toBe("waiting");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.kind).toBe("waiting");

      // 用户追问确认后重新打开并关闭旧提醒
      const afterFollowup = await manager.followup(created.id, "确认导出");
      expect(afterFollowup.status).toBe("dispatched");
      expect(reopened).toEqual([created.id]);

      // done 阶段带富媒体产物和摘要提醒
      stage = "done";
      await manager.pollActiveTasks();
      const finished = await manager.get(created.id);
      expect(finished?.status).toBe("done");
      expect(finished?.artifacts).toHaveLength(1);
      expect(finished?.summary).toContain("已完成视频剪辑");
      expect(notices).toHaveLength(2);
      expect(notices[1]?.kind).toBe("done");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps grok-bot notices alive during tty7 reconciliation and isolates mute state", () => {
    let emitted = 0;
    const watcher = new SessionNoticeWatcher({
      sessions: async () => ({
        available: true,
        detail: "ok",
        sessions: [],
        workspaces: [],
        harnesses: [],
        appearance: { fontFamily: "Menlo", fontSize: 13, lineHeight: 1.4 },
      }),
      subscribe: () => () => undefined,
      enabled: async () => true,
      onNotice: () => {
        emitted += 1;
      },
    });

    expect(
      watcher.pushExternal({
        source: "grok-bot",
        externalTarget: { appId: "grok-bot", agentId: "agent-video", taskId: "gb-1" },
        kind: "done",
        sessionName: "视频制作",
        task: "剪片",
        agent: "grok-bot",
        title: "视频制作 已完成",
        body: "成片已输出",
      }),
    ).toBe(true);
    expect(emitted).toBe(1);

    const list = watcher.list();
    expect(reconcileOpenNotices(list.notices, [], null)).toBe(false);
    expect(list.notices[0]?.status).toBe("open");

    // 忽略 grok-bot 提醒只静音当前任务，不永久屏蔽同专岗后续新任务
    expect(watcher.dismiss({ seq: list.notices[0]!.seq, mute: true })).toBe(true);
    expect(
      watcher.pushExternal({
        source: "grok-bot",
        externalTarget: { appId: "grok-bot", agentId: "agent-video", taskId: "gb-1" },
        kind: "done",
        sessionName: "视频制作",
        agent: "grok-bot",
        title: "同一任务后续更新",
        body: "已被静音",
      }),
    ).toBe(false);
    expect(
      watcher.pushExternal({
        source: "grok-bot",
        externalTarget: { appId: "grok-bot", agentId: "agent-video", taskId: "gb-2" },
        kind: "done",
        sessionName: "视频制作",
        agent: "grok-bot",
        title: "第二条新任务",
        body: "应当正常推送",
      }),
    ).toBe(true);
    // Telegram tty7 推送过滤器必须跳过 grok-bot 外部提醒，防止推到手机后回复失败
    expect(pushable({ kind: "done", agent: "grok-bot", source: "grok-bot" })).toBe(false);
    expect(pushable({ kind: "waiting", agent: "grok-bot", source: "grok-bot" })).toBe(false);
    expect(pushable({ kind: "done", agent: "codex", source: "tty7" })).toBe(true);
  });

  it("continues collecting multi-message followups after initial done and rejects missing target agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gb-multi-"));
    const notices: Array<{ kind: string; body: string }> = [];
    let phase: 1 | 2 = 1;
    try {
      const manager = new GrokBotTaskManager({
        dataDir: dir,
        homeDir: dir,
        onNotice: ({ kind, body }) => notices.push({ kind, body }),
        deps: {
          watchDir: false,
          readRoster: async () => ({
            persistenceRoot: dir,
            selectedAgentId: "agent-search",
            sections: [],
            agents: [
              {
                id: "agent-search",
                name: "内容搜索",
                title: "内容搜索",
                description: "调研",
                createdAtMs: 1,
                updatedAtMs: 1,
                hasUnread: false,
                lastMessageId: null,
                newestEntryId: null,
                sectionId: null,
                sectionName: null,
              },
            ],
          }),
          readBaselineSeq: async () => 10,
          dispatch: async () => ({ sentAtMs: 1_000, switchedAgent: false }),
          recover: async () => {
            if (phase === 1) {
              return {
                replies: ["我先去检索资料…"],
                artifacts: [],
                waiting: null,
                streaming: false,
                latestSeq: 12,
                hasUserEcho: true,
              };
            }
            return {
              replies: ["我先去检索资料…", "检索完成：共整理 5 篇核心报告。"],
              artifacts: [{ kind: "attachment", fileName: "report.pdf", url: "https://x.test/report.pdf" }],
              waiting: null,
              streaming: false,
              latestSeq: 15,
              hasUserEcho: true,
            };
          },
        },
      });

      const task = await manager.dispatch({ prompt: "查最新行业报告" });
      await manager.pollActiveTasks();
      expect((await manager.get(task.id))?.status).toBe("done");
      expect(notices).toHaveLength(1);

      // 同一轮后续又发出正式报告和附件：仍在观察窗内，自动继续回收并更新提醒
      phase = 2;
      await manager.pollActiveTasks();
      const updated = await manager.get(task.id);
      expect(updated?.replies).toHaveLength(2);
      expect(updated?.artifacts[0]?.fileName).toBe("report.pdf");
      expect(notices).toHaveLength(2);

      // 无法确定选中专岗时拒绝派活，避免产生不可回收的假任务
      const noAgentManager = new GrokBotTaskManager({
        dataDir: dir,
        homeDir: dir,
        deps: { watchDir: false, readRoster: async () => null },
      });
      await expect(noAgentManager.dispatch({ prompt: "无目标测试" })).rejects.toThrow("未识别到当前选中的 Grok Bot 专岗");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes grok_bot_* MCP tools cleanly", async () => {
    const sampleTask = {
      id: "gb-demo",
      mode: "direct" as const,
      agentId: "agent-video",
      agentName: "视频制作",
      title: "做演示视频",
      prompt: "做演示视频",
      status: "done" as const,
      baselineSeq: 1,
      sentAtMs: 1000,
      switchedAgent: true,
      replies: ["已完成"],
      artifacts: [{ kind: "attachment" as const, fileName: "clip.mp4", url: "https://x.test/clip.mp4" }],
      followups: [],
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:01:00.000Z",
    };

    const services = {
      grokBot: {
        agents: async () => ({
          available: true,
          detail: "就绪",
          selectedAgentId: "agent-video",
          sections: [],
          agents: [
            {
              id: "agent-video",
              name: "视频制作",
              title: "视频制作",
              description: "视频剪辑",
              createdAtMs: 1,
              updatedAtMs: 2,
              hasUnread: false,
              lastMessageId: null,
              newestEntryId: null,
              sectionId: null,
              sectionName: "内容",
            },
          ],
        }),
        dispatch: async () => ({ task: sampleTask }),
        tasks: async () => ({ tasks: [sampleTask] }),
        task: async () => ({ task: sampleTask }),
        followup: async () => ({ task: sampleTask }),
      },
    } as unknown as McpServices;

    const handlers = createToolHandlers(services);
    const listed = await handlers.grok_bot_agents();
    expect(listed.isError).toBeUndefined();
    expect(listed.content[0]?.text).toContain("视频制作");
    expect(listed.content[0]?.text).toContain("当前选中");

    const dispatched = await handlers.grok_bot_dispatch({ agent: "视频制作", prompt: "做演示视频" });
    expect(dispatched.isError).toBeUndefined();
    expect(dispatched.content[0]?.text).toContain("gb-demo");
    expect(dispatched.content[0]?.text).toContain("clip.mp4");

    const status = await handlers.grok_bot_task_status({ task_id: "gb-demo" });
    expect(status.content[0]?.text).toContain("已完成");
  });
});
