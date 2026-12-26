import { afterEach, describe, expect, it } from "bun:test";
import { Conversations, ConversationRequestSchema, type ConversationOptions } from "../../src/deck/conversation.js";
import type { Tty7Session, Tty7SendInput } from "../../src/deck/tty7.js";

const single = "请选择处理方式？\n❯ 1. 先验证\n  2. 取消\nEsc to cancel";
const multi = "希望验证哪些部分？\n❯ 1. [✔] 桌面端\n  2. [ ] 手机端\n  Submit\nEnter to select · Esc to cancel";
const hosts: Conversations[] = [];
afterEach(() => { for (const host of hosts.splice(0)) host.stop(); });

function fixture(opts: Partial<ConversationOptions> = {}) {
  const pane = 7;
  const session: Tty7Session = {
    pane, cwd: "/tmp/test", tabId: "t", tabLabel: "test", workspaceId: "w", workspaceName: "test",
    status: "waiting", agent: "Claude Code", agentSessionId: "a", agentTurn: 3,
    statusMessage: null, model: null, hibernated: false,
  };
  const sent: Tty7SendInput[] = [];
  const state = { screen: single, fail: false, fresh: false, shell: false };
  const host = new Conversations({
    tty: {
      async sessions(options) {
        state.fresh = !!options?.fresh;
        return { available: true, detail: "", sessions: [{ ...session }], harnesses: [], workspaces: [], appearance: null };
      },
      async procs() {
        return { atPrompt: state.shell, procs: [{ depth: 1, foreground: true, pid: 10, cpuNs: 0, server: false }] };
      },
      async screen() { return { pane, text: state.screen }; },
      async send(input) {
        sent.push(input);
        if (state.fail) throw new Error("offline");
      },
    },
    ...opts,
  });
  hosts.push(host);
  async function read(brief = false) {
    const result = await host.request({ action: "read", pane, brief });
    if (!result.ok || !result.view) throw new Error("missing response");
    return result.view;
  }
  const choose = (stamp: string, index = 1) => host.request({ pane, action: "choose", stamp, index });
  const queue = async () => {
    session.status = "working";
    const view = await read();
    expect(view.canQueue).toBe(true);
    expect((await host.request({ action: "queue", pane, stamp: view.stamp, text: "下一步" })).ok).toBe(true);
    state.screen = "Output complete\n❯ ";
    session.status = "done";
  };
  return { host, state, sent, session, pane, read, choose, queue };
}

