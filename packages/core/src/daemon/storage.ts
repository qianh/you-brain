import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdtemp, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { DiskGroups, diskUsage, volumes, type Volume } from "./disk-usage.js";

import { StorageExplorer, type ExploreQuery } from "./storage-explorer.js";

export interface StorageItem {
  id: number;
  category: string;
  /** Only explicit file rules may opt in to one-click removal. */
  smart?: boolean;
  name: string;
  bytes: number;
}
export interface StorageSelection {
  smart?: true | undefined;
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
  busyApps?: string[];
  freeChange?: number;
  processed?: number;
  planned?: number;
  released: number;
  removed: number;
  skipped: number;
  retained?: number;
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
  smart: boolean;
  base: string;
  depth: number;
  checkCreated?: boolean;
  skipProjects?: boolean;
  app?: string;
  descend?: (path: string) => boolean;
  match: (name: string, age: number) => string | undefined;
}

// Query executable names only. If process visibility is unavailable, leave browser caches alone.
const browsers = [
  ["Google Chrome", "Google/Chrome"], ["Microsoft Edge", "Microsoft Edge"],
  ["Brave Browser", "BraveSoftware/Brave-Browser"], ["Chromium", "Chromium"],
  ["Firefox", "Firefox/Profiles"],
] as const;

const desktopApps = [
  ["Visual Studio Code", "Code"], ["Cursor", "Cursor"], ["Slack", "Slack"],
  ["Discord", "discord"], ["Notion", "Notion"], ["Obsidian", "obsidian"], ["Claude", "Claude"],
] as const;

export async function runningCacheApps() {
  const running = new Set<string>();
  const processes = await promisify(execFile)("/bin/ps", ["-axww", "-o", "comm="], {
    timeout: 3000, maxBuffer: 4 * 1024 * 1024,
  }).catch(() => undefined);
  const names = processes?.stdout.trim().toLowerCase();
  for (const [app] of browsers) {
    if (!names || names.includes(app.toLowerCase())) running.add(app);
  }
  for (const [app] of desktopApps) {
    if (!names || names.includes(app.toLowerCase()) || /(?:^|\n)(?:electron|code helper[^\n]*)(?:\n|$)/.test(names)) running.add(app);
  }
  return running;
}

