import { describe, expect, it } from "bun:test";

import { parseDeckRenderer, webDrawsDeck } from "../../src/lib/deck-renderer.js";

describe("deck renderer", () => {
  it("只有明确选了网页才算网页", () => {
    expect(parseDeckRenderer("web")).toBe("web");
    expect(parseDeckRenderer("native")).toBe("native");
    expect(parseDeckRenderer(null)).toBe("native");
    expect(parseDeckRenderer("x")).toBe("native");
  });

  it("原生壳里选原生时网页不画指挥台，其余情况照常画", () => {
    expect(webDrawsDeck(true, "native")).toBe(false);
    expect(webDrawsDeck(true, "web")).toBe(true);
    expect(webDrawsDeck(false, "native")).toBe(true);
    expect(webDrawsDeck(false, "web")).toBe(true);
  });
});
