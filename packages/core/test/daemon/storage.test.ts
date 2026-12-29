import { expect, test } from "bun:test";
import { link, lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { platformPaths } from "../../src/domain/paths.js";
import { inspectStorage } from "../../src/daemon/storage.js";

test("清理仅限 T3 缓存和已退出进程的过期临时文件", async () => {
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
    const before = await inspectStorage(paths);
    expect(before.groups.reduce((n, g) => n + g.reclaimable, 0)).toBe(expected);
    expect(before.groups.find((x) => x.key === "worktrees")?.bytes).toBeGreaterThan(0);
    expect((await inspectStorage(paths, true)).released).toBe(expected);
    for (const path of keep) expect(await Bun.file(path).exists()).toBe(true);
    for (const path of [old, asset]) expect(await Bun.file(path).exists()).toBe(false);
    expect((await inspectStorage(paths, true)).released).toBe(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
