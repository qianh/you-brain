import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/** 指挥台里的页面；指挥台页和别的页面左侧的快捷栏共用。 */
export const DECK_VIEWS = [
  { value: "missions", label: "Alma" },
  { value: "t3", label: "T3" },
  { value: "dsh", label: "DSH" },
  { value: "muse", label: "Muse" },
] as const;

export type DeckView = (typeof DECK_VIEWS)[number]["value"];

/** 上次停在指挥台哪个页面。 */
export const DECK_VIEW_KEY = "you-brain.deck.view";

/** 可以在设置里关掉的页面；Alma 和 T3 始终开着。 */
export type ToggleableDeckView = Exclude<DeckView, "missions" | "t3">;

/** 各页面「是否启用」的偏好键；没记过算启用，记为 "0" 算禁用。 */
export const DECK_VIEW_ENABLED_KEYS: Record<ToggleableDeckView, string> = {
  dsh: "you-brain.deck.dsh-enabled",
  muse: "you-brain.deck.muse-enabled",
};

/** 设置里切换启用状态后广播，指挥台和快捷栏据此刷新。 */
const DECK_VIEWS_CHANGED = "you-brain:deck-views-changed";

export function isDeckView(value: string | null): value is DeckView {
  return DECK_VIEWS.some((item) => item.value === value);
}

/** 跳到指挥台并切到指定页面；指挥台读到 view 后会把地址换回 /deck。 */
export function deckViewHref(view: DeckView): string {
  return `/deck?view=${view}`;
}

export function deckViewEnabledIn(view: DeckView, read: (key: string) => string | null): boolean {
  if (view === "missions" || view === "t3") return true;
  return read(DECK_VIEW_ENABLED_KEYS[view]) !== "0";
}

export function isDeckViewEnabled(view: DeckView): boolean {
  try {
    return deckViewEnabledIn(view, (key) => prefs.getItem(key));
  } catch {
    return true;
  }
}

export function setDeckViewEnabled(view: ToggleableDeckView, enabled: boolean): void {
  try {
    prefs.setItem(DECK_VIEW_ENABLED_KEYS[view], enabled ? "1" : "0");
  } catch {
    // 存不了也照样广播，本次运行内生效。
  }
  postToShell({ type: "deck-view-enabled", key: DECK_VIEW_ENABLED_KEYS[view], enabled });
  window.dispatchEvent(new CustomEvent(DECK_VIEWS_CHANGED));
}

/** 停留页被禁用时回到 Alma。 */
export function visibleDeckView(view: DeckView, enabled: (view: DeckView) => boolean): DeckView {
  return enabled(view) ? view : "missions";
}

/** 当前启用的指挥台页面，设置里切换后立即更新。 */
export function useEnabledDeckViews(): ReadonlyArray<(typeof DECK_VIEWS)[number]> {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const onChange = (): void => setVersion((value) => value + 1);
    window.addEventListener(DECK_VIEWS_CHANGED, onChange);
    return () => window.removeEventListener(DECK_VIEWS_CHANGED, onChange);
  }, []);
  return DECK_VIEWS.filter((item) => isDeckViewEnabled(item.value));
}
