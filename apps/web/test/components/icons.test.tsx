import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { BrandMark } from "../../src/components/icons.js";
import artwork from "../../src/components/icon-markup.json";

describe("BrandMark", () => {
  test("preserves the two cutouts and selects the drawing for each size", () => {
    for (const [size, variant] of [[15, "micro"], [16, "micro"], [22, "small"], [32, "small"], [48, "symbol"]] as const) {
      const html = renderToStaticMarkup(<BrandMark size={size} />);
      expect(html).toContain(`width="${size}"`);
      expect(html).toContain(`height="${size}"`);
      expect(html).toContain(variant === "micro" ? 'viewBox="0 0 16 16"' : 'viewBox="0 0 100 100"');
      expect(html).toContain(`d="${artwork.brand[variant]}"`);
      expect(html).toContain('fill="currentColor"');
      expect(html).toContain('fill-rule="evenodd"');
      expect(html).toContain('aria-hidden="true"');
    }
  });

  test("provides an accessible wordmark for the expanded sidebar", () => {
    const html = renderToStaticMarkup(<BrandMark size={23} label="U-Brain" />);
    expect(html).toContain('aria-label="U-Brain"');
    expect(html).toContain('viewBox="0 0 388 100"');
    expect(html).toContain(artwork.brand.word);
    expect(html).not.toContain("aria-hidden");
  });
});
