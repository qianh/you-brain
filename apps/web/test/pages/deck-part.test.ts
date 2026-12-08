import { describe, expect, it } from "bun:test";

import { parseDeckPartCommand } from "../../src/pages/deck-part.js";

describe("parseDeckPartCommand", () => {
  it("只认外壳会发的几条指令", () => {
    expect(parseDeckPartCommand("muse-settings")).toBe("muse-settings");
    expect(parseDeckPartCommand("muse-reconnect")).toBe("muse-reconnect");
    expect(parseDeckPartCommand("reload")).toBe("reload");
    expect(parseDeckPartCommand("other")).toBeNull();
    expect(parseDeckPartCommand(null)).toBeNull();
  });
});
