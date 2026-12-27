import { atelier, atelierThemes } from "./src/lib/atelier.js";

function tint(hex: string, alpha: number): string {
  const rgb = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  return `rgba(${rgb.join(",")},${(alpha / 255).toFixed(4)})`;
}

const ALMA_HEADING_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Helvetica Neue", sans-serif';

export const atelierCss = atelierThemes.map((name) => {
  const colors = atelier[name];
  const warning = colors.dark ? "#ffcb79" : "#824905";
  const tokens = {
    chrome: colors.chrome, rail: colors.rail, highlight: colors.highlight, "rail-text": colors.side,
    "rail-ink": !colors.dark && name !== "vermilion" ? colors.text : "#ffffff",
    bg: colors.bg, surface: colors.surface, "surface-2": colors.surface2, "surface-3": colors.surface3,
    canvas: colors.dark ? colors.bg : colors.surface,
    text: colors.text, "text-2": colors.secondary, "text-3": colors.muted,
    accent: colors.accent, "accent-solid": colors.solid, "accent-soft": tint(colors.accent, 26),
    "on-accent": "#ffffff", hover: tint(colors.text, 15), pressed: tint(colors.text, 26),
    border: tint(colors.text, 30), "border-strong": tint(colors.text, 58), "border-highlight": "transparent",
    success: colors.success, "success-text": colors.success, "success-soft": tint(colors.success, 22),
    danger: colors.danger, "danger-text": colors.danger, "danger-soft": tint(colors.danger, 22),
    "warn-text": warning, "warn-soft": tint(warning, 22),
    "kn-h1": colors.text, "kn-h2": colors.accent, "kn-h3": colors.secondary, "kn-h4": colors.muted,
    "kn-strong": colors.accent, "kn-link": colors.accent, "kn-code": colors.success, "kn-quote": colors.secondary,
    "font-heading": ALMA_HEADING_FONT, "r-ctl": "7px",
    "term-bg": colors.term, "term-fg": colors.console, "term-border": tint(colors.console, 48),
    "term-cursor": colors.signal, "bg-glow-1": "transparent", "bg-glow-2": "transparent",
    "bg-glow-3": "transparent", "shadow-card": "none", "shadow-btn-primary": "none",
  };
  const declarations = Object.entries(tokens).map(([key, value]) => `--${key}:${value};`).join("");
  return `[data-theme][data-theme="${name}"]{color-scheme:${colors.dark ? "dark" : "light"};${declarations}}`;
}).join("\n");
