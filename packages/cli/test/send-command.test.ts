import { expect, it } from "bun:test";

import { pickPhone } from "../src/send-command.js";

const vivo = { id: "android-1", name: "我的 vivo", online: true };
const pad = { id: "android-2", name: "平板", online: false };

it("只有一台手机时自动选，多台时必须指定", () => {
  expect(pickPhone([vivo], undefined)).toBe(vivo);
  expect(() => pickPhone([vivo, pad], undefined)).toThrow("--to");
  expect(() => pickPhone([], undefined)).toThrow("没有已入网的手机");
});

it("按名称或 id 精确匹配，不猜", () => {
  expect(pickPhone([vivo, pad], "平板")).toBe(pad);
  expect(pickPhone([vivo, pad], "android-1")).toBe(vivo);
  expect(() => pickPhone([vivo, pad], "vivo")).toThrow("找不到");
  expect(() => pickPhone([vivo, { ...pad, name: vivo.name }], vivo.name)).toThrow("设备 id");
});
