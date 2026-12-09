import { useEffect, useState } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

/**
 * 原生桌面壳里 TODO 页由谁画：网页（默认，验收通过前）或原生。
 * 只对原生桌面壳有意义；普通浏览器和旧桌面壳始终是网页。
 */
export type TodosRenderer = "native" | "web";

export const TODOS_RENDERER_KEY = "you-brain.native.todos";

const TODOS_RENDERER_CHANGED = "you-brain:todos-renderer-changed";

export function parseTodosRenderer(raw: string | null): TodosRenderer {
  return raw === "native" ? "native" : "web";
}

export function readTodosRenderer(): TodosRenderer {
  try {
    return parseTodosRenderer(prefs.getItem(TODOS_RENDERER_KEY));
  } catch {
    return "web";
  }
}

/** 存偏好、通知本页和外壳；外壳收到后立即换成对应的 TODO 页。 */
export function setTodosRenderer(next: TodosRenderer): void {
  try {
    prefs.setItem(TODOS_RENDERER_KEY, next);
  } catch {
    // 存不了也照样通知，本次运行内生效。
  }
  window.dispatchEvent(new CustomEvent(TODOS_RENDERER_CHANGED));
  postToShell({ type: "todos-renderer", value: next });
}

export function useTodosRenderer(): TodosRenderer {
  const [renderer, setRenderer] = useState(readTodosRenderer);
  useEffect(() => {
    const onChange = (): void => setRenderer(readTodosRenderer());
    window.addEventListener(TODOS_RENDERER_CHANGED, onChange);
    return () => window.removeEventListener(TODOS_RENDERER_CHANGED, onChange);
  }, []);
  return renderer;
}
