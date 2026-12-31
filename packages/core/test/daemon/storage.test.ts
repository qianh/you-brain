import { expect, test } from "bun:test";
import { link, lstat, mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { platformPaths } from "../../src/domain/paths.js";
import { candidates, removeSelected, StorageAnalyzer, type StorageReport } from "../../src/daemon/storage.js";

import { DiskGroups, localVolumes } from "../../src/daemon/disk-usage.js";
import { startDaemonHttp } from "../../src/http/server.js";
import type { HttpDeps } from "../../src/http/deps.js";
const signal = new AbortController().signal;

test("应用内清理仅限 T3 缓存和已退出进程的过期临时文件", async () => {
  const home = await mkdtemp(join(tmpdir(), "ub-storage-"));
  try {
    await symlink(home, join(home, "alias"));
    const paths = platformPaths({ platform: "darwin", homeDir: join(home, "alias"), env: {} });
    const file = "f".repeat(64) + ".bin";
    const cache = join(paths.dataDir, "cache/t3-assets");
    const work = join(paths.dataDir, "tasks/worktrees/test");
    for (const dir of [work, cache, paths.outputDir, paths.modelCacheDir]) await mkdir(dir, { recursive: true });
    const old = join(cache, file + ".199999999.a.tmp");
    const live = join(cache, file + "." + process.pid + ".a.tmp");
    const asset = join(cache, file);
    const keep = [
      live,
      join(cache, file + ".199999999.b.tmp"),
      join(cache, "unknown.tmp"),
      join(work, file),
      join(paths.modelCacheDir, file),
      paths.stateFile,
      paths.searchIndexFile,
      paths.todayFile,
    ];
    for (const path of [old, asset, ...keep]) await writeFile(path, Buffer.alloc(8000, 8));
    for (const path of [old, live]) await utimes(path, 0, 0);
    await symlink(paths.stateFile, join(cache, "a".repeat(64) + ".bin"));
    await link(paths.stateFile, join(cache, "b".repeat(64) + ".bin"));
    const expected = ((await lstat(old)).blocks + (await lstat(asset)).blocks) * 512;
    expect(expected).toBeGreaterThan(0);
    const before = await candidates(home, paths.dataDir, true, signal);
    expect(before.entries.reduce((n, e) => n + e.item.bytes, 0)).toBe(expected);
    expect((await removeSelected(before.entries, [0, 1], signal)).released).toBe(expected);
    for (const path of keep) expect(await Bun.file(path).exists()).toBe(true);
    for (const path of [old, asset]) expect(await Bun.file(path).exists()).toBe(false);
    expect((await candidates(home, paths.dataDir, true, signal)).entries).toHaveLength(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("APFS 系统和数据卷只算一次，额外本机磁盘单列", () => {
  const root = { mount: "/", total: 102400, free: 10240 };
  expect(localVolumes([
    "/dev/disk3s1s1 100 10 10 50% /",
    "/dev/disk3s5 100 80 10 89% /System/Volumes/Data",
    "/dev/disk3s8 100 80 9 89% /Volumes/Shared",
    "/dev/disk4s1 200 50 150 25% /Volumes/Local Disk",
  ].join("\n"), root)).toEqual([root, { mount: "/Volumes/Local Disk", total: 204800, free: 153600 }]);
});

test("日志清理跳过项目和测试样本，遇到同名替换时不删除新文件或覆盖重建文件", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ub-rotate-")));
  const logs = join(home, "Library/Logs");
  const old = join(logs, "demo/current.log.1");
  const future = Date.now() + 31 * 86_400_000;
  const scan = () => candidates(home, join(home, "data"), true, signal, future);
  try {
    for (const path of [old, join(logs, "demo/fixtures/sample.log.1"), join(logs, "project/package.json"), join(logs, "project/sample.log.1")]) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, Buffer.alloc(8192, 1));
    }
    const first = await scan();
    expect(first.entries.map(e => e.path)).toEqual([old]);
    const replaced = await removeSelected(first.entries, [0], signal, () => future, async (source, staged) => {
      await rename(source, old + ".rotated");
      await writeFile(source, Buffer.alloc(8192, 2));
      await rename(source, staged);
    });
    expect(replaced).toMatchObject({ removed: 0, skipped: 1, retained: 0 });
    expect(await Bun.file(old).bytes()).toEqual(new Uint8Array(8192).fill(2));
    let backup = "";
    const raced = await removeSelected((await scan()).entries, [0], signal, () => future, async (source, staged) => {
      await writeFile(source, "changed");
      await rename(source, staged);
      await writeFile(source, "new file");
      backup = String(staged);
    });
    expect(raced).toMatchObject({ removed: 0, skipped: 1, retained: 1 });
    expect(await Bun.file(old).text()).toBe("new file");
    expect(await Bun.file(backup).text()).toBe("changed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("目录按层级扣除子目录，系统与未分类占用单独展示", () => {
  const disk = new DiskGroups("/Users/test", true);
  for (const line of [
    "20\t./Users/test/Library/Caches", "30\t./Users/test/Library",
    "5\t./Users/test/Downloads", "50\t./Users/test", "60\t./Users", "25\t./Applications",
  ]) disk.add(line);
  const groups = disk.groups(100 * 1024);
  expect(groups.reduce((sum, g) => sum + g.bytes, 0)).toBe(100 * 1024);
  expect(groups.find(g => g.label === "其他用户资源库")?.bytes).toBe(10 * 1024);
  expect(groups.find(g => g.label === "其他个人文件与项目")?.bytes).toBe(15 * 1024);
  expect(groups.find(g => g.label.includes("快照"))?.bytes).toBe(15 * 1024);
});

test("HTTP 扫描与选择清理只接受当次清单，跳过替换文件、硬链接、符号链接和未勾选项", async () => {
  const home = await mkdtemp(join(tmpdir(), "ub-disk-"));
  const data = join(home, "data");
  const prepare = async (name: string, old = true) => {
    const path = join(home, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, Buffer.alloc(8192, 1));
    if (old) await utimes(path, 0, 0);
    return path;
  };
  const cache = await prepare("Library/Caches/Homebrew/downloads/" + "a".repeat(64) + "--fixture");
  const logs = await prepare("Library/Logs/app/test.log.1.gz");
  const pkg = await prepare("Downloads/old.pkg");
  const replaced = await prepare("Downloads/changed.pkg");
  const recent = await prepare("Downloads/recent.pkg", false);
  const future = Date.now() + 31 * 86_400_000;
  await utimes(recent, future / 1000, future / 1000);
  // A copied installer with an old mtime but a current creation date is not old.
  expect((await candidates(home, data, true, signal)).entries).toHaveLength(0);
  const other = await prepare("Downloads/personal.pdf");
  await symlink(other, join(home, "Downloads/link.pkg"));
  await link(other, join(home, "Downloads/hard.pkg"));
  await symlink(join(home, "Downloads"), join(home, "Library/Logs/link"));
  await mkdir(data);
  const analyzer = new StorageAnalyzer(home, data, true, signal, { diskRoot: home, clock: () => future });
  const server = await startDaemonHttp({ dataDir: data, deps: {
    storage: action => analyzer.request(action),
  } as HttpDeps });
  const request = (path: string, body?: object) => fetch(server.baseUrl + "/api/storage" + path, {
    headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const ready = async () => {
    for (let i = 0; i < 150; i++) {
      const report = await (await request("?status=1")).json() as StorageReport;
      if (report.phase === "ready" && !report.analyzing) return report;
      await Bun.sleep(15);
    }
    throw new Error("scan timed out");
  };
  try {
    expect((await request("")).status).toBe(200);
    const report = await ready();
    expect(report.volumes[0]!.total).toBeGreaterThan(0);
    expect(report.candidates).toHaveLength(4);
    expect(report.groups.some(group => group.label === "下载")).toBe(true);
    expect(await (await request("")).json()).toHaveProperty("scanId", report.scanId);
    expect(JSON.stringify(report)).not.toContain(home);
    const scanId = report.scanId;
    const progress = await (await request("?status=1&scanId=" + scanId)).json();
    expect(progress).not.toHaveProperty("candidates");
    for (const body of [{}, { scanId, ids: [] }, { scanId, ids: [0], path: other }]) {
      expect((await request("/clean", body)).status).toBe(400);
    }
    expect((await request("/clean", { scanId, ids: [0, 99] })).status).toBe(409);
    const recommended = report.candidates.filter(item => item.smart);
    expect(recommended.map(item => item.category).sort()).toEqual(["Homebrew 下载缓存", "已轮转的应用日志"]);
    const installer = report.candidates.find(item => item.name.endsWith("old.pkg"))!;
    expect(installer.smart).toBe(false);
    expect((await request("/clean", { smart: true, scanId, ids: [recommended[0]!.id, installer.id] })).status).toBe(409);
    expect(await Bun.file(cache).exists()).toBe(true);
    await writeFile(replaced, "changed");
    await utimes(replaced, 0, 0);
    await rm(logs);
    await symlink(other, logs);
    const ids = report.candidates.filter(item => !item.name.endsWith("old.pkg")).map(item => item.id);
    expect((await request("/clean", { scanId, ids })).status).toBe(200);
    expect((await request("/clean", { scanId, ids })).status).toBe(409);
    const after = await ready();
    expect(after.removed).toBe(1);
    expect(after.groups.find(group => group.label === "应用缓存")?.bytes ?? 0)
      .toBeLessThan(report.groups.find(group => group.label === "应用缓存")!.bytes);
    expect(after.skipped).toBe(2);
    expect(after.released).toBeGreaterThan(0);
    expect(await Bun.file(cache).exists()).toBe(false);
    for (const path of [other, logs, pkg, recent, replaced]) expect(await Bun.file(path).exists()).toBe(true);
  } finally {
    await server.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("智能清理只处理当前扫描中获准的文件，保留排除项、变更项、手动目录和下载文件", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ub-smart-")));
  const home = join(root, "Users/test");
  const data = join(home, "Library/Application Support/you-brain");
  const assetDir = join(data, "cache/t3-assets");
  const paths = ["a", "b", "c"].map(key => join(assetDir, key.repeat(64) + ".bin"));
  const manual = ["Library/Caches/example/data", "Downloads/old.pkg", "Downloads/demo.dmg", "projects/demo/target/main"];
  const controller = new AbortController();
  const analyzer = new StorageAnalyzer(home, data, true, controller.signal, {
    diskRoot: root, desktop: true, clock: () => Date.now() + 31 * 86_400_000,
    trash: async () => { throw new Error("智能清理不使用废纸篓"); },
  });
  const server = await startDaemonHttp({ dataDir: root, deps: { storage: action => analyzer.request(action) } as HttpDeps });
  const request = (selection?: object) => fetch(server.baseUrl + (selection ? "/api/storage/clean" : "/api/storage"), {
    headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    ...(selection ? { method: "POST", body: JSON.stringify(selection) } : {}),
  });
  const ready = async () => {
    for (let i = 0; i < 150; i++) {
      const report = await (await request()).json() as StorageReport;
      if (report.phase === "ready") return report;
      await Bun.sleep(15);
    }
    throw new Error("scan timed out");
  };
  try {
    for (const file of [...paths, ...manual.map(name => join(home, name))]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, Buffer.alloc(8192, 1));
    }
    const { scanId, candidates } = await ready();
    expect(candidates).toHaveLength(3);
    expect(candidates.every(item => item.smart)).toBe(true);
    const [remove, keep, change] = paths.map(path => candidates.find(item => path.endsWith(item.name.slice(1)))!);
    const payload = { smart: true, scanId, ids: [remove!.id, change!.id] };
    const folder = (await analyzer.explore({ scanId, view: "junk" }))!.items.find(item => item.risk === "cache")!;
    expect((await request({ ...payload, trashIds: [folder.id] })).status).toBe(409);
    expect((await request({ ...payload, ids: [] })).status).toBe(400);
    expect((await request({ ...payload, ids: [keep!.id, keep!.id] })).status).toBe(409);
    await writeFile(paths[2]!, "new contents");
    expect((await request(payload)).status).toBe(200);
    expect((await request(payload)).status).toBe(409);
    const after = await ready();
    expect(after).toMatchObject({ removed: 1, released: remove!.bytes, skipped: 1 });
    expect(after.scanId).not.toBe(scanId);
    expect(await Bun.file(paths[0]!).exists()).toBe(false);
    for (const file of [...paths.slice(1), ...manual.map(name => join(home, name))]) expect(await Bun.file(file).exists()).toBe(true);
  } finally {
    controller.abort();
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("空间地图支持逐层查看，跨视图选择仅移动本次选中的可恢复项目", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ub-explore-")));
  const home = join(root, "Users/test");
  const bin = join(root, "fake-bin");
  const data = join(home, "Library/Application Support/you-brain");
  const prepare = async (name: string, size = 4096) => {
    const path = join(home, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, Buffer.alloc(size, 8));
    return path;
  };
  await mkdir(bin);
  await mkdir(data, { recursive: true });
  await prepare("projects/demo/node_modules/pkg/main.js", 1_200_000);
  await prepare("projects/demo/Cargo.toml");
  await prepare("projects/demo/target/debug/exe", 1_200_000);
  await prepare("projects/not-rust/target/keep");
  await prepare("Library/Caches/example/file", 2_000_000);
  await prepare("Library/Application Support/db/data.sqlite");
  await prepare("Library/Application Support/App/node_modules/plugin/index.js");
  await prepare("Downloads/project/.git/config");
  await prepare("Library/Containers/Docker/vm/Docker.raw", 1_100_000);
  await prepare("Downloads/sample.dmg", 1_300_000);
  const changed = await prepare("Downloads/replaced.zip");
  await prepare(".ssh/test");
  await prepare("Documents/notes.txt");
  await symlink(join(home, "Documents"), join(home, "Downloads/link"));
  await link(join(home, "Documents/notes.txt"), join(home, "Downloads/hard"));
  const analyzer = new StorageAnalyzer(home, data, true, signal, {
    diskRoot: root, desktop: true, trash: path => rename(path, join(bin, path.split("/").at(-1)!)),
  });
  const server = await startDaemonHttp({ dataDir: data, deps: {
    storage: action => analyzer.request(action),
    exploreStorage: q => analyzer.explore(q),
  } as HttpDeps });
  const ready = async () => {
    for (let i = 0; i < 150; i++) {
      const r = analyzer.request("status")!;
      if (r.phase === "ready" && !r.analyzing) return r;
      await Bun.sleep(15);
    }
    throw new Error("scan timed out");
  };
  try {
    analyzer.request("open");
    const { scanId } = await ready();
    const call = (body: object) => fetch(server.baseUrl + "/api/storage/explore", {
      method: "POST", headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
      body: JSON.stringify({ scanId, view: "folder", ...body }),
    });
    expect((await call({ path: home })).status).toBe(400);
    expect((await call({ id: 50000 })).status).toBe(409);
    const personal = await (await call({ category: "其他个人文件与项目" })).json() as {items: {id: number; name: string}[]};
    expect(personal.items.some(i => i.name === "~/Downloads")).toBe(false);
    const projects = personal.items.find(i => i.name === "~/projects")!;
    const demo = (await analyzer.explore({ scanId, view: "folder", id: projects.id }))!.items[0]!;
    const modules = (await analyzer.explore({ scanId, view: "folder", id: demo.id }))!.items.find(i => i.category === "项目依赖")!;
    const development = (await analyzer.explore({ scanId, view: "development" }))!.items;
    expect(development.some(i => i.id === modules.id)).toBe(true);
    expect(development.some(i => i.category === "Rust 构建产物")).toBe(true);
    expect(development.some(i => i.name.includes("not-rust"))).toBe(false);
    expect(development.some(i => i.name.includes("Application Support"))).toBe(false);
    await prepare("projects/demo/new.txt");
    expect((await call({ id: demo.id })).status).toBe(200);
    expect(development.find(i => i.name.endsWith("Docker.raw"))?.risk).toBe("protected");
    const downloads = (await analyzer.explore({ scanId, view: "folder", category: "下载" }))!.items;
    expect(downloads.some(i => i.name.endsWith("link"))).toBe(false);
    expect(downloads.find(i => i.name.endsWith("project"))?.risk).toBe("protected");
    const hard = downloads.find(i => i.name.endsWith("hard"))!;
    expect(hard.risk).toBe("protected");
    const junk = (await analyzer.explore({ scanId, view: "junk" }))!.items;
    const cache = junk.find(i => i.name.endsWith("Caches/example"))!;
    expect(cache.bytes).toBeGreaterThan(1_000_000);
    const child = (await analyzer.explore({ scanId, view: "folder", id: cache.id }))!.items[0]!;
    const zip = junk.find(i => i.name.endsWith("replaced.zip"))!;
    const dmg = junk.find(i => i.name.endsWith("sample.dmg"))!;
    const clean = (...trashIds: number[]) => analyzer.request({ scanId, ids: [], trashIds });
    expect(clean(hard.id)).toBeUndefined();
    expect(clean(cache.id, child.id)).toBeUndefined();
    expect(clean(999_999)).toBeUndefined();
    await writeFile(changed, "new contents");
    expect(clean(modules.id, dmg.id, zip.id)?.phase).toBe("cleaning");
    expect(clean(cache.id)).toBeUndefined();
    const after = await ready();
    expect(after.moved).toBe(2);
    expect(after.skipped).toBe(1);
    expect(await Bun.file(join(bin, "node_modules/pkg/main.js")).exists()).toBe(true);
    expect(await Bun.file(join(bin, "sample.dmg")).exists()).toBe(true);
    expect(await Bun.file(changed).exists()).toBe(true);
    expect(await Bun.file(join(home, "Library/Caches/example/file")).exists()).toBe(true);
    expect((await call({ id: cache.id })).status).toBe(409);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("Mac 按缓存格式和时效推荐，浏览器重开后跳过网页缓存，保留登录信息与活动文件", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ub-rules-")));
  const data = join(home, "data");
  const cache = "Library/Caches/";
  const chrome = cache + "Google/Chrome/Default/Cache/Cache_Data/";
  const names = [
    cache + "go-build/ab/" + "d".repeat(64) + "-d",
    ".npm/_cacache/content-v2/sha512/ca/fe/" + "c".repeat(124),
    ".cargo/registry/cache/index.crates.io-" + "a".repeat(16) + "/my-crate-1.2.3.crate",
    chrome + "a".repeat(16) + "_0",
    "Library/Application Support/Code/Code Cache/js/" + "c".repeat(16) + "_0",
    "Library/Developer/Xcode/DerivedData/ModuleCache.noindex/ABC/App-XYZ.pcm",
    "Library/Logs/DiagnosticReports/App-2026-01-01-000001.ips",
  ];
  const keep = [
    "Library/Caches/Google/Chrome/Default/Cookies", chrome + "index", chrome + "notes.pdf",
    "Library/Application Support/Code/Local Storage/" + "c".repeat(16) + "_0",
    ".npm/_cacache/index-v5/ab/cd/index", cache + "go-build/ab/source.go", "Downloads/setup.dmg",
    ".gradle/caches/state.db", "Library/Application Support/Google/Chrome/Default/History",
  ];
  try {
    for (const name of [...names, ...keep]) {
      const file = join(home, name);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, Buffer.alloc(4096, 1));
    }
    const idle = async () => new Set<string>();
    const active = async () => new Set(["Google Chrome", "Visual Studio Code"]);
    const now = Date.now();
    const scan = (hours: number, busy = idle) => candidates(home, data, true, signal, now + hours * 3600_000, busy);
    expect((await scan(0)).entries).toHaveLength(0);
    expect((await scan(7)).entries.map(e => e.item.category)).toEqual(["Go 编译缓存"]);
    const open = await scan(25, active);
    expect(open.busyApps.sort()).toEqual(["Google Chrome", "Visual Studio Code"]);
    expect(open.entries).toHaveLength(4);
    const { entries } = await scan(180);
    expect(entries.map(e => e.path).sort()).toEqual(names.map(n => join(home, n)).sort());
    expect(entries.every(e => e.item.smart)).toBe(true);
    const result = await removeSelected(entries, entries.map(e => e.item.id), signal,
      () => now + 180 * 3600_000, rename, undefined, active);
    expect(result).toMatchObject({ removed: 5, skipped: 2 });
    for (const name of [...keep, names[3]!, names[4]!]) expect(await Bun.file(join(home, name)).exists()).toBe(true);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("复核仅提供旧版备份和工具缓存，保留最近版本。重复下载按内容比对，原件失效时保护副本", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ub-review-")));
  const home = join(root, "Users/demo");
  const fixture = async (name: string, value = "same") => {
    const file = join(root, name);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, value);
    return file;
  };
  const bundles = ["ub-first", "ub-latest"].map(dir => "private/tmp/" + dir + "/U-Brain.previous");
  const moved: string[] = [];
  try {
    for (const dir of bundles) {
      await fixture(dir + "/Contents/MacOS/you-brain-desktop");
      await fixture(dir + "/Contents/Info.plist");
      await Bun.sleep(20);
    }
    await fixture("private/tmp/ub-damaged/U-Brain.previous/Contents/MacOS/you-brain-desktop");
    await fixture("private/tmp/ub-damaged/U-Brain.previous/Contents/Info.plist");
    await fixture("private/tmp/ub-other/U-Brain.previous/keep");
    await fixture("Users/demo/Library/Caches/Google/Chrome/Default/Cache/active");
    await symlink(join(root, bundles[1]!), join(root, "private/tmp/ub-alias"));
    await fixture("Users/demo/.gradle/caches/files/state");
    const original = await fixture("Users/demo/Downloads/first.pdf");
    await utimes(original, 1, 1);
    await fixture("Users/demo/Downloads/second.pdf");
    await fixture("Users/demo/Downloads/third.pdf", "diff");
    await fixture("Users/demo/Downloads/file.part");
    await fixture("Users/demo/Downloads/photo.key");
    const { StorageExplorer } = await import("../../src/daemon/storage-explorer.js");
    const explorer = new StorageExplorer(home, root, join(home, "data"), new DiskGroups(home, true, root), signal,
      async path => { moved.push(path); }, async path => !path.includes("damaged"));
    const junk = await explorer.list({ view: "junk", scanId: "demo" });
    expect(junk.items.some(item => item.name.endsWith("/Google"))).toBe(false);
    const review = await explorer.list({ view: "review", scanId: "demo" });
    expect(review.items.map(i => i.category).sort()).toEqual(["Gradle 缓存", "U-Brain 旧版备份"]);
    const backup = review.items.find(i => i.category.includes("备份"))!;
    expect(backup.name).toBe(join(root, bundles[0]!));
    expect(backup.bytes).toBeGreaterThan(0);
    const listing = await explorer.list({ view: "folder", scanId: "demo", category: "下载" });
    const first = listing.items.find(i => i.name.endsWith("first.pdf"))!;
    const duplicates = await explorer.list({ view: "duplicates", scanId: "demo" });
    expect(duplicates.items).toHaveLength(1);
    const copy = duplicates.items[0]!;
    expect(copy).toMatchObject({ name: "~/Downloads/second.pdf", original: "first.pdf" });
    expect(explorer.resolveSelection([first.id, copy.id])).toBeUndefined();
    await writeFile(original, "edited");
    expect(await explorer.move([copy.id, backup.id], signal)).toMatchObject({ moved: 1, skipped: 1 });
    expect(moved).toEqual([join(root, bundles[0]!)]);
    await rm(join(root, bundles[1]!), { recursive: true });
    expect(await explorer.move([backup.id], signal)).toMatchObject({ moved: 0, skipped: 1 });
  } finally { await rm(root, { recursive: true, force: true }); }
});
