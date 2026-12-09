import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里搜索页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type SearchRenderer = "native" | "web";

export const SEARCH_RENDERER_KEY = "you-brain.native.search";

const SEARCH_RENDERER_CHANGED = "you-brain:search-renderer-changed";

export function parseSearchRenderer(raw: string | null): SearchRenderer {
  return raw === "native" ? "native" : "web";
}

export function readSearchRenderer(): SearchRenderer {
  try {
    return parseSearchRenderer(prefs.getItem(SEARCH_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的搜索页。 */
export function setSearchRenderer(next: SearchRenderer): void {
  try {
    prefs.setItem(SEARCH_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(SEARCH_RENDERER_CHANGED));
  postToShell({ type: "search-renderer", value: next });
}

export function useSearchRenderer(): SearchRenderer {
  const [renderer, setRenderer] = useState(readSearchRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readSearchRenderer());
    window.addEventListener(SEARCH_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(SEARCH_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
