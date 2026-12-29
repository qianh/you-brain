import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DiskGroups, diskUsage, volumes, type Volume } from "./disk-usage.js";

import { StorageExplorer, type ExploreQuery } from "./storage-explorer.js";

export interface StorageItem {
  id: number;
  category: string;
  name: string;
  bytes: number;
}
export interface StorageSelection {
  scanId: string;
  ids: number[];
  trashIds?: number[] | undefined;
}
export interface StorageReport {
  scanId: string;
  explorer?: boolean;
  scanned?: number;
  moved?: number;
  trashedBytes?: number;
  phase: "scanning" | "ready" | "cleaning" | "failed";
  volumes: Volume[];
  groups: { label: string; bytes: number }[];
  partial: boolean;
  analyzing: boolean;
  candidates: StorageItem[];
  released: number;
  removed: number;
  skipped: number;
}
export type StorageAction = "open" | "scan" | "status" | StorageSelection;

const day = 86_400_000;
const cache = /^[0-9a-f]{64}\.bin(?:\.(\d+)\.[a-z0-9]+\.tmp)?$/;
const stale = /^(?:shared\.json|roles\.json|daemon\.json|config\.toml)\.(\d+)\.[0-9a-f-]{36}\.tmp$/;

function expired(pid: number, age: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || age < day) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

interface Rule {
  base: string;
  depth: number;
  checkCreated?: boolean;
  match: (name: string, age: number) => string | undefined;
}

function rules(home: string, data: string, mac: boolean): Rule[] {
  const caches = join(home, mac ? "Library/Caches" : ".cache");
  const old = (base: string, category: string, pattern: RegExp, depth = 0): Rule => ({
    base, depth, checkCreated: true, match: (name, age) => age >= 30 * day && pattern.test(name) ? category : undefined,
  });
  return [
    { base: data, depth: 0, match: (name, age) =>
      expired(Number(stale.exec(name)?.[1]), age) ? "U-Brain 过期临时文件" : undefined },
    { base: join(data, "cache/t3-assets"), depth: 0, match(name, age) {
      const hit = cache.exec(name);
      if (!hit) return;
      if (!hit[1]) return "T3 静态缓存";
      if (expired(Number(hit[1]), age)) return "U-Brain 过期临时文件";
    } },
    old(join(caches, "Homebrew/downloads"), "Homebrew 下载缓存", /^[a-f0-9]{64}--[^/]+$/),
    old(join(caches, "pip/http-v2"), "pip 下载缓存", /^(?:[a-f0-9]\/){5}[a-f0-9]{56}(?:\.body)?$/, 5),
    old(join(caches, "go-build"), "Go 编译缓存", /^[a-f0-9]{2}\/[a-f0-9]{64}-[ad]$/, 1),
    old(join(caches, mac ? "Firefox/Profiles" : "mozilla/firefox"), "Firefox 网页缓存",
      /^[^/]+\/cache2\/entries\/[a-f0-9]{40}$/i, 3),
    old(join(home, ".npm/_logs"), "npm 历史日志", /^\d{4}-\d\d-\d\dT[\d_\-]+Z-debug-\d+\.log$/),
    old(join(home, mac ? "Library/Logs" : ".local/state/logs"), "已轮转的应用日志",
      /(?:^|\/)[^/]+\.log\.\d+(?:\.gz)?$/, 3),
    old(join(home, "Downloads"), "下载目录的旧安装包", mac ? /^[^/]+\.pkg$/i : /^[^/]+\.(?:deb|rpm)$/i),
  ];
}

interface Entry {
  item: StorageItem;
  path: string;
  rule: Rule;
  fingerprint: string;
}

