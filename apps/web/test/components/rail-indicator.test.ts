import { expect, test } from "bun:test";
import { railSlide } from "../../src/components/rail-indicator.js";

test("侧栏滚动后，首尾两帧仍对齐容器内的原位置和目标", () => {
  const frames = railSlide({ top: 10, height: 40 }, { top: 142, height: 40 }, -18);
  expect(frames[0]).toEqual({ top: 28, height: 40 });
  expect(frames.at(-1)).toEqual({ top: 160, height: 40 });
});

test("向下和向上的移动互为镜像，起步时前缘先走，后缘延迟收拢", () => {
  const down = railSlide({ top: 0, height: 40 }, { top: 120, height: 40 }, 0);
  const up = railSlide({ top: 120, height: 40 }, { top: 0, height: 40 }, 0);
  for (const [i, frame] of down.entries()) {
    expect(frame.height).toBeCloseTo(up[i]!.height);
    expect(frame.top + frame.height + up[i]!.top).toBeCloseTo(160);
  }
  expect(down[2]!.height).toBeGreaterThan(60);
  expect(down[5]!.top + down[5]!.height).toBeGreaterThanOrEqual(160);
  expect(down[5]!.top).toBeLessThan(105);
});

test("滑动中折返不跳变，跨到最远的设置项也限制拉伸幅度", () => {
  const previous = { top: 212, height: 56 };
  const frames = railSlide(previous, { top: 48, height: 36 }, 17);
  expect(frames[0]).toEqual({ top: 195, height: 56 });
  expect(frames.at(-1)).toEqual({ top: 31, height: 36 });
  const far = railSlide({ top: 14, height: 42 }, { top: 640, height: 42 }, 0);
  expect(Math.max(...far.map(f => f.height))).toBeLessThan(42 * 2.6);
});

test("重复聚焦同一项不会产生拉伸", () => {
  const row = { top: 32, height: 40 };
  for (const frame of railSlide(row, row, 0)) {
    expect(frame.height).toBeCloseTo(row.height);
    expect(frame.top).toBeCloseTo(row.top);
  }
});
