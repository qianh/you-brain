import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里状态页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type StatusRenderer = "native" | "web";

export const STATUS_RENDERER_KEY = "you-brain.native.status";

const STATUS_RENDERER_CHANGED = "you-brain:status-renderer-changed";

export function parseStatusRenderer(raw: string | null): StatusRenderer {
  return raw === "native" ? "native" : "web";
}

export function readStatusRenderer(): StatusRenderer {
  try {
    return parseStatusRenderer(prefs.getItem(STATUS_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的状态页。 */
export function setStatusRenderer(next: StatusRenderer): void {
  try {
    prefs.setItem(STATUS_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(STATUS_RENDERER_CHANGED));
  postToShell({ type: "status-renderer", value: next });
}

export function useStatusRenderer(): StatusRenderer {
  const [renderer, setRenderer] = useState(readStatusRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readStatusRenderer());
    window.addEventListener(STATUS_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(STATUS_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
