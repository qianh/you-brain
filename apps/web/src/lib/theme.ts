import { prefs } from "./prefs.js";

export const THEME_STORAGE_KEY = "you-brain-theme";

/** 固定主题（多巴胺、极光、黑金、天青、砂岩）拥有独立的亮/暗色阶，不跟随系统深浅。 */
export type ThemeChoice =
  | "system"
  | "light"
  | "dark"
  | "dopamine"
  | "aurora"
  | "obsidian"
  | "celadon"
  | "sandstone";

export type ResolvedTheme = Exclude<ThemeChoice, "system">;

export const THEME_CHOICES: readonly ThemeChoice[] = [
  "system",
  "light",
  "dark",
  "dopamine",
  "aurora",
  "obsidian",
  "celadon",
  "sandstone",
];

const THEME_CHOICE_SET = new Set<string>(THEME_CHOICES);

export function isDarkTheme(theme: ResolvedTheme): boolean {
  return theme === "dark" || theme === "aurora" || theme === "obsidian";
}

export interface ThemeEnv {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  matchesDark: boolean;
  search: string;
  apply(theme: ResolvedTheme): void;
}

export function parseThemeChoice(value: string | null): ThemeChoice | null {
  if (value !== null && THEME_CHOICE_SET.has(value)) return value as ThemeChoice;
  return null;
}

/** A `?theme=` query wins and is written through, so a screenshot URL and a saved choice agree. */
export function readThemeChoice(env: Pick<ThemeEnv, "getItem" | "setItem" | "search">): ThemeChoice {
  const fromQuery = parseThemeChoice(new URLSearchParams(env.search).get("theme"));
  if (fromQuery) {
    env.setItem(THEME_STORAGE_KEY, fromQuery);
    return fromQuery;
  }
  return parseThemeChoice(env.getItem(THEME_STORAGE_KEY)) ?? "system";
}

export function resolveTheme(choice: ThemeChoice, matchesDark: boolean): ResolvedTheme {
  if (choice !== "system") return choice;
  return matchesDark ? "dark" : "light";
}

export function applyTheme(choice: ThemeChoice, env: ThemeEnv): ResolvedTheme {
  const resolved = resolveTheme(choice, env.matchesDark);
  env.apply(resolved);
  return resolved;
}

export function storeThemeChoice(choice: ThemeChoice, env: ThemeEnv): ResolvedTheme {
  env.setItem(THEME_STORAGE_KEY, choice);
  return applyTheme(choice, env);
}

export function browserThemeEnv(): ThemeEnv {
  return {
    getItem: (key) => prefs.getItem(key),
    setItem: (key, value) => prefs.setItem(key, value),
    matchesDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    search: window.location.search,
    apply: (theme) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = isDarkTheme(theme) ? "dark" : "light";
    },
  };
}
