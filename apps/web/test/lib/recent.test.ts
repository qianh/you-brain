import { describe, expect, test } from "bun:test";

import { touchRecent } from "../../src/lib/recent.js";

describe("touchRecent", () => {
  test("moves the item to the end and keeps only the most recent ones", () => {
    expect(touchRecent(["a", "b"], "c", 2)).toEqual(["b", "c"]);
    expect(touchRecent(["a", "b", "c"], "a", 3)).toEqual(["b", "c", "a"]);
  });

  test("returns the same list when the item is already the latest", () => {
    const list = ["a", "b"];
    expect(touchRecent(list, "b", 2)).toBe(list);
  });
});
