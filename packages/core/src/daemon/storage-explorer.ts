import { execFile } from "node:child_process";
import { access, lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { DiskGroups } from "./disk-usage.js";

export type View = "folder" | "large" | "development" | "junk";
export interface ExploreQuery {
  scanId: string;
  view: View | "reveal";
  id?: number | undefined;
  category?: string | undefined;
}
export interface DiskItem {
  id: number;
  name: string;
  category: string;
  bytes: number;
  directory: boolean;
  risk: "cache" | "review" | "protected";
  modified: number;
}
export interface DiskListing {
  items: DiskItem[];
  partial: boolean;
}
interface RecordEntry {
  item: DiskItem;
  path: string;
  identity: string;
}
const execute = promisify(execFile);
const large = 100_000_000;
const disposable = /^(?:Library\/Caches|\.cache|Library\/Logs)\/[^/]+$/;
const buildFolder = /(?:^|\/)(?:node_modules|target|\.next|__pycache__|\.nuxt|\.turbo)$/;
const devCache = /^(?:Library\/Developer\/Xcode\/DerivedData\/[^/]+|\.npm\/_cacache|\.gradle\/caches|\.cargo\/registry\/cache|Library\/Developer\/Xcode\/Archives\/[^/]+)$/;
const hidden = /(?:^|\/)(?:\.git|\.ssh|\.gnupg|\.aws|\.config|\.env[^/]*|\.Trash|\.you-brain|\.kube|\.docker|\.password-store|\.local\/share\/Trash)(?:\/|$)/i;
const bundle = /\.(?:app|photoslibrary|photolibrary|bundle|framework|keychain-db|pvm|vmwarevm|sparsebundle)(?:\/|$)/i;
const dockerDisk = /(?:^|\/)Docker\.(?:raw|qcow2)$/i;
const installer = /^Downloads\/[^/]+\.(?:dmg|pkg|zip|xip|iso|tar\.gz)$/i;

export function inside(root: string, path: string) {
  return path === root || path.startsWith(root === sep ? root : root + sep);
}

async function metadata(path: string) {
  const s = await lstat(path, { bigint: true });
  if ((!s.isDirectory() && !s.isFile()) || await realpath(path) !== path) return;
  return {
    directory: s.isDirectory(), bytes: Number(s.blocks) * 512, modified: Number(s.mtimeMs),
    owned: s.uid === BigInt(process.getuid!()) && (s.isDirectory() || s.nlink === 1n),
    identity: s.isDirectory() ? [s.dev, s.ino, s.birthtimeNs].join(":")
      : [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.blocks].join(":"),
  };
}

function buildKind(path: string) {
  if (devCache.test(path)) return path.includes("Archives") ? "Xcode 归档" : "开发工具缓存";
  if (path.startsWith("Library/") || path.startsWith(".") || !buildFolder.test(path)) return;
  switch (basename(path)) {
    case "node_modules": return "项目依赖";
    case "target": return "Rust 构建产物";
    case "__pycache__": return "Python 字节码";
    default: return "前端构建产物";
  }
}

async function moveToTrash(path: string) {
  try {
    await execute("/usr/bin/trash", ["-s", path], { timeout: 30_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Older macOS versions provide the same recoverable operation through Foundation.
    const script = `ObjC.import('Foundation')
      function run(args) {
        const url = $.NSURL.fileURLWithPath(args[0])
        if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null)) throw Error('Trash failed')
      }`;
    await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, path], { timeout: 30_000 });
  }
}

// A scan owns its handles. Paths are never accepted from the browser, including for Finder.
export class StorageExplorer {
  private readonly records = new Map<number, RecordEntry>();
  private readonly handles = new Map<string, number>();
  private next = 50_000;

  constructor(
    private home: string, private root: string, private data: string, private totals: DiskGroups,
    private signal: AbortSignal,
    private trash = moveToTrash,
  ) {}

  private async inspect(path: string, suggested?: string) {
    if (!inside(this.root, path) || /[\x00-\x1f\x7f]/.test(path)) return;
    const info = await metadata(path);
    if (!info) return;
    const local = relative(this.home, path);
    const inHome = inside(this.home, path) && path !== this.home;
    const personal = inHome && !hidden.test(local) && !bundle.test(local) && !inside(this.data, path) && !inside(path, this.data);
    const cache = disposable.test(local);
    let dev = info.directory && personal ? buildKind(local) : undefined;
    if (dev && basename(path) === "target" &&
      !await access(join(dirname(path), "Cargo.toml")).then(() => true, () => false)) dev = undefined;
    const regular = !info.directory && !local.startsWith("Library/") && !local.startsWith(".") &&
      !/(^|\/)\.|\.(?:pem|key|p12|sqlite|db|raw|qcow2|vmdk|kdbx)$/i.test(local);
    // Arbitrary folders may contain protected descendants. Only recognized build/cache folders are movable.
    const risk: DiskItem["risk"] = !personal || !info.owned || dockerDisk.test(local) ? "protected" :
      cache ? "cache" : dev || regular ? "review" : "protected";
    const size = this.totals.measured.get(relative(this.root, path));
    const item: DiskItem = {
      id: 0, name: inHome ? "~/" + local : path, directory: info.directory, modified: info.modified,
      bytes: info.directory ? size ?? 0 : info.bytes, risk,
      category: dockerDisk.test(local) ? "Docker 虚拟磁盘" : dev ?? (cache ? (local.startsWith("Library/Logs/") ? "应用日志" : "应用缓存") :
        installer.test(local) ? "安装包与压缩包" : suggested ?? (info.directory ? "文件夹" : "文件")),
    };
    return { path, item, identity: info.identity };
  }

  private register(record: RecordEntry) {
    const old = this.records.get(this.handles.get(record.path) ?? -1);
    if (old && old.identity === record.identity) {
      Object.assign(old.item, record.item, { id: old.item.id });
      return old.item;
    }
    if (old) this.records.delete(old.item.id);
    if (this.records.size >= 100_000) return;
    record.item.id = this.next++;
    this.records.set(record.item.id, record);
    this.handles.set(record.path, record.item.id);
    return record.item;
  }

  private async current(id: number) {
    const record = this.records.get(id);
    if (!record) return;
    const now = await this.inspect(record.path);
    if (now && record.identity === now.identity) return now;
  }

  async list(query: ExploreQuery): Promise<DiskListing> {
    const items: DiskItem[] = [];
    let partial = false;
    const paths: string[] = [];
    const { view, id, category } = query;
    if (view === "reveal") {
      const entry = id === undefined ? undefined : await this.current(id);
      if (!entry) throw new Error("stale");
      this.signal.throwIfAborted();
      await execute("/usr/bin/open", ["-R", entry.path], { timeout: 8000 });
      return { items, partial };
    }
    if (view === "folder") {
      const group = category ? this.totals.category(category) : undefined;
      const folder = id !== undefined ? await this.current(id) : undefined;
      if ((id !== undefined && !folder?.item.directory) || (category && !group)) throw new Error("stale");
      const path = folder?.path ?? join(this.root, group?.path ?? "");
      if (!inside(this.root, path) || await realpath(path) !== path) throw new Error("unavailable");
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if ((!entry.isDirectory() && !entry.isFile()) || group?.exclude.includes(entry.name)) continue;
        paths.push(join(path, entry.name));
      }
    } else {
      if (view === "junk") {
        for (const base of ["Library/Caches", ".cache", "Library/Logs", "Downloads"]) {
          const dir = join(this.home, base);
          try {
            if (await realpath(dir) !== dir) continue;
            for (const name of await readdir(dir)) {
              if (base !== "Downloads" || installer.test(join(base, name))) paths.push(join(dir, name));
            }
          } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") partial = true; }
        }
      } else {
        for (const [key, size] of this.totals.measured) {
          if (view === "large" && size < large) continue;
          const path = resolve(this.root, key);
          if (!inside(this.home, path)) continue;
          const local = relative(this.home, path);
          if (hidden.test(local) || bundle.test(local)) continue;
          if (view === "development" && !dockerDisk.test(local) && (!buildKind(local) || /(?:^|\/)node_modules\//.test(local))) continue;
          paths.push(path);
        }
      }
    }
    const unique = [...new Set(paths)];
    for (let i = 0; i < unique.length; i += 24) {
      this.signal.throwIfAborted();
      const batch = await Promise.all(unique.slice(i, i + 24).map(async path => {
        try { return await this.inspect(path, view === "large" ? "大文件" : undefined); }
        catch { partial = true; return; }
      }));
      for (const entry of batch) {
        if (!entry) { partial = true; continue; }
        if (view === "large" && (entry.item.directory || entry.item.bytes < large)) continue;
        if (view === "development" && !dockerDisk.test(entry.path) && (!entry.item.directory || entry.item.risk === "protected")) continue;
        if (view === "junk" && entry.item.risk === "protected") continue;
        const item = this.register(entry);
        if (item) items.push(item);
        else partial = true;
      }
    }
    return { items: items.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)), partial };
  }

  resolveSelection(ids: number[]) {
    const paths: string[] = [];
    for (const id of ids) {
      const record = this.records.get(id);
      if (!record || record.item.risk === "protected") return;
      paths.push(record.path);
    }
    return paths;
  }

  async move(ids: number[], signal: AbortSignal) {
    let moved = 0, trashedBytes = 0, skipped = 0;
    for (const id of ids) {
      signal.throwIfAborted();
      try {
        const entry = await this.current(id);
        if (!entry || entry.item.risk === "protected") { skipped++; continue; }
        await this.trash(entry.path);
        moved++;
        trashedBytes += entry.item.bytes;
      } catch { skipped++; }
    }
    return { moved, trashedBytes, skipped };
  }
}
