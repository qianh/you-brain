import { useSyncExternalStore } from "react";

import { postToShell } from "./embedded.js";
import { prefs } from "./prefs.js";

export const GLASS_MODE_KEY = "you-brain.glass-mode";
export type GlassMode = "frosted" | "liquid";

export function parseGlassMode(value: string | null): GlassMode {
  return value === "liquid" ? "liquid" : "frosted";
}

let current = parseGlassMode(prefs.getItem(GLASS_MODE_KEY));
export const readGlassMode = () => current;
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useGlassMode() {
  return useSyncExternalStore(subscribe, readGlassMode, readGlassMode);
}

export function applyGlassMode(mode: GlassMode) {
  if (typeof document !== "undefined") document.documentElement.dataset.glass = mode;
  if (current === mode) return;
  current = mode;
  for (const notify of listeners) notify();
}

export function setGlassMode(mode: GlassMode) {
  if (current === mode) return;
  prefs.setItem(GLASS_MODE_KEY, mode);
  applyGlassMode(mode);
  postToShell({ type: "glass-mode", value: mode });
}

export function initGlassMode() {
  applyGlassMode(current);
}

// 本机图片由桌面壳绘制。网页只接收模式，避免把路径或图片写进可同步的 prefs。
type Wallpaper = "default" | "custom" | "off";
let wallpaper = typeof window === "undefined" ? undefined : (window as Window & { __UB_WALLPAPER__?: Wallpaper }).__UB_WALLPAPER__;
const wallpaperListeners = new Set<() => void>();
function subscribeWallpaper(notify: () => void) {
  wallpaperListeners.add(notify);
  return () => { wallpaperListeners.delete(notify); };
}
const readWallpaper = () => wallpaper;
export function useWallpaper() {
  return useSyncExternalStore(subscribeWallpaper, readWallpaper, readWallpaper);
}
if (wallpaper !== undefined) {
  document.documentElement.dataset.wallpaper = wallpaper;
  window.addEventListener("you-brain:wallpaper", (event) => {
    const mode = (event as CustomEvent<unknown>).detail;
    if (mode === wallpaper || (mode !== "default" && mode !== "custom" && mode !== "off")) return;
    wallpaper = mode;
    document.documentElement.dataset.wallpaper = mode;
    for (const notify of wallpaperListeners) notify();
  });
}
