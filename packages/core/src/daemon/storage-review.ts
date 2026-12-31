import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const toolCaches = new Map([
  [".gradle/caches", "Gradle 缓存"],
  [".bun/install/cache", "Bun 缓存"],
  ["Library/pnpm/store", "pnpm 存储"],
  [".npm/_npx", "npx 缓存"],
  ["Library/Caches/Yarn", "Yarn 缓存"],
  ["Library/Caches/CocoaPods", "CocoaPods 缓存"],
  ["Library/Caches/ms-playwright", "Playwright 浏览器"],
]);

// Only the known previous app bundle, never its containing staging directory.
export async function backupStamp(path: string) {
  if (await realpath(path) !== path) return;
  for (const child of ["..", ".", "Contents/Info.plist", "Contents/MacOS/you-brain-desktop"]) {
    const file = join(path, child);
    const stat = await lstat(file);
    if (stat.uid !== process.getuid!() || await realpath(file) !== file ||
        (child.startsWith(".") ? !stat.isDirectory() : !stat.isFile() || !stat.size)) return;
  }
  return (await lstat(path)).ctimeMs;
}

export async function verifyBundle(path: string) {
  try {
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=identifier \"dev.youbrain.app\"", path],
      { timeout: 20_000 });
    return true;
  } catch { return false; }
}

export async function oldBundles(root: string, verify = verifyBundle) {
  const folder = join(root, "private/tmp");
  if (await realpath(folder).catch(() => null) !== folder) return [];
  const bundles = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^(?:ub|u-brain|you-brain|ubrain)-[\w.-]+$/i.test(entry.name)) continue;
    const path = join(folder, entry.name, "U-Brain.previous");
    const stamp = await backupStamp(path).catch(() => undefined);
    if (stamp !== undefined) bundles.push({ path, stamp, created: (await lstat(path)).birthtimeMs });
  }
  // Changing permissions bumps ctime. Protect both the latest staging event and
  // the newest intact app by creation time, even if a newer incomplete copy exists.
  if (bundles.length < 2) return [];
  const newest = Math.max(...bundles.map(b => b.stamp));
  bundles.sort((a, b) => b.created - a.created);
  for (const rollback of bundles) {
    if (await verify(rollback.path) && await backupStamp(rollback.path) === rollback.stamp) {
      return bundles.filter(b => b.created < rollback.created && b.stamp < newest);
    }
  }
  return [];
}

// Size estimates only. Paths returned by du never become action handles.
export async function reviewSizes(paths: string[], signal: AbortSignal) {
  const sizes = new Map<string, number>();
  if (!paths.length) return sizes;
  const { stdout } = await execute("/usr/bin/du", ["-skx", ...paths], { timeout: 30_000, signal });
  for (const line of stdout.split("\n")) {
    const [blocks, path] = line.split("\t");
    if (path && paths.includes(path) && /^\d+$/.test(blocks!)) sizes.set(path, Number(blocks) * 1024);
  }
  return sizes;
}

type Download = { path: string; identity: string; length: number; modified: number };

// Read only on explicit request. Skip links, placeholders, and files that changed during comparison.
export async function duplicateDownloads(files: Download[], signal: AbortSignal) {
  const bySize = new Map<number, Download[]>();
  for (const file of files) {
    const group = bySize.get(file.length) ?? [];
    group.push(file);
    bySize.set(file.length, group);
  }
  const copies = new Map<string, Download>();
  let partial = false;
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let budget = 8 * 1024 ** 3;
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const originals = new Map<string, Download>();
    for (const file of group.sort((a, b) => a.modified - b.modified || a.path.localeCompare(b.path))) {
      signal.throwIfAborted();
      if (file.length > budget) { partial = true; continue; }
      budget -= file.length;
      try {
        if (await realpath(file.path) !== file.path) throw Error();
        const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const unchanged = async () => {
            const s = await handle.stat({ bigint: true });
            return s.isFile() && s.nlink === 1n && s.uid === BigInt(process.getuid!()) &&
              file.identity === fileIdentity(s);
          };
          if (!await unchanged()) throw Error();
          const hash = createHash("sha256");
          for (let pos = 0; pos < file.length;) {
            signal.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, Math.min(file.length - pos, buffer.length), pos);
            if (!bytesRead) throw Error();
            hash.update(buffer.subarray(0, bytesRead));
            pos += bytesRead;
          }
          if (!await unchanged()) throw Error();
          const key = hash.digest("hex");
          const first = originals.get(key);
          if (first) copies.set(file.path, first);
          else originals.set(key, file);
        } finally { await handle.close(); }
      } catch { partial = true; }
    }
  }
  return { copies, partial };
}

export function fileIdentity(s: import("node:fs").BigIntStats) {
  return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.blocks].join(":");
}
