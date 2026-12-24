import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";

/**
 * 设备浏览器的常用链接：从本机平时用的 Chrome 读书签，首次启动时导入设备浏览器的配置目录，
 * 并生成开始页（对端正在运行的本地服务 + 本机书签）。
 *
 * 设备浏览器必须是独立的 Chrome 进程（代理参数按进程生效），拿不到主配置的书签，所以这里只读主配置、
 * 写设备配置，从不改动主配置。
 */

export type LinkNode = { type: "url"; name: string; url: string } | { type: "folder"; name: string; children: LinkNode[] };

export interface BookmarkSet {
  /** 书签栏。 */
  bar: LinkNode[];
  /** 其他书签与移动设备书签。 */
  other: LinkNode[];
}

export interface DeviceServiceLink {
  port: number;
  host: string;
  command: string;
  project: string;
}

export type ServicesResult = { items: DeviceServiceLink[] } | { error: string };

const MAX_LINKS = 5_000;
const MAX_DEPTH = 12;
const MAX_NAME = 200;
const MAX_URL = 4_096;
const IMPORTED_MARKER = "u-brain-bookmarks-imported";
/** Chrome 固定的三个根节点 GUID。 */
const ROOT_GUIDS = {
  bookmark_bar: "0bc5d13f-2cba-5d74-951f-3f233fe6c908",
  other: "82b081ec-3dd3-529c-8475-ab6c344590dd",
  synced: "4cf2e351-0e85-532b-bb37-df045d8f8d0f",
} as const;

