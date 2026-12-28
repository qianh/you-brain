import { describe, expect, test } from "bun:test";

import { dshThemeMessage, isDshThemeRequest } from "../../src/lib/dsh-theme.js";

const URL_ = "http://127.0.0.1:4100/?token=x";
const frame = {} as Window;

describe("isDshThemeRequest", () => {
  test("接受当前 iframe 同源的主题请求", () => {
    expect(isDshThemeRequest({ source: frame, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme:request" } }, frame, URL_)).toBe(true);
  });

  test("拒绝别的窗口、别的源和其他消息", () => {
    expect(isDshThemeRequest({ source: {} as Window, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme:request" } }, frame, URL_)).toBe(false);
    expect(isDshThemeRequest({ source: frame, origin: "http://127.0.0.1:4101", data: { type: "u-brain:theme:request" } }, frame, URL_)).toBe(false);
    expect(isDshThemeRequest({ source: frame, origin: "http://127.0.0.1:4100", data: { type: "other" } }, frame, URL_)).toBe(false);
    expect(isDshThemeRequest({ source: frame, origin: "http://127.0.0.1:4100", data: { type: "u-brain:theme:request" } }, null, URL_)).toBe(false);
  });
});

test("dshThemeMessage", () => {
  expect(dshThemeMessage("dopamine")).toEqual({ type: "u-brain:theme", theme: "dopamine" });
  expect(dshThemeMessage("ebony").palette?.bg).toBe("#191918");
  expect(dshThemeMessage("porcelain").palette?.dark).toBe(false);
  expect(dshThemeMessage("light").palette).toBeUndefined();
});

test("Alma 只响应对应来源的画布握手", () => {
  const source = {} as Window;
  const origin = "http://127.0.0.1:4100";
  const type = "u-brain:alma-glass:request";
  const event = { source, origin, data: { type } };
  expect(isDshThemeRequest(event, source, origin, type)).toBe(true);
  expect(isDshThemeRequest(event, source, origin)).toBe(false);
  expect(isDshThemeRequest(event, source, "http://127.0.0.1:4101", type)).toBe(false);
  expect(isDshThemeRequest(event, {} as Window, origin, type)).toBe(false);
});
