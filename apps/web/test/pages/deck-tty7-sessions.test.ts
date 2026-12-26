import { describe, expect, it } from "bun:test";

import {
  initialDeckView,
  prefetchRetryDelayMs,
  remoteSessionBackoffMs,
  resolveOpenRequest,
  sessionTitle,
  tty7OrderKey,
  waitingCount,
  type Session,
} from "../../src/pages/deck-tty7-sessions.js";

const make = (patch: Partial<Session>): Session => ({ pane: 1, cwd: "", tabLabel: null, status: null, ...patch }) as Session;

describe("deck-tty7-sessions", () => {
  it("tty7OrderKey 按设备隔离排序偏好键，本机保持原有键名", () => {
    expect(tty7OrderKey()).toBe("you-brain.deck.tty7-order");
    expect(tty7OrderKey(null)).toBe("you-brain.deck.tty7-order");
    expect(tty7OrderKey("vps-1")).toBe("you-brain.deck.tty7-order.vps-1");
    expect(tty7OrderKey("mac-2")).not.toBe(tty7OrderKey("vps-1"));
  });

  it("waitingCount 只数等待中的会话", () => {
    const list = [make({ status: "waiting" }), make({ status: "done" }), make({ status: null }), make({ status: "waiting" })];
    expect(waitingCount(list)).toBe(2);
    expect(waitingCount([])).toBe(0);
  });

  it("sessionTitle 依次取标签名、目录名、pane 编号", () => {
    expect(sessionTitle(make({ tabLabel: "标签", cwd: "/a/b" }))).toBe("标签");
    expect(sessionTitle(make({ cwd: "/a/proj/" }))).toBe("proj");
    expect(sessionTitle(make({ pane: 7 }))).toBe("%7");
  });

  it("sessionTitle 优先用最近一轮的任务名，手动起过名的不换", () => {
    expect(sessionTitle(make({ tabLabel: "多巴胺主题背景色", task: "修复 TODO 状态误标" }))).toBe("修复 TODO 状态误标");
    expect(sessionTitle(make({ tabLabel: "我的名字", tabNamed: true, task: "修复 TODO 状态误标" }))).toBe("我的名字");
    expect(sessionTitle(make({ tabLabel: "标签", task: null }))).toBe("标签");
  });

  it("initialDeckView 首次使用默认自主任务，记住上次选择", () => {
    expect(initialDeckView(null)).toBe("missions");
    expect(initialDeckView("unknown")).toBe("missions");
    expect(initialDeckView("missions")).toBe("missions");
    expect(initialDeckView("dsh")).toBe("dsh");
    expect(initialDeckView("muse")).toBe("muse");
    expect(initialDeckView("t3")).toBe("t3");
  });

  describe("resolveOpenRequest", () => {
    const request = { pane: 9, workspaceId: "w", tabId: "t" } as never;
    const target = make({ pane: 9, workspaceId: "w", tabId: "t" } as Partial<Session>);
    const view = (sessions: Session[]) => ({ available: true, sessions }) as never;

    it("只用请求到达之后重新加载的列表定位，不用旧列表", async () => {
      // 旧列表（已在内存里）不含目标；新加载的列表含目标。
      let loaded = false;
      const reload = async () => { loaded = true; return view([target]); };
      const result = await resolveOpenRequest(request, reload);
      expect(loaded).toBe(true);
      expect(result).toEqual({ pane: 9, missing: false });
    });

    it("新列表里确实没有目标才算缺失", async () => {
      expect(await resolveOpenRequest(request, async () => view([make({ pane: 1 })]))).toEqual({ pane: null, missing: true });
    });

    it("加载失败时不报缺失（错误由列表自己的错误提示显示）", async () => {
      expect(await resolveOpenRequest(request, async () => null)).toEqual({ pane: null, missing: false });
    });
  });

  it("远端会话轮询与预拉失败时按指数退避并封顶", () => {
    expect(remoteSessionBackoffMs(0)).toBe(5_000);
    expect(remoteSessionBackoffMs(1)).toBe(10_000);
    expect(remoteSessionBackoffMs(2)).toBe(20_000);
    expect(remoteSessionBackoffMs(3)).toBe(40_000);
    expect(remoteSessionBackoffMs(4)).toBe(60_000);
    expect(remoteSessionBackoffMs(9)).toBe(60_000);

    expect(prefetchRetryDelayMs(1)).toBe(15_000);
    expect(prefetchRetryDelayMs(2)).toBe(30_000);
    expect(prefetchRetryDelayMs(3)).toBe(60_000);
    expect(prefetchRetryDelayMs(4)).toBe(120_000);
    expect(prefetchRetryDelayMs(8)).toBe(120_000);
  });
});
