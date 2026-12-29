import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { byCategory, DiskOverview } from "../../../src/pages/settings/storage.js";

test("容量来自整盘而非候选项之和，额外磁盘分开展示", () => {
  const html = renderToStaticMarkup(<DiskOverview report={{
    scanId: "fixture", phase: "ready", analyzing: false, groups: [], partial: false,
    candidates: [], removed: 0, released: 0, skipped: 0,
    volumes: [{ mount: "/", total: 500e9, free: 125e9 }, { mount: "/Volumes/Test", total: 2e12, free: 1e12 }],
  }} />);
  for (const text of ["500 GB", "125 GB", "375 GB", "75.0%", "/Volumes/Test", "2 TB"]) expect(html).toContain(text);
});

test("候选项按占用从大到小分组，保留扫描时的选择编号", () => {
  const groups = byCategory([
    { id: 0, category: "日志", name: "a", bytes: 20 },
    { id: 1, category: "缓存", name: "b", bytes: 10 },
    { id: 2, category: "缓存", name: "c", bytes: 40 },
  ]);
  expect(groups.map(g => g.size)).toEqual([50, 20]);
  expect(groups[0]?.items.map(i => i.id)).toEqual([2, 1]);
});

import { selectRows } from "../../../src/pages/settings/disk-manager.js";

test("跨页选择父目录时不重复计算子文件，同名的兄弟目录独立保留，受保护项不可选", () => {
  const entry = { id: 50_000, label: "app", name: "~/Library/Caches/app", risk: "cache" as const,
    directory: true, category: "应用缓存", modified: 0, bytes: 9000 };
  const child = { ...entry, id: 1, name: entry.name + "/data", directory: false };
  const other = { ...entry, id: 50_001, name: entry.name + "-other" };
  const chosen = selectRows([child, other], [entry, { ...entry, name: "/private", risk: "protected" }], true);
  expect(chosen).toEqual([other, entry]);
  expect(selectRows(chosen, [child], true)).toEqual(chosen);
  expect(selectRows(chosen, [entry], false)).toEqual([other]);
});
