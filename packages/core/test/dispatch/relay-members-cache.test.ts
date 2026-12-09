import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RelayMembersCache } from "../../src/dispatch/index.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "yb-relay-members-cache-"));
  dirs.push(dir);
  return dir;
}

describe("RelayMembersCache", () => {
  test("按账号键落盘并读取成员列表，换号后不会复用旧账号成员", async () => {
    const dir = await makeDir();
    const cache = new RelayMembersCache(dir);

    expect(await cache.read("perm-a")).toBeNull();
    await cache.write("perm-a", [
      { deviceId: "dev-1", name: "Mac", publicKey: "pk-1" },
      { deviceId: "dev-1", name: "Mac 新名", publicKey: "pk-1b" },
      { deviceId: "dev-2", name: "VPS", publicKey: "pk-2" },
    ]);

    expect(await cache.read("perm-a")).toEqual([
      { deviceId: "dev-1", name: "Mac 新名", publicKey: "pk-1b" },
      { deviceId: "dev-2", name: "VPS", publicKey: "pk-2" },
    ]);
    expect(await cache.read("perm-b")).toBeNull();
    expect(await cache.read("")).toBeNull();
  });

  test("clear 会删掉本地缓存；损坏文件回退为 null", async () => {
    const dir = await makeDir();
    const cache = new RelayMembersCache(dir);
    await cache.write("perm-a", [{ deviceId: "dev-1", name: "Mac", publicKey: "pk-1" }]);
    await cache.clear();
    expect(await cache.read("perm-a")).toBeNull();

    await writeFile(join(dir, "dispatch", "relay-members.json"), "{broken", "utf8");
    expect(await cache.read("perm-a")).toBeNull();
  });
});
