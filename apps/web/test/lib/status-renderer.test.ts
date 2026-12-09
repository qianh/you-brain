import { describe, expect, test } from "bun:test";

import { parseStatusRenderer } from "../../src/lib/status-renderer.js";

describe("Status renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseStatusRenderer(null)).toBe("web");
    expect(parseStatusRenderer("web")).toBe("web");
    expect(parseStatusRenderer("garbage")).toBe("web");
    expect(parseStatusRenderer("native")).toBe("native");
  });
});
