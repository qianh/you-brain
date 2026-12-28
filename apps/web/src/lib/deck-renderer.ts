import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 桌面指挥台默认使用原生界面，也可切回网页版。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type DeckRenderer = "native" | "web";

export const DECK_RENDERER_KEY = "you-brain.deck.renderer";

const DECK_RENDERER_CHANGED = "you-brain:deck-renderer-changed";

export function parseDeckRenderer(raw: string | null): DeckRenderer {
  return raw === "web" ? "web" : "native";
}

export function readDeckRenderer(): DeckRenderer {
  try {
    return parseDeckRenderer(prefs.getItem(DECK_RENDERER_KEY));
  } catch {
    return "native";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的指挥台。 */
export function setDeckRenderer(next: DeckRenderer): void {
  try {
    prefs.setItem(DECK_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(DECK_RENDERER_CHANGED));
  postToShell({ type: "deck-renderer", value: next });
}

export function useDeckRenderer(): DeckRenderer {
  const [renderer, setRenderer] = useState(readDeckRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readDeckRenderer());
    window.addEventListener(DECK_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(DECK_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}

/** 这一页的指挥台要不要由网页画：原生壳里选了原生时，网页不再挂指挥台（避免在后台重复加载 Alma 和 T3）。 */
export function webDrawsDeck(embedded: boolean, renderer: DeckRenderer): boolean {
  return !embedded || renderer === "web";
}
