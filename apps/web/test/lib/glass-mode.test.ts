import { expect, test } from "bun:test";
import { GLASS_MODE_KEY, parseGlassMode, readGlassMode, setGlassMode } from "../../src/lib/glass-mode.js";
import { isPrefKey, prefs } from "../../src/lib/prefs.js";
import { applyShellPref } from "../../src/lib/shell-pref.js";

test("玻璃材质对旧偏好和未知值回退到毛玻璃", () => {
  expect(isPrefKey(GLASS_MODE_KEY)).toBe(true);
  expect(parseGlassMode(null)).toBe("frosted");
  expect(parseGlassMode("unknown")).toBe("frosted");
  expect(parseGlassMode("liquid")).toBe("liquid");
});

test("网页和原生设置共用材质偏好，切换不改变配色", () => {
  const theme = prefs.getItem("you-brain-theme");
  const before = prefs.getItem(GLASS_MODE_KEY);
  try {
    setGlassMode("liquid");
    expect(prefs.getItem(GLASS_MODE_KEY)).toBe("liquid");
    applyShellPref(GLASS_MODE_KEY, "frosted");
    expect(readGlassMode()).toBe("frosted");
    // 原生已负责持久化，回传事件不触发第二次延迟写入。
    expect(prefs.getItem(GLASS_MODE_KEY)).toBe("liquid");
    expect(prefs.getItem("you-brain-theme")).toBe(theme);
  } finally {
    if (before === null) prefs.removeItem(GLASS_MODE_KEY);
    else prefs.setItem(GLASS_MODE_KEY, before);
  }
});