/** 和设备浏览器同一种浏览器的主数据目录（找不到返回 null）。 */
export function mainBrowserDataDir(browserName: string, platform: NodeJS.Platform = process.platform, home = homedir()): string | null {
  const mac: Record<string, string> = {
    "Google Chrome": "Library/Application Support/Google/Chrome",
    Chromium: "Library/Application Support/Chromium",
    "Microsoft Edge": "Library/Application Support/Microsoft Edge",
    "Brave Browser": "Library/Application Support/BraveSoftware/Brave-Browser",
  };
  const linux: Record<string, string> = {
    "Google Chrome": ".config/google-chrome",
    Chromium: ".config/chromium",
    "Microsoft Edge": ".config/microsoft-edge",
    "Brave Browser": ".config/BraveSoftware/Brave-Browser",
  };
  const rel = platform === "darwin" ? mac[browserName] : platform === "linux" ? linux[browserName] : undefined;
  return rel ? join(home, rel) : null;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 文件不存在返回 null；存在但读不了、不是 JSON 对象时抛错，免得把“读失败”当成“没有”。 */
async function readJsonStrict(file: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
  const value = record(JSON.parse(text));
  if (!value) throw new Error(`${file} 格式不对`);
  return value;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 主数据目录里最近使用的配置名（Default、Profile 1…）。 */
async function lastUsedProfile(dataDir: string): Promise<string> {
  const state = await readJson(join(dataDir, "Local State"));
  const name = record(state?.profile)?.last_used;
  return typeof name === "string" && /^[\w .-]{1,64}$/u.test(name) && !name.includes("..") ? name : "Default";
}

function linkUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** 只保留 http(s) 书签和非空文件夹，限制深度和总数。 */
function sanitize(children: unknown, budget: { left: number }, depth = 0): LinkNode[] {
  if (!Array.isArray(children) || depth > MAX_DEPTH) return [];
  const out: LinkNode[] = [];
  for (const raw of children) {
    if (budget.left <= 0) break;
    const node = record(raw);
    if (!node) continue;
    const name = typeof node.name === "string" ? node.name.slice(0, MAX_NAME) : "";
    if (node.type === "url") {
      const url = linkUrl(node.url);
      if (!url) continue;
      budget.left -= 1;
      out.push({ type: "url", name, url });
    } else if (node.type === "folder") {
      const nested = sanitize(node.children, budget, depth + 1);
      if (nested.length > 0) out.push({ type: "folder", name, children: nested });
    }
  }
  return out;
}

/** 读主浏览器最近使用配置的书签（本地书签 + 账号书签合并）；没有书签返回 null，文件存在但读不了时抛错。 */
export async function readMainBookmarks(dataDir: string): Promise<BookmarkSet | null> {
  const profile = join(dataDir, await lastUsedProfile(dataDir));
  const budget = { left: MAX_LINKS };
  const set: BookmarkSet = { bar: [], other: [] };
  for (const file of ["Bookmarks", "AccountBookmarks"]) {
    const roots = record((await readJsonStrict(join(profile, file)))?.roots);
    if (!roots) continue;
    set.bar.push(...sanitize(record(roots.bookmark_bar)?.children, budget));
    set.other.push(...sanitize(record(roots.other)?.children, budget));
    set.other.push(...sanitize(record(roots.synced)?.children, budget));
  }
  return set.bar.length + set.other.length > 0 ? set : null;
}

function countUrls(children: unknown): number {
  if (!Array.isArray(children)) return 0;
  let total = 0;
  for (const raw of children) {
    const node = record(raw);
    // 只数 http(s)：「设备首页」这类 file: 链接不算用户书签。
    if (node?.type === "url" && linkUrl(node.url)) total += 1;
    else if (node?.type === "folder") total += countUrls(node.children);
  }
  return total;
}

/** 设备配置里是否已有用户书签；文件存在但读不了时当作有，宁可不导入也不覆盖。 */
async function profileHasBookmarks(profile: string): Promise<boolean> {
  for (const file of ["Bookmarks", "AccountBookmarks"]) {
    let roots: Record<string, unknown> | null;
    try {
      roots = record((await readJsonStrict(join(profile, "Default", file)))?.roots);
    } catch {
      return true;
    }
    if (!roots) continue;
    if (Object.values(roots).some((root) => countUrls(record(root)?.children) > 0)) return true;
  }
  return false;
}

/** Chrome 的时间戳：1601-01-01 起的微秒数。 */
function chromeTime(now: number): string {
  return String((BigInt(now) + 11_644_473_600_000n) * 1000n);
}

/** 生成 Chrome Bookmarks 文件内容（不带 checksum，Chrome 读取时自行补上）。 */
export function bookmarksFile(set: BookmarkSet, home: { name: string; url: string } | null, now = Date.now()): string {
  let nextId = 4;
  const added = chromeTime(now);
  const encode = (node: LinkNode): Record<string, unknown> => {
    const base = { date_added: added, date_last_used: "0", guid: randomUUID(), id: String(nextId++), name: node.name };
    return node.type === "url"
      ? { ...base, type: "url", url: node.url }
      : { ...base, children: node.children.map(encode), date_modified: "0", type: "folder" };
  };
  const root = (id: string, guid: string, name: string, children: LinkNode[]) => ({
    children: children.map(encode),
    date_added: added,
    date_last_used: "0",
    date_modified: "0",
    guid,
    id,
    name,
    type: "folder",
  });
  const bar: LinkNode[] = home ? [{ type: "url", name: home.name, url: home.url }, ...set.bar] : set.bar;
  return JSON.stringify(
    {
      roots: {
        bookmark_bar: root("1", ROOT_GUIDS.bookmark_bar, "书签栏", bar),
        other: root("2", ROOT_GUIDS.other, "其他书签", set.other),
        synced: root("3", ROOT_GUIDS.synced, "移动设备书签", []),
      },
      version: 1,
    },
    null,
    2,
  );
}

/**
 * 首次启动时把书签写进设备浏览器的配置目录（调用方保证浏览器没开着）。
 * 导入成功只做一次：之后用户在设备浏览器里的增删都保留；配置里原本就有书签时也不覆盖。
 * source 为 null（主浏览器没书签或暂时读不了）时只写「设备首页」、不记已导入，下次启动再试。
 * 返回是否应打开书签栏（真正导入了书签，或第一次写书签文件）。
 */
export async function importBookmarks(profile: string, source: BookmarkSet | null, home: { name: string; url: string }): Promise<boolean> {
  const marker = join(profile, IMPORTED_MARKER);
  if ((await readFile(marker, "utf8").catch(() => null)) !== null) return false;
  if (await profileHasBookmarks(profile)) {
    await writeFileAtomic(marker, `${new Date().toISOString()}\n`);
    return false;
  }
  const file = join(profile, "Default", "Bookmarks");
  const existed = (await readFile(file, "utf8").catch(() => null)) !== null;
  await writeFileAtomic(file, bookmarksFile(source ?? { bar: [], other: [] }, home));
  if (source) await writeFileAtomic(marker, `${new Date().toISOString()}\n`);
  return source !== null || !existed;
}

/** 对端设备总览返回的服务列表，只取需要的字段。 */
export function parseServices(value: unknown): DeviceServiceLink[] {
  if (!Array.isArray(value)) throw new Error("对端返回的服务列表格式不对");
  const items: DeviceServiceLink[] = [];
  for (const raw of value.slice(0, 64)) {
    const item = record(raw);
    const port = Number(item?.port);
    if (!item || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
    items.push({
      port,
      host: item.host === "[::1]" ? "[::1]" : "localhost",
      command: typeof item.command === "string" ? item.command.slice(0, 80) : "",
      project: typeof item.project === "string" ? item.project.slice(0, 80) : "",
    });
  }
  return items;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** 书签按文件夹路径分组（只展开一层分组标题，深层文件夹用 “A / B” 表示）。 */
function groups(nodes: LinkNode[], path: string, out: Array<{ title: string; links: Array<{ name: string; url: string }> }>): void {
  const links: Array<{ name: string; url: string }> = [];
  for (const node of nodes) if (node.type === "url") links.push({ name: node.name, url: node.url });
  if (links.length > 0) out.push({ title: path, links });
  for (const node of nodes) if (node.type === "folder") groups(node.children, path === "" ? node.name : `${path} / ${node.name}`, out);
}

export interface StartPageInput {
  deviceName: string;
  color: number;
  services: ServicesResult;
  bookmarks: BookmarkSet | null;
  generatedAt?: Date;
}

/** 开始页 HTML：对端本地服务 + 本机书签（带筛选框），不引用任何网络资源。 */
export function startPageHtml(input: StartPageInput): string {
  const hex = `#${(input.color & 0xffffff).toString(16).padStart(6, "0")}`;
  const name = escapeHtml(input.deviceName);
  const time = (input.generatedAt ?? new Date()).toLocaleString("zh-CN", { hour12: false });
  const link = (url: string, title: string, detail: string): string =>
    `<li><a href="${escapeHtml(url)}"><span class="t">${escapeHtml(title || url)}</span><span class="d">${escapeHtml(detail)}</span></a></li>`;

  let services: string;
  if ("error" in input.services) {
    services = `<p class="muted">读取失败：${escapeHtml(input.services.error)}</p>`;
  } else if (input.services.items.length === 0) {
    services = `<p class="muted">没有发现正在运行的开发服务。</p>`;
  } else {
    services = `<ul class="grid">${input.services.items
      .map((item) => {
        const url = `http://${item.host}:${item.port}/`;
        return link(url, `${item.host}:${item.port}`, [item.project, item.command].filter(Boolean).join(" · "));
      })
      .join("")}</ul>`;
  }

  const sections: Array<{ title: string; links: Array<{ name: string; url: string }> }> = [];
  if (input.bookmarks) {
    groups(input.bookmarks.bar, "", sections);
    const other: typeof sections = [];
    groups(input.bookmarks.other, "", other);
    sections.push(...other.map((section) => ({ ...section, title: section.title === "" ? "其他书签" : `其他书签 / ${section.title}` })));
  }
  const bookmarks =
    sections.length === 0
      ? `<p class="muted">没有读到本机浏览器的书签。</p>`
      : sections
          .map(
            (section) =>
              `<section class="group"><h3>${escapeHtml(section.title === "" ? "书签栏" : section.title)}</h3><ul class="grid">${section.links
                .map((item) => link(item.url, item.name, hostOf(item.url)))
                .join("")}</ul></section>`,
          )
          .join("");

  const style = `body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#222;background:#fafafa}
header{background:${hex};color:#fff;padding:18px 32px}header h1{margin:0;font-size:20px}header p{margin:4px 0 0;opacity:.85;font-size:13px}
main{padding:16px 32px 40px;max-width:1100px}h2{font-size:16px;margin:24px 0 8px}h3{font-size:13px;color:#666;margin:16px 0 6px;font-weight:500}
.grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:6px}
.grid a{display:block;padding:8px 10px;background:#fff;border:1px solid #e5e5e5;border-radius:8px;text-decoration:none;color:inherit;overflow:hidden}
.grid a:hover{border-color:${hex}}.t{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.d{display:block;font-size:12px;color:#888;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.muted{color:#888}#q{width:100%;max-width:420px;padding:7px 10px;border:1px solid #ddd;border-radius:8px;font:inherit}
footer{margin-top:32px;color:#888;font-size:12px}footer code{background:#eee;padding:1px 5px;border-radius:4px}`;
  const script = `const q=document.getElementById("q");q.addEventListener("input",()=>{const v=q.value.trim().toLowerCase();for(const li of document.querySelectorAll("#bookmarks li")){li.hidden=v!==""&&!li.textContent.toLowerCase().includes(v)&&!li.querySelector("a").href.toLowerCase().includes(v);}for(const s of document.querySelectorAll("#bookmarks .group")){s.hidden=!s.querySelector("li:not([hidden])");}});`;

  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${name} · 设备浏览器</title><style>${style}</style>
<header><h1>${name} 的浏览器</h1><p>所有请求都经由 ${name} 发出 · 生成于 ${escapeHtml(time)}</p></header>
<main>
<h2>${name} 上正在运行的本地服务</h2>${services}
<h2>书签（来自本机浏览器）</h2><input id="q" type="search" placeholder="筛选书签" autofocus>
<div id="bookmarks">${bookmarks}</div>
<footer><p>这个窗口里的 <code>localhost</code>、<code>127.0.0.1</code>、局域网地址和内网，结果都和在 ${name} 上打开一样；地址不会被改写。本机自己的服务请用平时的浏览器打开。</p>
<p>${name} 离线或 U-Brain 没在运行时，页面会直接打不开，不会退回本机网络。这一页在每次从指挥台打开设备浏览器时刷新。</p></footer>
</main><script>${script}</script></html>`;
}
