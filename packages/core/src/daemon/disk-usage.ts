import { execFile, spawn } from "node:child_process";
import { statfs } from "node:fs/promises";
import { relative } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

export interface Volume {
  mount: string;
  total: number;
  free: number;
}

export function localVolumes(df: string, startup: Volume): Volume[] {
  const volumes = [startup];
  const seen = new Set<string>();
  for (const line of df.split("\n")) {
    const row = /^(\/dev\/\S+)\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(\/.*)$/.exec(line);
    if (!row) continue;
    const [, device, blocks, available, mount] = row;
    // APFS volumes share container capacity, including the read-only system snapshot.
    const key = device!.replace(/^(\/dev\/disk\d+)s\d+(?:s\d+)?$/, "$1") + ":" + blocks;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!mount || mount === "/" || mount.startsWith("/System/Volumes/") || mount.startsWith("/dev/")) continue;
    const total = Number(blocks) * 1024;
    if (total > 0) volumes.push({ mount, total, free: Math.min(total, Number(available) * 1024) });
  }
  return volumes;
}

export async function volumes(): Promise<Volume[]> {
  const { blocks, bsize, bavail } = await statfs("/");
  const startup = { mount: "/", total: blocks * bsize, free: bavail * bsize };
  const result = await promisify(execFile)("/bin/df", ["-klP"], {
    timeout: 5000, env: { LC_ALL: "C" },
  }).catch(() => null);
  return result ? localVolumes(result.stdout, startup) : [startup];
}

// Only directory totals are consumed. No paths from du are ever used for deletion.
export class DiskGroups {
  private readonly homePrefix: string;
  private readonly sizes = new Map<string, number>();
  private readonly categories: Record<string, string>;
  readonly depth: number;
  readonly measured = new Map<string, number>();
  scanned = 0;
  limited = false;
  constructor(home: string, mac: boolean, root = "/") {
    const h = relative(root, home);
    this.depth = Math.max(2, h.split("/").filter(Boolean).length + 2);
    const prefix = h ? h + "/" : "";
    this.homePrefix = prefix;
    this.categories = {
      Applications: "应用程序", Library: "系统资源库", opt: "第三方工具", private: "本地系统数据",
      usr: "系统工具", var: "系统数据", [mac ? "Users" : "home"]: "其他用户与共享文件",
      [h]: "其他个人文件与项目",
      [prefix + "Applications"]: "个人应用", [prefix + "Desktop"]: "桌面", [prefix + "Documents"]: "文稿",
      [prefix + "Downloads"]: "下载", [prefix + "Movies"]: "影片", [prefix + "Pictures"]: "图片与照片",
      [prefix + "Music"]: "音乐", [prefix + ".Trash"]: "废纸篓", [prefix + ".cache"]: "用户缓存",
      [prefix + "Library"]: "其他用户资源库", [prefix + "Library/Caches"]: "应用缓存",
      [prefix + "Library/Application Support"]: "应用数据", [prefix + "Library/Developer"]: "开发工具",
      [prefix + "Library/Containers"]: "应用容器", [prefix + "Library/Logs"]: "日志",
    };
  }

  add(line: string, detailed = false) {
    this.scanned++;
    const split = line.indexOf("\t");
    if (split < 1 || line[split+1] !== "." || line[split+2] !== "/") return;
    const bytes = Number(line.slice(0, split)) * 1024;
    if (!Number.isSafeInteger(bytes) || bytes < 0) return;
    const path = line.slice(split + 3);
    if (Object.hasOwn(this.categories, path)) this.sizes.set(path, bytes);
    if (!detailed) return;
    // Reserve space for personal files and build products even if system trees are visited first.
    const home = path.startsWith(this.homePrefix);
    const important = home && (bytes >= 100_000_000 ||
      /\/(?:node_modules|target|DerivedData|__pycache__|\.next|\.nuxt|\.turbo)$/.test(path) ||
      /\/(?:Library\/(?:Caches|Logs)|\.cache)\/[^/]+$/.test(path));
    if (!important && bytes < 1024 ** 2) return;
    if (this.measured.size < (important ? 150_000 : home ? 125_000 : 60_000)) this.measured.set(path, bytes);
    else this.limited = true;
  }

  category(label: string) {
    const path = Object.keys(this.categories).find(path => this.categories[path] === label);
    if (path === undefined) return;
    const prefix = path ? path + "/" : "";
    const exclude = Object.keys(this.categories).filter(other => other.startsWith(prefix) &&
      other !== path && !other.slice(prefix.length).includes("/")).map(other => other.slice(prefix.length));
    return { path, exclude };
  }

  groups(used?: number) {
    const sizes = new Map(this.sizes);
    // du reports inclusive totals. Subtract each category from its closest measured parent once.
    for (const [path, bytes] of this.sizes) {
      let parent = path;
      while (parent.includes("/")) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        if (!sizes.has(parent)) continue;
        sizes.set(parent, sizes.get(parent)! - bytes);
        break;
      }
    }
    const groups = [...sizes].filter(([, bytes]) => bytes > 0)
      .map(([path, bytes]) => ({ label: this.categories[path]!, bytes }));
    const rest = (used ?? 0) - groups.reduce((n, g) => n + g.bytes, 0);
    if (rest > 0) groups.push({ label: "系统、快照与未分类空间", bytes: rest });
    return groups.sort((a, b) => b.bytes - a.bytes);
  }
}

export async function diskUsage(root: string, totals: DiskGroups, signal: AbortSignal, detailed = false) {
  // Walk each filesystem only once, without following links or descending into other mounts.
  const args = detailed ? ["-akx", "."] : ["-kx", "-d", String(totals.depth), "."];
  const child = spawn("/usr/bin/nice", ["-n", "10", "/usr/bin/du", ...args], {
    cwd: root, stdio: ["ignore", "pipe", "ignore"], env: { LC_ALL: "C" }, signal, timeout: 600_000,
  });
  const done = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false));
    child.once("close", code => resolve(code === 0));
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => totals.add(line, detailed));
  const [complete] = await Promise.all([done, new Promise<void>(resolve => lines.once("close", resolve))]);
  return { totals, complete };
}
