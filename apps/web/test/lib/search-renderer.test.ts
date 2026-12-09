import { describe, expect, test } from "bun:test";

import { parseSearchRenderer } from "../../src/lib/search-renderer.js";

describe("Search renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseSearchRenderer(null)).toBe("web");
    expect(parseSearchRenderer("web")).toBe("web");
    expect(parseSearchRenderer("garbage")).toBe("web");
    expect(parseSearchRenderer("native")).toBe("native");
  });
});
