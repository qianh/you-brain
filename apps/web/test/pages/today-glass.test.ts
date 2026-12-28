import { expect, test } from "bun:test";
import { photoFrame } from "../../src/pages/today/glass.js";
import { sessionActivity } from "../../src/pages/today/model.js";

test("窄屏按高度裁切雪景，宽屏按宽度裁切，两者都与底图居中对齐", () => {
  expect(photoFrame("rain", 300, 270, 1600, 900)).toEqual({ width: 480, height: 270, shift: 0 });
  expect(photoFrame("rain", 640, 240, 1600, 900)).toEqual({ width: 640, height: 360, shift: 0 });
});

test("水波采样与背景使用相同的右移和缩放，照片覆盖两个边缘", () => {
  for (const [width, height] of [[234, 280], [710, 305], [368, 250]] as const) {
    const photo = photoFrame("water", width, height, 1360, 765);
    expect(photo.width).toBeCloseTo(Math.max(width, height * 16 / 9) * 1.16);
    expect(photo.shift).toBeCloseTo(width * 0.07);
    expect(photo.width - 2 * photo.shift).toBeGreaterThan(width);
    expect(photo.height).toBeGreaterThan(height);
  }
});

test("会话图按使用者时区累加，在最后一个有效时间桶截止，排除前后两天", () => {
  const sessions = [
    { sessionKey: "a", updatedAt: "2026-04-11T15:59:00Z" },
    { sessionKey: "b", updatedAt: "2026-04-11T16:01:00Z" },
    { sessionKey: "c", updatedAt: null, startedAt: "2026-04-11T18:04:00Z" },
    { sessionKey: "d", updatedAt: "2026-04-11T18:48:00Z" },
    { sessionKey: "e", updatedAt: "2026-04-12T16:00:00Z" },
    { sessionKey: "f", updatedAt: "invalid" },
  ];
  expect(sessionActivity(sessions, "2026-04-12", "Asia/Shanghai")).toEqual([
    { hour: 1, fraction: 1 / 3 },
    { hour: 2, fraction: 1 / 3 },
    { hour: 3, fraction: 1 },
  ]);
  expect(sessionActivity(sessions, "2026-04-13", "UTC")).toEqual([]);
  expect(sessionActivity([], "2026-04-12", "UTC")).toEqual([]);
});
