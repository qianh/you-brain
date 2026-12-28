import { expect, test } from "bun:test";
import { glassPixelScale, paneRegion } from "../../src/components/content-glass.js";

test("玻璃高光在常用 Retina 窗口按原生像素渲染，超大画布限制在 4K 预算内", () => {
  expect(glassPixelScale(1640, 953, 2)).toBe(2);
  expect(glassPixelScale(1920, 1080, 2)).toBe(2);
  expect(glassPixelScale(1640, 953, 1)).toBe(1);
  expect(glassPixelScale(1440, 900, 1.5)).toBe(1.5);
  expect(glassPixelScale(2560, 1440, 2)).toBe(1.5);
  expect(glassPixelScale(3840, 2160, 2)).toBe(1);
});

const view = { left: 280, top: 64, right: 1280, bottom: 764 };
const pixels = { width: 1500, height: 1050 };

test("玻璃和内容用同一组 CSS 坐标，裁剪区域适配像素密度和 WebGL 的左下原点", () => {
  const rect = { left: 300, top: 94, right: 700, bottom: 294 };
  expect(paneRegion(view, rect, 19, pixels, [])).toEqual({
    panel: [20, 30, 400, 200],
    scissor: [30, 705, 600, 300],
    radius: 19,
  });
});

test("滚出视口或被提醒列表裁掉时保留完整弧度，裁剪线不产生新高光", () => {
  const rect = { left: 1000, top: -190, right: 1310, bottom: 492 };
  const column = { left: 980, top: 75, right: 1250, bottom: 430 };
  const list = { left: 984, top: 104, right: 1270, bottom: 512 };
  expect(paneRegion(view, rect, 19, pixels, [column, list])).toEqual({
    panel: [720, -254, 310, 682],
    scissor: [1080, 501, 375, 489],
    radius: 19,
  });
});

test("长页只画可见部分，隐藏页和滚动容器外的卡片不画", () => {
  const rect = { left: 280, top: -5200, right: 1280, bottom: 8660 };
  expect(paneRegion(view, rect, 19, pixels, [])?.scissor).toEqual([0, 0, 1500, 1050]);
  expect(paneRegion(view, { ...rect, bottom: 64 }, 19, pixels, [])).toBeNull();
  expect(paneRegion(view, { ...rect, right: 280 }, 19, pixels, [])).toBeNull();
  expect(paneRegion(view, { ...rect, top: 410 }, 19, pixels, [{ ...view, bottom: 390 }])).toBeNull();
});

test("并排卡片共享同一个取整边界，极矮卡片的圆角不超过高度的一半", () => {
  const rect = { left: 280, top: 64, right: 520.5, bottom: 84 };
  const a = paneRegion(view, rect, 19, pixels, [])!;
  const b = paneRegion(view, { ...rect, left: rect.right, right: 880 }, 19, pixels, [])!;
  expect(a.scissor[0] + a.scissor[2]).toEqual(b.scissor[0]);
  expect(a.radius).toBe(10);
});
