import palettes from "../../../../packages/core/src/deck/atelier.json" with { type: "json" };

export type AtelierTheme = keyof typeof palettes;
export const atelierThemes = Object.keys(palettes) as AtelierTheme[];
export const atelier = palettes;

export function isAtelier(theme: string): theme is AtelierTheme {
  return Object.hasOwn(atelier, theme);
}
