import { useEffect, type RefObject } from "react";
import { parseGlassMode } from "./glass-mode.js";
import { dshThemeMessage, isDshThemeRequest } from "./dsh-theme.js";
import { isDarkTheme, parseThemeChoice } from "./theme.js";

// 各常驻页面分别握手。读取宿主实际绘制的主题和材质，系统关闭透明度时也能同步。
export function useDeckTheme(frame: RefObject<HTMLIFrameElement | null>, url: string | null, alma = false) {
  useEffect(() => {
    if (!url) return;
    const origin = new URL(url).origin;
    const root = document.documentElement;
    const send = () => {
      const theme = parseThemeChoice(root.dataset.theme ?? null);
      if (!theme || theme === "system") return;
      const glass = root.hasAttribute("data-reduce-transparency") ? "off" : parseGlassMode(root.dataset.glass ?? null);
      const message = alma
        ? { type: "u-brain:alma-glass", glass, dark: isDarkTheme(theme) }
        : { ...dshThemeMessage(theme), glass };
      frame.current?.contentWindow?.postMessage(message, origin);
    };
    const receive = (event: MessageEvent) => {
      const type = alma ? "u-brain:alma-glass:request" : "u-brain:theme:request";
      if (isDshThemeRequest(event, frame.current?.contentWindow, url, type)) send();
    };
    const observer = new MutationObserver(send);
    observer.observe(root, { attributeFilter: ["data-theme", "data-glass", "data-reduce-transparency"] });
    window.addEventListener("message", receive);
    send();
    return () => {
      observer.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [frame, url, alma]);
}
