import { expect, test } from "bun:test";

import { isFolderIcon } from "../../src/pages/knowledge/page-tree.js";

test("文件夹类 emoji 用自己的图标显示,其他 emoji 保持原样", () => {
  for (const icon of ["📁", "📂", "🗂️", "🗂", "🗃️"]) expect(isFolderIcon(icon)).toBe(true);
  for (const icon of ["📘", "🧩", "", null, undefined]) expect(isFolderIcon(icon)).toBe(false);
});
