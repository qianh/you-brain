import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { T3_THEME_CSS } from "../../../../packages/core/src/deck/t3/inject.js";
import { atelierCss } from "../../atelier-css.js";
import { atelier, atelierThemes, isAtelier } from "../../src/lib/atelier.js";

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), "utf8");
const css = read("apps/web/src/styles/tokens.css").replace(/\/\*[\s\S]*?\*\//g, "") + atelierCss;
const rust = read("apps/desktop-native/src/theme.rs");

const THEMES = ["light", "dark", "dopamine", "aurora", "obsidian", "celadon", "sandstone", ...atelierThemes] as const;

function tokens(theme: string): Map<string, string> {
  const merged = new Map<string, string>();
  for (const [, selector = "", body = ""] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selector.includes(`[data-theme="${theme}"]`)) continue;
    for (const [, name = "", value = ""] of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) merged.set(name, value.trim());
  }
  return merged;
}

type Rgba = [number, number, number, number];

function parse(value: string | undefined): Rgba {
  if (!value) throw new Error("missing color");
  if (value.startsWith("#")) {
    const channel = (at: number): number => Number.parseInt(value.slice(at, at + 2), 16);
    return [channel(1), channel(3), channel(5), 1];
  }
  const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
  return [r, g, b, a];
}

function over(front: Rgba, back: Rgba): Rgba {
  const mix = (i: 0 | 1 | 2): number => front[i] * front[3] + back[i] * (1 - front[3]);
  return [mix(0), mix(1), mix(2), 1];
}

function contrast(a: Rgba, b: Rgba): number {
  const luminance = (color: Rgba): number => {
    const linear = (raw: number): number => {
      const value = raw / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);
  };
  const [light = 0, dark = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

describe("theme tokens", () => {
  for (const theme of THEMES) {
    const vars = tokens(theme);
    const color = (name: string): Rgba => parse(vars.get(name));

    test(`${theme}: 文字、强调色和主按钮的对比度都不低于 4.5`, () => {
      const low: string[] = [];
      const check = (label: string, ratio: number): void => {
        if (ratio < 4.5) low.push(`${label} ${ratio.toFixed(2)}`);
      };
      for (const back of ["bg", "surface"]) {
        for (const name of ["text", "text-2", "text-3", "accent", "success-text", "warn-text", "danger-text"]) {
          check(`${name}/${back}`, contrast(color(name), color(back)));
        }
      }
      for (const tone of ["accent", "success", "warn", "danger"]) {
        const ink = tone === "accent" ? "accent" : `${tone}-text`;
        check(`${ink}/${tone}-soft`, contrast(color(ink), over(color(`${tone}-soft`), color("surface"))));
      }
      check("on-accent/accent-solid", contrast(color("on-accent"), color("accent-solid")));
      check("rail/highlight", contrast(color("rail"), color("highlight")));
      if (isAtelier(theme)) {
        check("rail/ink", contrast(color("rail"), color("rail-text")));
        check("terminal", contrast(color("term-bg"), color("term-fg")));
      }
      expect(low).toEqual([]);
    });

    test(`${theme}: 原生壳和 T3 的颜色与网页一致`, () => {
      const name = theme[0]!.toUpperCase() + theme.slice(1);
      const palette = rust.match(new RegExp(`Resolved::${name} => Palette \\{([\\s\\S]*?)\\n {8}\\}`))?.[1] ?? "";
      const native = (field: string): string | undefined =>
        palette.match(new RegExp(`\\b${field}: 0x([0-9a-f]{6})ff`))?.[1];
      const solid = ["chrome", "rail", "highlight", "bg", "surface", "surface-2", "surface-3", "text", "text-2", "text-3", "accent", "accent-solid", "success-text", "warn-text", "danger-text"];
      if (isAtelier(theme)) {
        expect(rust).toContain(`Self::Atelier(Atelier("${theme}"))`);
        expect(vars.get("bg")).toBe(atelier[theme].bg);
        expect(vars.get("accent")).toBe(atelier[theme].accent);
      } else {
        for (const token of solid) {
          expect(`${token} #${native(token.replace("-", "_"))}`).toBe(`${token} ${vars.get(token)}`);
        }
      }
      if (theme === "light" || theme === "dark") return;
      const t3 = T3_THEME_CSS.match(new RegExp(`data-ub-theme="${theme}"\\][^{]*\\{([^}]*)\\}`))?.[1] ?? "";
      expect(t3).toContain(`--background:${vars.get("bg")}`);
      expect(t3).toContain(`--primary:${vars.get("accent-solid")}`);
      expect(t3).toContain(vars.get("text-3") ?? "missing");
    });
  }
});

describe("基础主题的导航与工作区", () => {
  const kotlin = read("apps/android/app/src/main/java/ai/youbrain/mobile/ui/theme/Theme.kt");
  for (const theme of ["light", "dark"] as const) {
    const vars = tokens(theme);
    const color = (name: string): Rgba => parse(vars.get(name));
    test(`${theme}: 渐变两端和中段的选中、未选中文字都有足够对比度`, () => {
      for (const base of ["rail-start", "rail", "rail-end"]) {
        expect(contrast(color("rail-text"), color(base))).toBeGreaterThanOrEqual(4.5);
        expect(contrast(color("rail-active-ink"), over(color("rail-active"), color(base)))).toBeGreaterThanOrEqual(4.5);
      }
    });

    test(`${theme}: Android 颜色和原生桌面侧栏渐变与 Web 一致`, () => {
      const name = theme === "light" ? "Light" : "Dark";
      const palette = kotlin.split(`private val ${name}IosColors = IosColors(`)[1]?.split("\n)")[0] ?? "";
      const fields = {
        groupedBg: "bg", cardBg: "surface", chromeBg: "rail", label: "text",
        accentSolid: "accent-solid", onAccent: "on-accent",
        railStart: "rail-start", railEnd: "rail-end", railActive: "rail-active",
        railActiveInk: "rail-active-ink", railWave: "rail-wave",
      };
      for (const [key, token] of Object.entries(fields)) {
        const [r, g, b, a] = color(token);
        const argb = [a * 255, r, g, b].map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
        expect(palette).toContain(`${key} = Color(0x${argb.toUpperCase()})`);
      }
      const rgba = (key: string) => vars.get(key)?.replace("#", "0x") + "ff";
      expect(rust).toContain(`Resolved::${name} => (${rgba("rail-start")}, ${rgba("rail-end")})`);
    });
  }
});
