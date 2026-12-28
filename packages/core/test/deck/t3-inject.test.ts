import vm from "node:vm";

import { describe, expect, it } from "bun:test";

import { T3_INJECT_SCRIPT, T3_THEME_CSS } from "../../src/deck/t3/inject.js";
import atelier from "../../src/deck/atelier.json" with { type: "json" };

interface Harness {
  storage: Map<string, string>;
  dataset: Record<string, string | undefined>;
  classes: Set<string>;
  posted: unknown[];
  storageEvents: string[];
  parent: { postMessage: (message: unknown) => void };
  listeners: Array<(event: { source: unknown; origin: string; data: unknown }) => void>;
}

function run(seed: Record<string, string> = {}): Harness {
  const storage = new Map(Object.entries(seed));
  const dataset: Record<string, string | undefined> = {};
  const classes = new Set<string>();
  const posted: unknown[] = [];
  const storageEvents: string[] = [];
  const listeners: Harness["listeners"] = [];
  const parent = { postMessage: (message: unknown) => posted.push(message) };
  const root = {
    dataset,
    classList: {
      toggle: (name: string, force: boolean) => (force ? classes.add(name) : classes.delete(name)),
    },
    appendChild: () => undefined,
  };
  const document = {
    documentElement: root,
    head: { appendChild: () => undefined },
    createElement: () => ({ setAttribute: () => undefined, textContent: "" }),
    addEventListener: () => undefined,
    querySelector: () => null,
  };
  const windowObject: Record<string, unknown> = {
    parent,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    },
    addEventListener: (type: string, listener: Harness["listeners"][number]) => {
      if (type === "message") listeners.push(listener);
    },
    dispatchEvent: (event: { key?: string }) => {
      if (event.key !== undefined) storageEvents.push(event.key);
      return true;
    },
    getSelection: () => null,
  };
  vm.runInNewContext(T3_INJECT_SCRIPT, {
    window: windowObject,
    document,
    StorageEvent: class {
      readonly key: string | undefined;
      constructor(_type: string, init: { key?: string }) {
        this.key = init.key;
      }
    },
    navigator: { platform: "MacIntel" },
    Element: class {},
    URL,
    Date,
    setTimeout: () => 0,
  });
  return { storage, dataset, classes, posted, storageEvents, parent, listeners };
}

function push(harness: Harness, theme: string): void {
  for (const listener of harness.listeners) {
    listener({ source: harness.parent, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme", theme } });
  }
}

describe("T3 inject 主题联动", () => {
  it("样册配色可连续切换并恢复原生模式", () => {
    const harness = run();
    for (const [name, colors] of Object.entries(atelier)) {
      push(harness, name);
      expect(harness.dataset.ubTheme).toBe(name);
      expect(harness.storage.get("t3code:theme-appearance-mode")).toBe(colors.dark ? "dark" : "light");
    }
    push(harness, "dark");
    expect(harness.dataset.ubTheme).toBeUndefined();
  });

  it("颜色覆盖不依赖 T3 当前明暗，且用 important 压过 T3 自己的主题变量", () => {
    for (const name of ["dopamine", "celadon", "sandstone", "aurora", "obsidian"]) {
      expect(T3_THEME_CSS).toContain(`html[data-ub-theme][data-ub-theme="${name}"],`);
    }
    expect(T3_THEME_CSS).not.toContain(":not(.dark)");
    expect(T3_THEME_CSS).not.toContain("html.dark[");
    expect(T3_THEME_CSS).toContain("--background:#0c1322 !important");
  });

  it("宿主切主题时把 T3 的明暗同步成宿主的深浅", () => {
    const harness = run();
    expect(harness.posted).toEqual([{ type: "u-brain:theme:request" }, { type: "u-brain:t3-ref:ready" }]);

    push(harness, "aurora");
    expect(harness.dataset.ubTheme).toBe("aurora");
    expect(harness.classes.has("dark")).toBe(true);
    expect(harness.storage.get("t3code:theme-appearance-mode")).toBe("dark");
    expect(harness.storageEvents).toContain("t3code:theme-appearance-mode");

    push(harness, "dopamine");
    expect(harness.dataset.ubTheme).toBe("dopamine");
    expect(harness.classes.has("dark")).toBe(false);
    expect(harness.storage.get("t3code:theme-appearance-mode")).toBe("light");

    // 普通浅色 / 深色：不挂自定义配色，但 T3 的明暗仍跟着宿主。
    push(harness, "dark");
    expect(harness.dataset.ubTheme).toBeUndefined();
    expect(harness.storage.get("t3code:theme-appearance-mode")).toBe("dark");
    push(harness, "light");
    expect(harness.storage.get("t3code:theme-appearance-mode")).toBe("light");
  });

  it("下次打开先按上次宿主主题起步，不等握手也不闪色", () => {
    const harness = run({ "u-brain:host-theme": "obsidian" });
    expect(harness.dataset.ubTheme).toBe("obsidian");
    expect(harness.classes.has("dark")).toBe(true);
    expect(harness.storage.get("t3code:theme-appearance-mode")).toBe("dark");
  });

  it("同一主题可切换玻璃，关闭透明度和旧版宿主都恢复实色", () => {
    const h = run();
    const send = (glass?: string) => {
      for (const listener of h.listeners) {
        listener({ source: h.parent, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme", theme: "aurora", glass } });
      }
    };
    for (const mode of ["frosted", "liquid", "off", "liquid", undefined]) {
      send(mode);
      expect(h.dataset.ubGlass).toBe(mode === "off" ? undefined : mode);
      expect(h.dataset.ubTheme).toBe("aurora");
      expect(h.classes.has("dark")).toBe(true);
    }
  });

  it("只认父窗口发来的主题消息", () => {
    const harness = run();
    for (const listener of harness.listeners) {
      listener({ source: {}, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme", theme: "aurora" } });
    }
    expect(harness.dataset.ubTheme).toBeUndefined();
  });
});
