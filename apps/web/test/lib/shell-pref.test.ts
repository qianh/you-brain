import { describe, expect, test } from "bun:test";

import { DECK_VIEW_ENABLED_KEYS } from "../../src/lib/deck-view.js";
import { prefs } from "../../src/lib/prefs.js";
import { applyShellPref } from "../../src/lib/shell-pref.js";
import { TERMINAL_NOTIFY_KEY } from "../../src/lib/terminal-notify.js";

describe("shell pref sync", () => {
  test("ignores keys it does not own", () => {
    expect(() => applyShellPref("unknown", "x")).not.toThrow();
    expect(DECK_VIEW_ENABLED_KEYS.dsh).toBe("you-brain.deck.dsh-enabled");
  });

  test("terminal notify: a value is stored, an empty value removes the key", () => {
    applyShellPref(TERMINAL_NOTIFY_KEY, "0");
    expect(prefs.getItem(TERMINAL_NOTIFY_KEY)).toBe("0");
    applyShellPref(TERMINAL_NOTIFY_KEY, "");
    expect(prefs.getItem(TERMINAL_NOTIFY_KEY)).toBeNull();
  });
});
