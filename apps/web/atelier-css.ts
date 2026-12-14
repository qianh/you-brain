import { atelier, atelierThemes } from "./src/lib/atelier.js";

function tint(hex: string, alpha: number): string {
  const rgb = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  return `rgba(${rgb.join(",")},${(alpha / 255).toFixed(4)})`;
}

const headings: Record<string, string> = {
  serif: '"Iowan Old Style", "Songti SC", "Noto Serif CJK SC", serif',
  mono: '"SF Mono", Menlo, "PingFang SC", monospace',
  sans: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
};

export const atelierCss = atelierThemes.map((name) => {
  const colors = atelier[name];
  const warning = colors.dark ? "#ffcb79" : "#824905";
  const tokens = {
    chrome: colors.chrome, rail: colors.rail, highlight: colors.highlight, "rail-text": colors.side,
    "rail-ink": !colors.dark && name !== "vermilion" ? colors.text : "#ffffff",
    bg: colors.bg, surface: colors.surface, "surface-2": colors.surface2, "surface-3": colors.surface3,
    text: colors.text, "text-2": colors.secondary, "text-3": colors.muted,
    accent: colors.accent, "accent-solid": colors.solid, "accent-soft": tint(colors.accent, 26),
    "on-accent": "#ffffff", hover: tint(colors.text, 15), pressed: tint(colors.text, 26),
    border: tint(colors.text, 30), "border-strong": tint(colors.text, 58),
    success: colors.success, "success-text": colors.success, "success-soft": tint(colors.success, 22),
    danger: colors.danger, "danger-text": colors.danger, "danger-soft": tint(colors.danger, 22),
    "warn-text": warning, "warn-soft": tint(warning, 22),
    "kn-h1": colors.text, "kn-h2": colors.accent, "kn-h3": colors.secondary, "kn-h4": colors.muted,
    "kn-strong": colors.accent, "kn-link": colors.accent, "kn-code": colors.success, "kn-quote": colors.secondary,
    "font-heading": headings[colors.font], "r-ctl": `${colors.radius}px`,
    "term-bg": colors.term, "term-fg": colors.console, "term-border": tint(colors.console, 48),
    "term-cursor": colors.signal, "bg-glow-1": tint(colors.accent, 10), "bg-glow-2": tint(colors.success, 6),
    "bg-glow-3": tint(colors.accent, 5), "shadow-btn-primary": `0 2px 6px ${tint(colors.solid, 36)}`,
  };
  const declarations = Object.entries(tokens).map(([key, value]) => `--${key}:${value};`).join("");
  return `[data-theme][data-theme="${name}"]{color-scheme:${colors.dark ? "dark" : "light"};${declarations}}`;
}).join("\n");
