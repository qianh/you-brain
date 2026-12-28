import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "bun:test";

import { renderDshPatch } from "../../src/deck/dsh/patch.js";
import atelier from "../../src/deck/atelier.json" with { type: "json" };

const PLUGIN_DIR = join(import.meta.dirname, "..", "..", "..", "..", "sidecars", "dsh-host", "plugins", "u-brain-brand");

type Exports = { inject: string[]; apply(ctx: unknown): void };

interface FakeWindow {
  listeners: Array<(event: { source: unknown; data: unknown }) => void>;
  posted: unknown[];
  parent: { postMessage: (message: unknown) => void };
}

async function load(): Promise<{ id: string; exports: Exports; styles: string[]; win: FakeWindow; dataset: Record<string, string> }> {
  const code = await readFile(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
  type Entry = { id: string; factory: (require: (name: string) => unknown) => Exports };
  const holder: { entry?: Entry } = {};
  const styles: string[] = [];
  const document = {
    createElement: () => {
      const el = { textContent: "", remove: () => undefined };
      styles.push("");
      Object.defineProperty(el, "textContent", { set: (v: string) => (styles[styles.length - 1] = v), get: () => "" });
      return el;
    },
    head: { appendChild: () => undefined },
    documentElement: { dataset: {} as Record<string, string> },
  };
  const win: FakeWindow = { listeners: [], posted: [], parent: { postMessage: (message) => win.posted.push(message) } };
  const windowObject = {
    __ModuleLoader__: { load: (entry: Entry) => (holder.entry = entry) },
    parent: win.parent,
    addEventListener: (_type: string, listener: FakeWindow["listeners"][number]) => win.listeners.push(listener),
    removeEventListener: (_type: string, listener: FakeWindow["listeners"][number]) => {
      win.listeners = win.listeners.filter((item) => item !== listener);
    },
  };
  vm.runInNewContext(code, { window: windowObject, document });
  if (holder.entry === undefined) throw new Error("client.js 没有调用 __ModuleLoader__.load");
  const react = { createElement: (...args: unknown[]) => args };
  return {
    id: holder.entry.id,
    exports: holder.entry.factory((name) => (name === "react" ? react : undefined)),
    styles,
    win,
    dataset: document.documentElement.dataset,
  };
}

describe("u-brain-brand browser module", () => {
  it("occupies the sidebar and hero brand slots and rewrites the hero copy", async () => {
    const { id, exports, styles, win, dataset } = await load();
    const pkg = JSON.parse(await readFile(join(PLUGIN_DIR, "package.json"), "utf8")) as { name: string; dsh: { client: { platform: string } } };
    expect(id).toBe(pkg.name);
    expect(pkg.dsh.client.platform).toBe("web");
    expect(exports.inject).toEqual(["slots", "locale", "theme"]);

    const registered: string[] = [];
    const artwork = JSON.parse(await readFile(join(PLUGIN_DIR, "../../../../apps/web/src/components/icon-markup.json"), "utf8")).brand;
    const disposers: Array<() => void> = [];
    const original = (_ns: string, key: string): string => `orig:${key}`;
    const locale = { snapshot: { active: "zh" }, translate: original };
    const modes: string[] = [];
    exports.apply({
      theme: { setTheme: (id: string) => modes.push(id) },
      slots: {
        inject: (_name: string, factory: () => Iterable<unknown> | unknown) => {
          const result = factory();
          if (result !== undefined && typeof (result as Iterable<unknown>)[Symbol.iterator] === "function") for (const _ of result as Iterable<unknown>) void _;
        },
        register: (options: { name: string }, render: (props: { size: number }) => unknown[]) => {
          registered.push(options.name);
          if (options.name.endsWith(".mark")) {
            const size = options.name === "sidebar.brand.mark" ? 24 : 48;
            const [tag, props, child] = render({ size });
            expect(tag).toBe("svg");
            expect(props).toMatchObject({ width: size, height: size, fill: "currentColor", fillRule: "evenodd" });
            expect(child).toEqual(["path", { d: size === 24 ? artwork.small : artwork.symbol }]);
          }
          return options;
        },
      },
      locale,
      effect: (fn: () => () => void) => disposers.push(fn()),
    });
    expect(registered.sort()).toEqual(["conversation.hero.brand.mark", "sidebar.brand.mark", "sidebar.brand.name"]);

    expect(locale.translate("conversation", "hero.headline")).toBe("你的第二大脑，随时待命");
    expect(locale.translate("conversation", "hero.preview")).toBe("");
    expect(locale.translate("conversation", "placeholder.hero")).toBe("orig:placeholder.hero");
    expect(locale.translate("other", "hero.headline")).toBe("orig:hero.headline");
    locale.snapshot.active = "en";
    expect(locale.translate("conversation", "hero.headline")).toBe("Your second brain, on call");
    expect(styles.join("")).toContain("previewBadge");

    // 跟随宿主主题：开口要一次，只认父窗口发来的消息。
    expect(win.posted).toEqual([{ type: "u-brain:theme:request" }]);
    expect(styles.join("")).toContain('html[data-ub-theme="dopamine"]');
    expect(styles.join("")).toContain('html[data-ub-theme="aurora"]');
    expect(styles.join("")).toContain('html[data-ub-theme="obsidian"]');
    expect(styles.join("")).toContain('html[data-ub-theme="celadon"]');
    expect(styles.join("")).toContain('html[data-ub-theme="sandstone"]');
    for (const listener of win.listeners) listener({ source: {}, data: { type: "u-brain:theme", theme: "dopamine" } });
    expect(dataset.ubTheme).toBeUndefined();
    for (const custom of ["dopamine", "aurora", "obsidian", "celadon", "sandstone"]) {
      for (const listener of win.listeners) listener({ source: win.parent, data: { type: "u-brain:theme", theme: custom } });
      expect(dataset.ubTheme).toBe(custom);
    }
    // 自定义主题和 light / dark 都把 DSH 自己的明暗切到宿主的深浅。
    expect(modes).toEqual(["light", "dark", "dark", "light", "light"]);
    for (const [theme, palette] of Object.entries(atelier)) {
      for (const listener of win.listeners) listener({ source: win.parent, data: { type: "u-brain:theme", theme, palette } });
      expect(dataset.ubTheme).toBe(theme);
      expect(styles.join("")).toContain(`--dsw-alias-bg-base:${palette.bg};`);
      expect(styles.join("")).toContain(`--ub-brand:${palette.accent};`);
      expect(modes.at(-1)).toBe(palette.dark ? "dark" : "light");
    }
    for (const listener of win.listeners) listener({ source: win.parent, data: { type: "u-brain:theme", theme: "light" } });
    expect(dataset.ubTheme).toBeUndefined();
    expect(modes.at(-1)).toBe("light");
    expect(styles.join("")).not.toContain(atelier.vermilion.bg);
    for (const listener of win.listeners) listener({ source: win.parent, data: { type: "u-brain:theme", theme: "dark" } });
    expect(modes.at(-1)).toBe("dark");

    for (const glass of ["liquid", "frosted", "off", "liquid"]) {
      for (const listener of win.listeners) listener({ source: win.parent, data: { type: "u-brain:theme", theme: "dark", glass } });
      expect(dataset.ubGlass).toBe(glass === "off" ? undefined : glass);
    }
    for (const dispose of disposers) dispose();
    expect(dataset.ubGlass).toBeUndefined();
    expect(locale.translate).toBe(original);
    expect(win.listeners).toHaveLength(0);
  });
});

describe("renderDshPatch brandPlugin", () => {
  it("disables the official brand row and mounts the replacement", () => {
    const text = renderDshPatch({ plugins: [], brandPlugin: "u-brain-brand" });
    expect(text).toContain("- id: ui-brand-official\n  disabled: true");
    expect(text).toContain('name: "u-brain-brand"');
  });
  it("leaves the brand untouched by default", () => {
    expect(renderDshPatch({ plugins: [] })).toBe("[]\n");
  });
});
