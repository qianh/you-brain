import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app.js";
import { initGlassMode } from "./lib/glass-mode.js";
import "./styles/index.css";

// WKWebView 对未知媒体特性的否定查询也会返回 false。只在明确要求简化时关闭玻璃。
const simplified = window.matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active)");
let nativeGlass = (window as Window & { __UB_NATIVE_GLASS__?: boolean }).__UB_NATIVE_GLASS__;
const syncTransparency = () => {
  document.documentElement.toggleAttribute("data-native-glass", nativeGlass !== undefined);
  document.documentElement.toggleAttribute("data-reduce-transparency", nativeGlass === false || simplified.matches);
};
syncTransparency();
initGlassMode();
simplified.addEventListener("change", syncTransparency);
window.addEventListener("you-brain:transparency", (event) => {
  const enabled = (event as CustomEvent<unknown>).detail;
  if (nativeGlass === undefined || typeof enabled !== "boolean") return;
  nativeGlass = enabled;
  syncTransparency();
});

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