describe("终端对话", () => {
  it("数字选择由宿主按当前光标导航，并发和重复提交只送一次", async () => {
    const { read, choose, sent, state } = fixture();
    const { stamp } = await read();
    const results = await Promise.all([choose(stamp), choose(stamp)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(state.fresh).toBe(true);
    expect((await choose(stamp)).ok).toBe(false);
    expect(sent).toEqual([{ pane: 7, keys: ["down", "enter"] }]);
  });

  it("手机文字快捷回复仅对经核验的单选题解释数字，多选不会替用户确认", async () => {
    const { read, host, pane, state, sent } = fixture();
    const { stamp } = await read();
    expect((await host.replyToNotice(pane, stamp, "2")).ok).toBe(true);
    state.screen = multi;
    expect((await host.replyToNotice(pane, stamp, "2")).ok).toBe(false);
    expect((await host.replyToNotice(pane, (await read()).stamp, "2")).ok).toBe(false);
    expect(sent).toEqual([{ pane, keys: ["down", "enter"] }]);
  });

  it("发送前重新检查空闲终端是否出现了未上报的审批", async () => {
    const { read, host, pane, state, sent, session } = fixture();
    session.status = "idle";
    const { stamp } = await read();
    const request = { action: "send", stamp, pane, text: "继续" } as const;
    expect((await host.request(request)).ok).toBe(false);
    state.screen = "Ready\n❯ ";
    expect((await host.request(request)).ok).toBe(true);
    expect(sent).toEqual([{ pane, text: "继续", enter: true }]);
  });

  it("同样的选项也要重新核实命令、轮次、会话和服务实例", async () => {
    const { host, state, session, sent, choose } = fixture();
    const stamp = await host.noticeStamp(session);
    state.screen = "Run different command\n" + single;
    expect((await choose(stamp)).ok).toBe(false);
    state.screen = single;
    session.agentTurn = 4;
    expect((await choose(stamp)).ok).toBe(false);
    session.agentTurn = 3;
    session.agentSessionId = "b";
    expect((await choose(stamp)).ok).toBe(false);
    expect((await fixture().choose(stamp)).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("只勾选不提交，保留最后一个普通复选框，重新读屏后才能提交", async () => {
    const { state, sent, read, choose } = fixture();
    state.screen = multi;
    const before = await read();
    expect(before.choices.map(o => o.checked)).toEqual([true, false, null]);
    expect((await choose(before.stamp)).ok).toBe(true);
    state.screen = multi.replace("❯ 1", "  1").replace("  2. [ ]", "❯ 2. [✔]");
    const after = await read();
    expect(after.stamp).not.toBe(before.stamp);
    expect(after.questionId).toBe(before.questionId);
    expect((await choose(before.stamp, 2)).ok).toBe(false);
    expect((await choose(after.stamp, 2)).ok).toBe(true);
    expect(sent).toEqual([{ pane: 7, keys: ["down", "space"] }, { pane: 7, keys: ["down", "enter"] }]);
  });

  it("无光标的普通列表、敏感提示或未等人回复的屏幕不会发送选项", async () => {
    const { state, host, session, pane, sent, read, choose } = fixture();
    state.screen = "已完成两件事\n 1. 调整排版\n 2. 验证测试";
    const list = await read();
    expect(list.choices.every(o => o.disabled)).toBe(true);
    expect((await choose(list.stamp)).ok).toBe(false);
    state.screen = "Verification code:";
    expect((await read()).canSend).toBe(false);
    expect((await host.request({ action: "send", pane, stamp: (await read()).stamp, text: "test" })).ok).toBe(false);
    state.screen = single;
    session.status = "working";
    expect((await read()).choices).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("不接受任意按键、换行之外的控制字符、越界索引或绕过选项的文字", async () => {
    const { read, host, pane, choose, sent } = fixture();
    const { stamp } = await read();
    const input = { action: "send", text: "1", pane, stamp } as const;
    expect(ConversationRequestSchema.safeParse({ ...input, keys: ["enter"] }).success).toBe(false);
    expect((await host.request({ ...input, text: "a\x1b" })).ok).toBe(false);
    expect((await host.request(input)).ok).toBe(false);
    expect((await choose(stamp, 42)).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("Codex 命令上下文完整时显示命令，截断时禁止选择", async () => {
    const { read, state, choose } = fixture();
    const text = "\n  Environment: local\n\n  $ echo demo\n\n› 1. Yes, proceed (y)\n  2. No (esc)\n\nPress enter to confirm or esc to cancel";
    state.screen = text;
    expect((await choose((await read()).stamp)).ok).toBe(false);
    state.screen = "Would you like to run the following command?\n" + text;
    const view = await read();
    expect(view.command).toContain("$ echo demo");
    expect(view.choices[0]?.disabled).toBe(false);
    state.screen = state.screen.replace("demo", "another");
    expect((await choose(view.stamp, 0)).ok).toBe(false);
  });

  it("支持有 Enter 提示但没有单独提交行的多选，保留手填入口给原终端", async () => {
    const { read, state, choose, sent } = fixture();
    state.screen = "Question 1/2: Choose?\n> 1. [ ] First\n  2. [ ] Second\n  3. Write-in...\n↑/↓ Navigate · space Toggle · enter Submit · esc Skip";
    const view = await read();
    expect(view.choices.map(o => o.disabled)).toEqual([false, false, true, false]);
    expect((await choose(view.stamp, 3)).ok).toBe(true);
    expect(sent).toEqual([{ pane: 7, keys: ["enter"] }]);
  });

  it("前台程序已退出时，即使画面没变也不向 shell 发送", async () => {
    const { state, read, choose, sent, queue, host } = fixture();
    const { stamp } = await read();
    state.shell = true;
    expect((await choose(stamp)).ok).toBe(false);
    await queue();
    await host.flush();
    expect((await read()).pending?.error).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("只在同一轮结束后自动送达一次", async () => {
    const { queue, host, sent, read } = fixture();
    await queue();
    await Promise.all([host.flush(), host.flush()]);
    expect(sent).toEqual([{ pane: 7, text: "下一步", enter: true }]);
    expect((await read()).pending).toBeNull();
  });

  it("中途出现审批或轮次变化则保留草稿，取消要校验唯一消息", async () => {
    for (const reason of ["waiting", "turn", "prompt"]) {
      const { queue, host, sent, pane, session, state, read } = fixture();
      await queue();
      if (reason === "waiting") session.status = "waiting";
      if (reason === "turn") session.agentTurn = 5;
      if (reason === "prompt") state.screen = single;
      await host.flush();
      const { pending, session: id } = await read();
      expect(pending?.error).toBeTruthy();
      expect(pending?.text).toBe("下一步");
      expect((await host.request({ action: "cancel", pane, id: pending!.id, session: "x".repeat(64) })).ok).toBe(false);
      if (pending) expect((await host.request({ action: "cancel", pane, id: pending.id, session: id })).ok).toBe(true);
      await host.flush();
      expect(sent).toEqual([]);
    }
  });

  it("失败后不自动重放，也不把草稿带到复用的 pane", async () => {
    const { queue, host, state, sent, read, session } = fixture();
    await queue();
    state.fail = true;
    await host.flush();
    expect((await read()).pending?.error).toBeTruthy();
    state.fail = false;
    await host.flush();
    expect(sent).toHaveLength(1);
    session.agentSessionId = "b";
    expect((await read()).pending).toBeNull();
  });

  it("仅按采集源和会话 ID 读取，简略提醒不读取正文，五分钟后的回顾复用一次", async () => {
    let summaries = 0;
    const matches: string[] = [];
    const { read, session } = fixture({
      transcript: async (source, id) => {
        matches.push(source + ":" + id);
        return { turns: [{ role: "assistant", text: "done" }], updatedAt: "2025-01-01T00:00:00Z", truncated: false };
      },
      summarize: async () => { summaries++; return "完成"; },
    });
    expect((await read(true)).transcript).toBeNull();
    expect(matches).toHaveLength(0);
    await read();
    expect((await read()).recap).toBe("完成");
    expect(matches).toEqual(["claude-code:a", "claude-code:a"]);
    expect(summaries).toBe(1);
    delete session.agentSessionId;
    expect((await read()).transcript).toBeNull();
    session.status = "working";
    expect((await read()).canQueue).toBe(false);
  });
});
