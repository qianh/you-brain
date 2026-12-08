import { describe, expect, test } from "bun:test";

import { readEmbedded } from "../../src/lib/embedded.js";

describe("readEmbedded", () => {
  test("only the native shell's flag turns embedded mode on", () => {
    expect(readEmbedded("?embedded=1")).toBe(true);
    expect(readEmbedded("?pane=3&embedded=1")).toBe(true);
    expect(readEmbedded("")).toBe(false);
    expect(readEmbedded("?embedded=0")).toBe(false);
    expect(readEmbedded("?embedded")).toBe(false);
  });
});
