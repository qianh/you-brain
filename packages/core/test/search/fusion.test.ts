import { describe, expect, it } from "bun:test";

import { RRF_K, reciprocalRankFusion } from "../../src/search/search-service.js";

describe("reciprocalRankFusion", () => {
  it("两路都排第一时得分最高，只出现在一路时只算那一路", () => {
    expect(reciprocalRankFusion(0, 0)).toBeCloseTo(2 / (RRF_K + 1));
    expect(reciprocalRankFusion(undefined, 0)).toBeCloseTo(1 / (RRF_K + 1));
    expect(reciprocalRankFusion(undefined, undefined)).toBe(0);
  });

  it("两路都靠前胜过只在一路排第一", () => {
    expect(reciprocalRankFusion(3, 3)).toBeGreaterThan(reciprocalRankFusion(0, undefined));
  });
});
