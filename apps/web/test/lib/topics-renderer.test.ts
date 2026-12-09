import { describe, expect, test } from "bun:test";

import { parseTopicsRenderer } from "../../src/lib/topics-renderer.js";

describe("Topics renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseTopicsRenderer(null)).toBe("web");
    expect(parseTopicsRenderer("web")).toBe("web");
    expect(parseTopicsRenderer("garbage")).toBe("web");
    expect(parseTopicsRenderer("native")).toBe("native");
  });
});
