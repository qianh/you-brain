import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { byCategory, DiskOverview, SmartCleanup, smartPlan } from "../../../src/pages/settings/storage.js";
import { reviewGroups, selectRows } from "../../../src/pages/settings/disk-manager.js";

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

const files = [
  { id: 6, smart: true, category: "T3 静态缓存", name: "~/cache/a", bytes: 1000 },
  { id: 3, smart: true, category: "T3 静态缓存", name: "~/cache/b", bytes: 2000 },
  { id: 8, smart: true, category: "npm 历史日志", name: "~/cache-logs/c", bytes: 5000 },
  { id: 1, smart: false, category: "下载目录的旧安装包", name: "~/Downloads/install.pkg", bytes: 100000 },
  { id: 2, category: "T3 静态缓存", name: "~/legacy", bytes: 6000 },
];

test("智能清理按后台规则默认选中，排除项换编号仍保留，手动清单的目录和文件不参与", () => {
  const all = smartPlan(files, new Set(), []);
  expect(all.amount).toBe(8000);
  expect(all.selected).toEqual(new Set([6, 3, 8]));
  const excluded = new Set(["~/cache/b"]);
  const refreshed = smartPlan(files.map(item => ({ ...item, id: item.id + 20 })), excluded, []);
  expect(refreshed.selected).toEqual(new Set([26, 28]));
  expect(refreshed.amount).toBe(6000);
  expect(smartPlan(files, excluded, [{ name: "~/cache" }]).selected).toEqual(new Set([8]));
  expect(smartPlan(files, excluded, [{ name: "~/cache-logs/c" }]).selected).toEqual(new Set([6]));
});

test("扫描到推荐项即能一键清理，未选、正在清理和失效状态禁用操作", () => {
  const render = (phase: "ready" | "cleaning", excluded: string[] = [], error = "") => renderToStaticMarkup(
    <SmartCleanup report={{
      scanId: "test", phase, analyzing: true, partial: false, candidates: files, groups: [], volumes: [],
      released: 0, removed: 0, skipped: 0,
    }} manual={[]} excluded={new Set(excluded)} toggle={() => {}} clean={() => { throw Error("渲染不能触发清理"); }} error={error} />,
  );
  const html = render("ready");
  expect(html).toContain("8 KB");
  expect(html).toContain("一键清理");
  expect(html).not.toContain("下载目录的旧安装包");
  expect(html).not.toContain("disabled");
  expect(html.match(/checked=""/g)).toHaveLength(2);
  expect(render("ready", files.map(item => item.name))).toContain("disabled");
  expect(render("cleaning")).toContain("disabled");
  expect(render("ready", [], "过期")).toContain("disabled");
});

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

test("备份按整组排序，重复下载从其他入口再次选择也会保留原件", () => {
  const original = { id: 50001, label: "a.dmg", bytes: 600, name: "~/Downloads/a.dmg", category: "安装包与压缩包",
    risk: "review" as const, directory: false, modified: 10 };
  const copy = { ...original, id: 50002, name: "~/Downloads/b.dmg", original: "a.dmg" };
  const backup = { ...original, id: 50003, name: "old", category: "旧版备份", bytes: 800 };
  const groups = reviewGroups([original, copy, backup, { ...backup, risk: "protected", bytes: 8000 }]);
  expect(groups.map(([name]) => name)).toEqual(["安装包与压缩包", "旧版备份"]);
  expect(selectRows([original], [copy], true)).toEqual([copy]);
  expect(selectRows([copy], [original], true)).toEqual([copy]);
  expect(selectRows([copy], [{ ...original, name: copy.name }], true)).toEqual([copy]);
});
