import { describe, expect, it, test } from "bun:test";

import {
  MEMORY_NAV,
  deckPaneHref,
  deckT3ThreadHref,
  isMemoryPath,
  isNavActive,
  isPrimaryNavActive,
  memoryHref,
  deckMission,
  parseDeckPane,
  primaryNavTarget,
  parseAppLocation,
  readQuery,
  searchHref,
  settingsHref,
  settingsSectionTarget,
  t3ThreadFrameUrl,
  topicHref,
} from "../../src/lib/route.js";
import { openFullWindow, quitShell } from "../../src/lib/window.js";

describe("routes", () => {
  test("reads the topic id and trims a trailing slash", () => {
    expect(parseAppLocation("/topics/history/?id=you-brain")).toEqual({
      pathname: "/topics/history",
      id: "you-brain",
      section: "account",
      q: null,
      session: null,
    });
    expect(parseAppLocation("/panel")).toEqual({ pathname: "/panel", id: null, section: "account", q: null, session: null });
    expect(parseAppLocation(topicHref("history", "t1", "abc")).session).toBe("abc");
  });

  test("settings and search links keep unknown sections on account", () => {
    expect(settingsHref("model")).toBe("/settings?section=model");
    expect(settingsHref()).toBe("/settings?section=account");
    expect(parseAppLocation("/settings?section=appearance").section).toBe("appearance");
    expect(parseAppLocation("/settings?section=devices").section).toBe("account");
    expect(parseAppLocation("/settings?section=refine").section).toBe("capture");
    expect(parseAppLocation("/settings?section=consolidation").section).toBe("capture");
    expect(parseAppLocation("/settings?section=nope").section).toBe("account");
    expect(parseAppLocation("/settings").section).toBe("account");
    expect(searchHref("京都 夜")).toBe("/search?q=%E4%BA%AC%E9%83%BD%20%E5%A4%9C");
    expect(parseAppLocation("/search?q=hello").q).toBe("hello");
    expect(parseAppLocation("/search?q=%20").q).toBe(null);
    expect(parseAppLocation("/search").q).toBe(null);
    expect(readQuery("/_design?open=palette&pq=话题", "open")).toBe("palette");
    expect(readQuery("/_design?open=palette&pq=话题", "pq")).toBe("话题");
    expect(readQuery("/today", "open")).toBe(null);
    expect(deckPaneHref(7)).toBe("/deck?pane=7");
    expect(parseDeckPane("/deck?pane=7")).toBe(7);
    expect(parseDeckPane("/deck?pane=0")).toBe(0);
    expect(parseDeckPane("/deck?pane=-1")).toBeNull();
    expect(parseDeckPane("/deck?pane=abc")).toBeNull();
    expect(parseDeckPane("/deck")).toBeNull();
  });

  test("任务提醒只定位合法任务编号", () => {
    const id = "fa216bda-7ef0-4409-a2c5-7f9aea78df76";
    expect(deckMission(readQuery("/deck?mission=" + id, "mission"))).toEqual({ id });
    expect(deckMission(null)).toBeNull();
    expect(deckMission(id + "&pane=12")).toBeNull();
  });

  test("builds topic links and does not mark history as the active shelf", () => {
    expect(topicHref("active", "a b")).toBe("/topics?id=a%20b");
    expect(topicHref("history")).toBe("/topics/history");
    expect(topicHref("active", "t1", "abc")).toBe("/topics?id=t1&session=abc");
    expect(topicHref("active", "t1", null)).toBe("/topics?id=t1");
    expect(isNavActive("/topics/history", "/topics")).toBe(false);
    expect(isNavActive("/topics", "/topics")).toBe(true);
    expect(isNavActive("/status", "/status")).toBe(true);
    expect(isPrimaryNavActive("/topics/history", "/topics")).toBe(true);
    expect(isPrimaryNavActive("/topics", "/topics")).toBe(true);
    expect(isPrimaryNavActive("/today", "/topics")).toBe(false);
    expect(isPrimaryNavActive("/status", "/status")).toBe(true);
  });

  test("routes launched TODOs into the configured T3 frame only", () => {
    const baseUrl = "http://127.0.0.1:3773/";
    const threadUrl = `${baseUrl}local-env/mcp%3Alaunch%3Akey`;
    expect(readQuery(deckT3ThreadHref(threadUrl), "t3Thread")).toBe(threadUrl);
    expect(t3ThreadFrameUrl(baseUrl, threadUrl)).toBe(threadUrl);
    for (const invalid of [null, "javascript:alert(1)", "http://127.0.0.1:3774/env/thread", "http://user:pass@127.0.0.1:3773/env/thread", `${baseUrl}env/thread?token=sample`, `${baseUrl}env/thread/extra`]) {
      expect(t3ThreadFrameUrl(baseUrl, invalid)).toBe(baseUrl);
    }
  });
});

