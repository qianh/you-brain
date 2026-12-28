import { describe, expect, test } from "bun:test";

import { DECK_VIEW_ENABLED_KEYS } from "../../src/lib/deck-view.js";
import { applyShellPref } from "../../src/lib/shell-pref.js";

describe("shell pref sync", () => {
  test("ignores keys it does not own", () => {
    expect(() => applyShellPref("unknown", "x")).not.toThrow();
    expect(DECK_VIEW_ENABLED_KEYS.dsh).toBe("you-brain.deck.dsh-enabled");
  });
});
