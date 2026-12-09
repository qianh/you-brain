import { describe, expect, test } from "bun:test";

import { parseTodosRenderer } from "../../src/lib/todos-renderer.js";

describe("TODO renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseTodosRenderer(null)).toBe("web");
    expect(parseTodosRenderer("web")).toBe("web");
    expect(parseTodosRenderer("garbage")).toBe("web");
    expect(parseTodosRenderer("native")).toBe("native");
  });
});
