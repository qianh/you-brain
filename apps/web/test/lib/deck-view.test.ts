import { describe, expect, test } from "bun:test";

import { DECK_VIEW_ENABLED_KEYS, deckViewEnabledIn, visibleDeckView } from "../../src/lib/deck-view.js";

describe("deck view enable switches", () => {
  test("DSH / Muse default to enabled and only an explicit \"0\" disables them; T3 is always on", () => {
    const stored = new Map<string, string>();
    const read = (key: string): string | null => stored.get(key) ?? null;
    expect(deckViewEnabledIn("dsh", read)).toBe(true);
    expect(deckViewEnabledIn("muse", read)).toBe(true);
    stored.set(DECK_VIEW_ENABLED_KEYS.dsh, "0");
    stored.set(DECK_VIEW_ENABLED_KEYS.muse, "1");
    expect(deckViewEnabledIn("dsh", read)).toBe(false);
    expect(deckViewEnabledIn("muse", read)).toBe(true);
    expect(deckViewEnabledIn("t3", () => "0")).toBe(true);
  });

  test("a disabled remembered page falls back to T3", () => {
    const onlyT3 = (view: string): boolean => view === "t3";
    expect(visibleDeckView("dsh", onlyT3)).toBe("t3");
    expect(visibleDeckView("muse", onlyT3)).toBe("t3");
    expect(visibleDeckView("muse", () => true)).toBe("muse");
  });
});