function rules(home: string, data: string, mac: boolean): Rule[] {
  const caches = join(home, mac ? "Library/Caches" : ".cache");
  const aged = (days: number, mode: "smart" | "manual", base: string, category: string, pattern: RegExp, depth = 0): Rule => ({
    base, depth, smart: mode === "smart", checkCreated: true, match: (name, age) => age >= days * day && pattern.test(name) ? category : undefined,
  });
  const recommended = (days: number, base: string, label: string, pattern: RegExp, depth = 0) =>
    aged(mac ? days : 30, "smart", base, label, pattern, depth);
  const extra: Rule[] = mac ? [
    recommended(1, join(home, ".npm/_cacache/content-v2/sha512"), "npm 包缓存", /^[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{124}$/, 2),
    recommended(1, join(home, ".cargo/registry/cache"), "Cargo 包缓存", /^index\.crates\.io-[0-9a-f]{16}\/[a-zA-Z0-9_-]+-\d+[.\w+-]*\.crate$/, 1),
    recommended(1, join(home, "Library/Developer/Xcode/DerivedData/ModuleCache.noindex"), "Xcode 模块缓存",
      /^[A-Z0-9]+\/[\w.-]+-[A-Z0-9]+\.pcm$/, 1),
    recommended(7, join(home, "Library/Logs/DiagnosticReports"), "历史崩溃报告",
      /^[^/.][^/]*[-_]\d{4}-\d\d-\d\d[-_][^/]+\.(?:ips|crash|hang|spin)$/),
    // Electron HTTP bodies and compiled scripts only. Never descend into profiles,
    // local storage, offline service-worker data, cookies or extension state.
    ...desktopApps.flatMap(([app, folder]) => ["Cache/Cache_Data", "Code Cache/js", "Code Cache/wasm"].map(dir => ({
      app, ...recommended(1, join(home, "Library/Application Support", folder, dir),
        app + " 应用缓存", /^[a-f0-9]{16}_[01s]$/),
    }))),
    ...browsers.map(([browser, folder]) => ({
      app: browser, ...(browser === "Firefox"
        ? recommended(1, join(caches, folder), "Firefox 网页缓存", /^[^/]+\/cache2\/entries\/[a-f0-9]{40}$/i, 3)
        : recommended(1, join(caches, folder), browser + " 网页缓存",
          /^(?:Default|Profile \d+)\/Cache\/Cache_Data\/[a-f0-9]{16}_[01s]$/, 3)),
      descend: (name: string) => browser === "Firefox" ? /^[^/]+(?:\/cache2(?:\/entries)?)?$/.test(name) :
        /^(?:Default|Profile \d+)(?:\/Cache(?:\/Cache_Data)?)?$/.test(name),
    })),
  ] : [{ app: "Firefox", ...recommended(30, join(caches, "mozilla/firefox"), "Firefox 网页缓存", /^[^/]+\/cache2\/entries\/[a-f0-9]{40}$/i, 3) }];
  return [
    { base: data, smart: true, depth: 0, match: (name, age) =>
      expired(Number(stale.exec(name)?.[1]), age) ? "U-Brain 过期临时文件" : undefined },
    { base: join(data, "cache/t3-assets"), smart: true, depth: 0, match(name, age) {
      const hit = cache.exec(name);
      if (!hit) return;
      if (!hit[1]) return "T3 静态缓存";
      if (expired(Number(hit[1]), age)) return "U-Brain 过期临时文件";
    } },
    recommended(1, join(caches, "Homebrew/downloads"), "Homebrew 下载缓存", /^[a-f0-9]{64}--[^/]+$/),
    recommended(1, join(caches, "pip/http-v2"), "pip 下载缓存", /^(?:[a-f0-9]\/){5}[a-f0-9]{56}(?:\.body)?$/, 5),
    recommended(0.25, join(caches, "go-build"), "Go 编译缓存", /^[a-f0-9]{2}\/[a-f0-9]{64}-[ad]$/, 1),
    ...extra,
    recommended(7, join(home, ".npm/_logs"), "npm 历史日志", /^\d{4}-\d\d-\d\dT[\d_\-]+Z-debug-\d+\.log$/),
    { ...recommended(7, join(home, mac ? "Library/Logs" : ".local/state/logs"), "已轮转的应用日志",
      /^(?:[^./][^/]*\/)?[^/]+\.log\.\d+(?:\.gz)?$/, 1), skipProjects: true },
    aged(30, "manual", join(home, "Downloads"), "下载目录的旧安装包", mac ? /^[^/]+\.pkg$/i : /^[^/]+\.(?:deb|rpm)$/i),
  ];
}

interface Entry {
  item: StorageItem;
  path: string;
  rule: Rule;
  fingerprint: string;
}

async function identify(rule: Rule, path: string, now: number, staged?: string) {
  const info = await lstat(staged ?? path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid!())) return;
  // A new download may retain a much older modification time from its source.
  // Renaming into a private directory changes ctime. Check ctime before moving,
  // then verify the same inode and contents again at the private path.
  const changed = rule.checkCreated && !staged
    ? Math.max(Number(info.mtimeMs), Number(info.birthtimeMs), Number(info.ctimeMs))
    : Number(info.mtimeMs);
  const category = rule.match(relative(rule.base, path), now - changed);
  if (!category || info.blocks <= 0n) return;
  const identity = [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.size, info.blocks].join(":");
  return { identity, fingerprint: identity + ":" + info.ctimeNs, category, bytes: Number(info.blocks) * 512 };
}

