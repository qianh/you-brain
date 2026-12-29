import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { YouBrainPaths } from "../domain/paths.js";

export interface StorageReport {
  groups: { key: string; bytes: number; reclaimable: number }[];
  released: number;
  skipped: number;
}

const assets = "cache/t3-assets/";
const cache = /^([0-9a-f]{64}\.bin)(?:\.(\d+)\.[a-z0-9]+\.tmp)?$/;
const stale = /^(?:shared\.json|roles\.json|daemon\.json|config\.toml)\.(\d+)\.[0-9a-f-]{36}\.tmp$/;

function eligible(name: string, modified: number) {
  const match = name.startsWith(assets) ? cache.exec(name.slice(assets.length)) : null;
  if (match && !match[2]) return true;
  const pid = Number(match?.[2] ?? stale.exec(name)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || Date.now() - modified < 86_400_000) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

function category(name: string) {
  if (name.startsWith("tasks/worktrees/")) return "worktrees";
  if (name.startsWith("models/")) return "models";
  if (name.startsWith("search-index.sqlite")) return "index";
  if (name.startsWith(assets)) return "assets";
  if (stale.test(name)) return "temp";
  if (name.startsWith("state.sqlite") || name.startsWith("community")) return "database";
  if (name.startsWith("notion/") || name.startsWith("notion-index.sqlite")) return "knowledge";
  return "other";
}

// No client-supplied path. Resolve each application root once, never follow child links.
export async function inspectStorage(paths: YouBrainPaths, clean = false): Promise<StorageReport> {
  const groups = new Map<string, StorageReport["groups"][number]>();
  let released = 0, skipped = 0;
  const seen = new Set<string>();
  const canonical = async (dir: string) => realpath(dir).catch(() => resolve(dir));
  const roots = [...new Set(await Promise.all([canonical(paths.dataDir), canonical(paths.outputDir)]))];
  for (const root of roots) {
    // Only the configured roots may be aliases. Never descend through child links.
    if (root === sep) {
      skipped++;
      continue;
    }
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop()!;
      try {
        if ((await lstat(dir)).isSymbolicLink() || await realpath(dir) !== dir) {
          skipped++;
          continue;
        }
        for (const file of await readdir(dir, { withFileTypes: true })) {
          const path = join(dir, file.name);
          if (file.isDirectory()) {
            if (!roots.includes(path)) pending.push(path);
            continue;
          }
          if (!file.isFile()) continue;
          try {
            const info = await lstat(path);
            if (!info.isFile()) continue;
            if (info.nlink > 1) {
              const id = info.dev + ":" + info.ino;
              if (seen.has(id)) continue;
              seen.add(id);
            }
            const name = relative(root, path).split(sep).join("/");
            const key = root === roots[0] ? category(name) : "memory";
            const group = groups.get(key) ?? { key, bytes: 0, reclaimable: 0 };
            groups.set(key, group);
            const size = info.blocks * 512;
            if (root === roots[0] && info.nlink === 1 && eligible(name, info.mtimeMs)) {
              if (clean) {
                const check = await lstat(path);
                if (
                  check.ino === info.ino && check.dev === info.dev && check.nlink === 1 &&
                  check.mtimeMs === info.mtimeMs && await realpath(path) === path
                ) {
                  try {
                    await unlink(path);
                  } catch {
                    skipped++;
                    group.bytes += size;
                    continue;
                  }
                  released += size;
                  continue;
                }
                skipped++;
              }
              group.reclaimable += size;
            }
            group.bytes += size;
          } catch {
            skipped++;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") skipped++;
      }
    }
  }
  return { groups: [...groups.values()].sort((a, b) => b.bytes - a.bytes), released, skipped };
}
