import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里话题册页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type TopicsRenderer = "native" | "web";

export const TOPICS_RENDERER_KEY = "you-brain.native.topics";

const TOPICS_RENDERER_CHANGED = "you-brain:topics-renderer-changed";

export function parseTopicsRenderer(raw: string | null): TopicsRenderer {
  return raw === "native" ? "native" : "web";
}

export function readTopicsRenderer(): TopicsRenderer {
  try {
    return parseTopicsRenderer(prefs.getItem(TOPICS_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的 话题册页。 */
export function setTopicsRenderer(next: TopicsRenderer): void {
  try {
    prefs.setItem(TOPICS_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(TOPICS_RENDERER_CHANGED));
  postToShell({ type: "topics-renderer", value: next });
}

export function useTopicsRenderer(): TopicsRenderer {
  const [renderer, setRenderer] = useState(readTopicsRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readTopicsRenderer());
    window.addEventListener(TOPICS_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(TOPICS_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
