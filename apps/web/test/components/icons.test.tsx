import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";

import { BrandMark } from "../../src/components/icons.js";
import artwork from "../../src/components/icon-markup.json";

describe("BrandMark", () => {
  test("uses the optical size of the loop mark and preserves its counter", () => {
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

  test("keeps the Android vectors and browser favicon in sync with the shared artwork", () => {
    const apps = new URL("../../../", import.meta.url);
    for (const [name, variant] of [["ic_brand", "symbol"], ["ic_notification", "small"]] as const) {
      const drawable = new URL(`android/app/src/main/res/drawable/${name}.xml`, apps);
      expect(readFileSync(drawable, "utf8")).toContain(`android:pathData="${artwork.brand[variant]}"`);
    }
    const favicon = readFileSync(new URL("desktop/src-tauri/icons/32x32.png", apps)).toString("base64");
    expect(readFileSync(new URL("web/index.html", apps), "utf8")).toContain(`data:image/png;base64,${favicon}`);
  });
});