describe("quitShell", () => {
  test("asks the shell to quit when the command exists", async () => {
    const calls: string[] = [];
    const mode = await quitShell({
      invoke: (command) => {
        calls.push(command);
        return Promise.resolve(undefined);
      },
      open: () => null,
      pageUrl: "http://127.0.0.1:4731/panel",
      close: () => {
        throw new Error("should not close");
      },
    });
    expect(mode).toBe("invoked");
    expect(calls).toEqual(["quit"]);
  });

  test("closes the window when the shell has no quit command", async () => {
    let closed = false;
    const mode = await quitShell({
      invoke: () => Promise.reject(new Error("missing")),
      open: () => null,
      pageUrl: "http://127.0.0.1:4731/panel",
      close: () => {
        closed = true;
      },
    });
    expect(mode).toBe("closed");
    expect(closed).toBe(true);
  });
});

describe("openFullWindow", () => {
  test("asks the Tauri shell when it is present", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const mode = await openFullWindow({
      invoke: (command, args) => {
        calls.push([command, args]);
        return Promise.resolve(undefined);
      },
      open: () => null,
      pageUrl: "http://127.0.0.1:4731/panel",
    });
    expect(mode).toBe("tauri");
    expect(calls).toEqual([["open_main_window", { path: "/" }]]);
  });

  test("opens the full window in the browser otherwise", async () => {
    let opened = "";
    const mode = await openFullWindow({
      open: (url) => {
        opened = url;
        return {} as Window;
      },
      pageUrl: "http://127.0.0.1:4731/panel",
    });
    expect(mode).toBe("browser");
    expect(opened).toBe("http://127.0.0.1:4731/");
  });

  test("reports a blocked popup", async () => {
    const mode = await openFullWindow({
      open: () => null,
      pageUrl: "http://127.0.0.1:4731/panel",
    });
    expect(mode).toBe("blocked");
  });
});

describe("memory entry", () => {
  test("memoryHref defaults to today and remembers the topics book", () => {
    expect(memoryHref(null)).toBe("/today");
    expect(memoryHref("topics")).toBe("/topics");
    expect(memoryHref("items")).toBe("/memory-items");
    expect(memoryHref("x")).toBe("/today");
  });

  test("memory lives in settings: its section opens today / topics, other sections stay in settings", () => {
    expect(parseAppLocation("/settings?section=memory").section).toBe("memory");
    expect(settingsSectionTarget("memory", null)).toBe("/today");
    expect(settingsSectionTarget("memory", "topics")).toBe("/topics");
    expect(settingsSectionTarget("model", "topics")).toBe(settingsHref("model"));
  });

  test("isMemoryPath covers the three addresses only", () => {
    expect(isMemoryPath("/today")).toBe(true);
    expect(isMemoryPath("/topics")).toBe(true);
    expect(isMemoryPath("/topics/history")).toBe(true);
    expect(isMemoryPath("/deck")).toBe(false);
    expect(isMemoryPath("/knowledge")).toBe(false);
    expect(isMemoryPath("/topics/other")).toBe(false);
  });

  test("the memory tab is highlighted on all three addresses, not on deck or knowledge", () => {
    for (const path of ["/today", "/topics", "/topics/history"]) expect(isPrimaryNavActive(path, MEMORY_NAV)).toBe(true);
    for (const path of ["/deck", "/knowledge", "/settings", "/search"]) expect(isPrimaryNavActive(path, MEMORY_NAV)).toBe(false);
    expect(isPrimaryNavActive("/today", "/deck")).toBe(false);
    expect(isPrimaryNavActive("/deck", "/deck")).toBe(true);
  });
});

describe("primaryNavTarget", () => {
  it("returns to where the reader left a menu, selected topic included", () => {
    const last = new Map([["/memory", "/topics?id=t-42"], ["/knowledge", "/knowledge?id=page-7"]]);
    expect(primaryNavTarget("/memory", last, null)).toBe("/topics?id=t-42");
    expect(primaryNavTarget("/knowledge", last, null)).toBe("/knowledge?id=page-7");
  });

  it("falls back to the menu itself, and memory to its remembered segment, when not visited", () => {
    const last = new Map<string, string>();
    expect(primaryNavTarget("/todos", last, null)).toBe("/todos");
    expect(primaryNavTarget("/memory", last, "topics")).toBe("/topics");
    expect(primaryNavTarget("/memory", last, null)).toBe("/today");
  });
});
