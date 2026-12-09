import { DECK_RENDERER_KEY, parseDeckRenderer, setDeckRenderer } from "./deck-renderer.js";
import { DECK_VIEW_ENABLED_KEYS, setDeckViewEnabled } from "./deck-view.js";
import { prefs } from "./prefs.js";
import { TERMINAL_NOTIFY_KEY } from "./terminal-notify.js";
import { SETTINGS_RENDERER_KEY, parseSettingsRenderer, setSettingsRenderer } from "./settings-renderer.js";
import { TODAY_RENDERER_KEY, parseTodayRenderer, setTodayRenderer } from "./today-renderer.js";
import { SEARCH_RENDERER_KEY, parseSearchRenderer, setSearchRenderer } from "./search-renderer.js";
import { STATUS_RENDERER_KEY, parseStatusRenderer, setStatusRenderer } from "./status-renderer.js";
import { TOPICS_RENDERER_KEY, parseTopicsRenderer, setTopicsRenderer } from "./topics-renderer.js";
import { TODOS_RENDERER_KEY, parseTodosRenderer, setTodosRenderer } from "./todos-renderer.js";

/** 额度展示勾选（`pages/panel/use-quota-selection.ts` 的键）。 */
const QUOTA_DISPLAY_KEY = "you-brain.quota-display";

/**
 * 原生设置页改了偏好后同步给网页：走各偏好自己的 setter，内存副本和订阅它的页面一起更新。
 * 认不出的键忽略（主题另有 `you-brain:set-theme`）。
 */
export function applyShellPref(key: string, value: string): void {
  switch (key) {
    case DECK_RENDERER_KEY:
      setDeckRenderer(parseDeckRenderer(value));
      return;
    case TODOS_RENDERER_KEY:
      setTodosRenderer(parseTodosRenderer(value));
      return;
    case SETTINGS_RENDERER_KEY:
      setSettingsRenderer(parseSettingsRenderer(value));
      return;
    case TODAY_RENDERER_KEY:
      setTodayRenderer(parseTodayRenderer(value));
      return;
    case SEARCH_RENDERER_KEY:
      setSearchRenderer(parseSearchRenderer(value));
      return;
    case STATUS_RENDERER_KEY:
      setStatusRenderer(parseStatusRenderer(value));
      return;
    case TOPICS_RENDERER_KEY:
      setTopicsRenderer(parseTopicsRenderer(value));
      return;
    case DECK_VIEW_ENABLED_KEYS.dsh:
      setDeckViewEnabled("dsh", value !== "0");
      return;
    case DECK_VIEW_ENABLED_KEYS.muse:
      setDeckViewEnabled("muse", value !== "0");
      return;
    case QUOTA_DISPLAY_KEY:
      prefs.setItem(key, value);
      return;
    case TERMINAL_NOTIFY_KEY:
      // 空值表示原生设置页删掉了这个键（回到默认的开）。
      if (value === "") prefs.removeItem(key);
      else prefs.setItem(key, value);
      return;
    default:
  }
}
