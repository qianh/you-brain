import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里设置页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type SettingsRenderer = "native" | "web";

export const SETTINGS_RENDERER_KEY = "you-brain.native.settings";

const SETTINGS_RENDERER_CHANGED = "you-brain:settings-renderer-changed";

export function parseSettingsRenderer(raw: string | null): SettingsRenderer {
  return raw === "native" ? "native" : "web";
}

export function readSettingsRenderer(): SettingsRenderer {
  try {
    return parseSettingsRenderer(prefs.getItem(SETTINGS_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的 设置页。 */
export function setSettingsRenderer(next: SettingsRenderer): void {
  try {
    prefs.setItem(SETTINGS_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(SETTINGS_RENDERER_CHANGED));
  postToShell({ type: "settings-renderer", value: next });
}

export function useSettingsRenderer(): SettingsRenderer {
  const [renderer, setRenderer] = useState(readSettingsRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readSettingsRenderer());
    window.addEventListener(SETTINGS_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(SETTINGS_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
