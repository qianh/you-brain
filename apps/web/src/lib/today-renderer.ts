import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里今日页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type TodayRenderer = "native" | "web";

export const TODAY_RENDERER_KEY = "you-brain.native.today";

const TODAY_RENDERER_CHANGED = "you-brain:today-renderer-changed";

export function parseTodayRenderer(raw: string | null): TodayRenderer {
  return raw === "native" ? "native" : "web";
}

export function readTodayRenderer(): TodayRenderer {
  try {
    return parseTodayRenderer(prefs.getItem(TODAY_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的 今日页。 */
export function setTodayRenderer(next: TodayRenderer): void {
  try {
    prefs.setItem(TODAY_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(TODAY_RENDERER_CHANGED));
  postToShell({ type: "today-renderer", value: next });
}

export function useTodayRenderer(): TodayRenderer {
  const [renderer, setRenderer] = useState(readTodayRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readTodayRenderer());
    window.addEventListener(TODAY_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(TODAY_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
