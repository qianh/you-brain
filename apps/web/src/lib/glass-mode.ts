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
