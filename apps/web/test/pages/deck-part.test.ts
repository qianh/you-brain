import { describe, expect, it } from "bun:test";

import { parseDeckPartCommand, parseReferenceMode } from "../../src/pages/deck-part.js";

describe("parseDeckPartCommand", () => {
  it("只认外壳会发的几条指令", () => {
    expect(parseDeckPartCommand("muse-settings")).toBe("muse-settings");
    expect(parseDeckPartCommand("muse-reconnect")).toBe("muse-reconnect");
    expect(parseDeckPartCommand("reload")).toBe("reload");
    expect(parseDeckPartCommand("other")).toBeNull();
    expect(parseDeckPartCommand(null)).toBeNull();
  });
});

describe("parseReferenceMode", () => {
  it("没写或不认识时按终端处理", () => {
    expect(parseReferenceMode("t3")).toBe("t3");
    expect(parseReferenceMode("t3-insert")).toBe("t3-insert");
    expect(parseReferenceMode("terminal")).toBe("terminal");
    expect(parseReferenceMode(null)).toBe("terminal");
    expect(parseReferenceMode("x")).toBe("terminal");
  });
});
