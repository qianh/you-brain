import { describe, expect, test } from "bun:test";

import { parseSettingsRenderer } from "../../src/lib/settings-renderer.js";

describe("Settings renderer preference", () => {
  test("stays on the web page until native is chosen explicitly", () => {
    expect(parseSettingsRenderer(null)).toBe("web");
    expect(parseSettingsRenderer("web")).toBe("web");
    expect(parseSettingsRenderer("garbage")).toBe("web");
    expect(parseSettingsRenderer("native")).toBe("native");
  });
});