async function identify(rule: Rule, path: string, now: number) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid!())) return;
  // A new download may retain a much older modification time from its source.
  const changed = rule.checkCreated
    ? Math.max(Number(info.mtimeMs), Number(info.birthtimeMs), Number(info.ctimeMs))
    : Number(info.mtimeMs);
  const category = rule.match(relative(rule.base, path), now - changed);
  if (!category || info.blocks <= 0n) return;
  const fingerprint = [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size, info.blocks].join(":");
  return { fingerprint, category, bytes: Number(info.blocks) * 512 };
}

// Paths and file identities stay in the daemon. The client can only select IDs from one snapshot.
export async function candidates(homeDir: string, dataDir: string, mac: boolean, signal: AbortSignal, now = Date.now()) {
  const home = await realpath(homeDir);
  const data = await realpath(dataDir).catch(() => dataDir);
  const entries: Entry[] = [];
  let partial = false;
  // Keep the largest files across all rules even if a single cache has millions of entries.
  function limit() {
    if (entries.length <= 50_000) return;
    entries.sort((a, b) => b.item.bytes - a.item.bytes);
    entries.length = 50_000;
    partial = true;
  }
  for (const rule of rules(home, data, mac)) {
    if (rule.base === sep) continue;
    const pending = [{ dir: rule.base, depth: rule.depth }];
    while (pending.length) {
      signal.throwIfAborted();
      const { dir, depth } = pending.pop()!;
      try {
        if (await realpath(dir) !== dir) continue;
        for (const file of await readdir(dir, { withFileTypes: true })) {
          const path = join(dir, file.name);
          if (file.isDirectory() && depth > 0) pending.push({ dir: path, depth: depth - 1 });
          if (!file.isFile() || !rule.match(relative(rule.base, path), Infinity)) continue;
          try {
            const identity = await identify(rule, path, now);
            if (!identity) continue;
            const name = path.startsWith(home + sep) ? "~/" + relative(home, path) : path;
            const item = { id: entries.length, name, bytes: identity.bytes, category: identity.category };
            entries.push({ path, rule, item, fingerprint: identity.fingerprint });
            if (entries.length >= 60_000) limit();
          } catch { partial = true; }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
      }
    }
  }
  limit();
  entries.forEach(({ item }, id) => { item.id = id; });
  return { entries, partial };
}

export async function removeSelected(entries: Entry[], ids: number[], signal: AbortSignal, clock = Date.now) {
  const selected = new Set(ids);
  if (!selected.size || [...selected].some(id => !Number.isSafeInteger(id) || !entries[id])) {
    throw new Error("Invalid storage selection");
  }
  let released = 0, removed = 0, skipped = 0;
  for (const id of selected) {
    signal.throwIfAborted();
    const { path, rule, fingerprint, item } = entries[id]!;
    try {
      const now = await identify(rule, path, clock());
      if (now?.fingerprint !== fingerprint || now.category !== item.category || await realpath(path) !== path) {
        skipped++;
        continue;
      }
      await unlink(path);
      released += item.bytes;
      removed++;
    } catch { skipped++; }
  }
  return { released, removed, skipped };
}

export class StorageAnalyzer {
  private report: StorageReport | undefined;
  private entries: Entry[] = [];
  private expires = 0;
  private measuring: DiskGroups | undefined;
  private explorer: StorageExplorer | undefined;
  private job: AbortController | undefined;

  constructor(
    private home: string, private data: string, private mac: boolean, private signal: AbortSignal,
    private options: { diskRoot?: string; clock?: () => number; desktop?: boolean; trash?: (path: string) => Promise<void> } = {},
  ) {}

  async explore(query: ExploreQuery) {
    const current = this.report;
    if (!this.explorer || !current || current.scanId !== query.scanId || current.phase !== "ready" || Date.now() >= this.expires) return;
    const result = await this.explorer.list(query);
    if (this.report === current) return result;
  }

  request(action: StorageAction): StorageReport | undefined {
    const current = this.report;
    if (action === "status" || (action === "open" && current?.phase === "ready" && Date.now() < this.expires)) {
      if (current && this.measuring) {
        const disk = current.volumes[0];
        current.groups = this.measuring.groups(disk && disk.total - disk.free);
        current.scanned = this.measuring.scanned;
      }
      return current;
    }
    if (typeof action === "object") {
      if (current?.phase !== "ready" || action.scanId !== current.scanId || Date.now() >= this.expires ||
          (!action.ids.length && !action.trashIds?.length) ||
          action.ids.some(id => !Number.isSafeInteger(id) || !this.entries[id])) return;
      const extra = action.trashIds?.length ? this.explorer?.resolveSelection(action.trashIds) : [];
      if (!extra) return;
      const selected = new Set([...extra, ...action.ids.map(id => this.entries[id]!.path)]);
      if (selected.size !== extra.length + action.ids.length) return;
      for (const path of selected) {
        for (let dir = dirname(path); dir !== sep; dir = dirname(dir)) if (selected.has(dir)) return;
      }
    } else if (current?.phase === "scanning" || current?.phase === "cleaning") return current;

    const previous = this.explorer;
    this.explorer = undefined;
    this.job?.abort();
    this.measuring = undefined;
    const job = this.job = new AbortController();
    const signal = AbortSignal.any([this.signal, job.signal]);
    const report: StorageReport = {
      explorer: this.mac && !!this.options.desktop, scanId: randomUUID(), phase: typeof action === "object" ? "cleaning" : "scanning",
      volumes: current?.volumes ?? [], analyzing: true, groups: [], candidates: [], partial: false, released: 0, removed: 0, skipped: 0,
    };
    this.report = report;
    void this.run(report, typeof action === "object" ? action : { ids: [] }, signal, previous).catch(() => {
      job.abort();
      report.phase = "failed";
      report.analyzing = false;
      if (this.report === report) this.measuring = undefined;
    });
    return report;
  }

  private async run(report: StorageReport, selection: Pick<StorageSelection, "ids" | "trashIds">, signal: AbortSignal, previous?: StorageExplorer) {
    const clock = this.options.clock ?? Date.now;
    if (selection.ids.length) Object.assign(report, await removeSelected(this.entries, selection.ids, signal, clock));
    if (previous && selection.trashIds?.length) {
      const { moved, trashedBytes, skipped } = await previous.move(selection.trashIds, signal);
      report.moved = moved;
      report.trashedBytes = trashedBytes;
      report.skipped += skipped;
    }
    report.phase = "scanning";
    this.entries = [];
    report.volumes = await volumes();
    const home = await realpath(this.home);
    const root = this.options.diskRoot ? await realpath(this.options.diskRoot) : this.mac ? "/System/Volumes/Data" : "/";
    // macOS exposes the Data volume at both /Users and /System/Volumes/Data/Users.
    const totals = new DiskGroups(home, this.mac, home.startsWith(root + sep) || home === root ? root : "/");
    this.measuring = totals;
    if (report.explorer) {
      this.explorer = new StorageExplorer(home, this.options.diskRoot ? root : "/", await realpath(this.data).catch(() => this.data),
        totals, signal, this.options.trash);
    }
    const startup = report.volumes[0]!;
    void diskUsage(root, totals, signal, report.explorer).then(({ complete }) => {
      if (signal.aborted) return;
      report.groups = totals.groups(startup.total - startup.free);
      report.partial ||= !complete || totals.limited;
      report.scanned = totals.scanned;
    }).catch(() => { report.partial = true; }).finally(() => {
      report.analyzing = false;
      if (this.measuring === totals) this.measuring = undefined;
    });
    const found = await candidates(home, this.data, this.mac, signal, clock());
    report.partial ||= found.partial;
    // Downloaded packages use the recoverable Finder action in desktop mode.
    this.entries = report.explorer ? found.entries.filter(e => e.item.category !== "下载目录的旧安装包") : found.entries;
    report.candidates = this.entries.map(({ item }, id) => ({ ...item, id }));
    this.expires = Date.now() + 30 * 60_000;
    report.phase = "ready";
  }
}
