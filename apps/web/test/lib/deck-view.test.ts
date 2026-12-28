import { describe, expect, test } from "bun:test";

import { DECK_VIEWS, DECK_VIEW_ENABLED_KEYS, deckViewHref, deckViewEnabledIn, visibleDeckView } from "../../src/lib/deck-view.js";

describe("deck view enable switches", () => {
  test("missions is the first tab and is available even when optional tabs are disabled", () => {
    expect(DECK_VIEWS.map(item => item.value)).toEqual(["missions", "t3", "dsh", "muse"]);
    expect(DECK_VIEWS[0].label).toBe("Alma");
    expect(deckViewEnabledIn("missions", () => "0")).toBe(true);
    expect(deckViewHref("missions")).toBe("/deck?view=missions");
  });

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

  test("a disabled remembered page falls back to missions", () => {
    const alwaysOn = (view: string): boolean => view === "t3" || view === "missions";
    expect(visibleDeckView("dsh", alwaysOn)).toBe("missions");
    expect(visibleDeckView("muse", alwaysOn)).toBe("missions");
    expect(visibleDeckView("muse", () => true)).toBe("muse");
  });
});
