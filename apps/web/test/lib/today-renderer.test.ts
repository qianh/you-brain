import { describe, expect, test } from "bun:test";

import { parseTodayRenderer } from "../../src/lib/today-renderer.js";

describe("Today renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseTodayRenderer(null)).toBe("web");
    expect(parseTodayRenderer("web")).toBe("web");
    expect(parseTodayRenderer("garbage")).toBe("web");
    expect(parseTodayRenderer("native")).toBe("native");
  });
});