// Paths and file identities stay in the daemon. The client can only select IDs from one snapshot.
export async function candidates(homeDir: string, dataDir: string, mac: boolean, signal: AbortSignal, now = Date.now(), busy = runningCacheApps) {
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
  const running = await busy();
  const busyApps = new Set<string>();
  for (const rule of rules(home, data, mac)) {
    if (rule.app && running.has(rule.app)) {
      if (await realpath(rule.base).catch(() => null) === rule.base) busyApps.add(rule.app);
      continue;
    }
    if (rule.base === sep) continue;
    const pending = [{ dir: rule.base, depth: rule.depth }];
    while (pending.length) {
      signal.throwIfAborted();
      const { dir, depth } = pending.pop()!;
      try {
        if (await realpath(dir) !== dir) continue;
        const files = await readdir(dir, { withFileTypes: true });
        if (rule.skipProjects && files.some(file => /^(?:\.git|\.hg|\.svn|package\.json|Cargo\.toml|go\.mod|pyproject\.toml|pom\.xml)$/.test(file.name))) continue;
        for (let start = 0; start < files.length; start += 32) {
          signal.throwIfAborted();
          await Promise.all(files.slice(start, start + 32).map(async file => {
            const path = join(dir, file.name);
            if (file.isDirectory() && depth > 0 && (!rule.descend || rule.descend(relative(rule.base, path)))) pending.push({ dir: path, depth: depth - 1 });
            if (!file.isFile() || !rule.match(relative(rule.base, path), Infinity)) return;
            try {
              const identity = await identify(rule, path, now);
              if (!identity) return;
              const name = path.startsWith(home + sep) ? "~/" + relative(home, path) : path;
              const item = { id: entries.length, name, smart: rule.smart, bytes: identity.bytes, category: identity.category };
              entries.push({ path, rule, item, fingerprint: identity.fingerprint });
              if (entries.length >= 60_000) limit();
            } catch { partial = true; }
          }));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
      }
    }
  }
  limit();
  entries.forEach(({ item }, id) => { item.id = id; });
  return { entries, partial, busyApps: [...busyApps] };
}

export async function removeSelected(entries: Entry[], ids: number[], signal: AbortSignal, clock = Date.now, stage = rename,
  progress?: (count: number) => void, busy = runningCacheApps) {
  const selected = new Set(ids);
  if (!selected.size || [...selected].some(id => !Number.isSafeInteger(id) || !entries[id])) {
    throw new Error("Invalid storage selection");
  }
  let released = 0, removed = 0, skipped = 0, retained = 0;
  let checkAt = 0;
  let running = new Set<string>();
  const staging = new Map<string, string>();
  try {
    for (const id of selected) {
      signal.throwIfAborted();
      const { path, rule, fingerprint, item } = entries[id]!;
      try {
        if (rule.app) {
          if (performance.now() >= checkAt) {
            running = await busy();
            checkAt = performance.now() + 500;
          }
          if (running.has(rule.app)) { skipped++; continue; }
        }
        if (await realpath(path) !== path) { skipped++; continue; }
        let folder = staging.get(rule.base);
        if (!folder) {
          folder = await mkdtemp(join(rule.base, ".ubrain-clean-"));
          staging.set(rule.base, folder);
        }
        const now = await identify(rule, path, clock());
        if (now?.fingerprint !== fingerprint || now.category !== item.category) { skipped++; continue; }
        const staged = join(folder, id + "-" + basename(path));
        await stage(path, staged);
        try {
          const moved = await identify(rule, path, clock(), staged);
          if (moved?.identity !== now.identity) throw new Error("Storage item changed");
          await unlink(staged);
          released += item.bytes;
          removed++;
        } catch {
          // Restore without overwriting a new file created at the original path.
          // Leave the staged copy intact if the original name is already taken.
          try { await link(staged, path); await unlink(staged); }
          catch { retained++; }
          skipped++;
        }
      } catch { skipped++; }
      finally { progress?.(removed + skipped); }
    }
  } finally {
    for (const folder of staging.values()) await rmdir(folder).catch(() => {});
  }
  return { released, removed, skipped, retained };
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
      // A smart request can never include whole folders, Finder selections or manual-only rules.
      if (action.smart && (action.trashIds?.length || action.ids.some(id => !this.entries[id]!.rule.smart))) return;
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
    const before = selection.ids.length ? (await volumes())[0]?.free : undefined;
    report.planned = selection.ids.length;
    if (selection.ids.length) Object.assign(report, await removeSelected(this.entries, selection.ids, signal, clock, rename,
      count => { report.processed = count; }));
    if (previous && selection.trashIds?.length) {
      const { moved, trashedBytes, skipped } = await previous.move(selection.trashIds, signal);
      report.moved = moved;
      report.trashedBytes = trashedBytes;
      report.skipped += skipped;
    }
    report.phase = "scanning";
    this.entries = [];
    report.volumes = await volumes();
    if (before !== undefined && report.volumes[0]) report.freeChange = report.volumes[0].free - before;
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
    report.busyApps = found.busyApps;
    // Downloaded packages use the recoverable Finder action in desktop mode.
    this.entries = report.explorer ? found.entries.filter(e => e.item.category !== "下载目录的旧安装包") : found.entries;
    report.candidates = this.entries.map(({ item }, id) => ({ ...item, id }));
    this.expires = Date.now() + 30 * 60_000;
    report.phase = "ready";
  }
}
