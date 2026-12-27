import { constants } from "node:fs";
import { lstat, open, readdir, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, parse } from "node:path";
import { homedir } from "node:os";
import { redactText } from "../capture/redact.js";
import { MissionError, type MissionRecord, type Proposal } from "./types.js";

const maxFile = 128 * 1024;
const excluded = /^(?:\.|node_modules$|vendor$|target$|build$|dist$|coverage$|__pycache__$|env$|secrets?(?:$|[._-])|credentials?|private[-_]?key|id_(rsa|ecdsa|ed25519)|con$|prn$|aux$|nul$|(?:lpt|com)\d$)|(?:^|[._-])(?:env|secrets?|tokens?|keystore|passwords?|credentials?|api[-_]?keys?)(?:$|[._-])|\.(?:pem|key|pfx|p12|kdbx|jks|sqlite3?|db|log|der|crt|mobileprovision|asc|gpg)$/i;
export function containsSecrets(text: string) {
  return redactText(text).count > 0 ||
    /["'](?:authorization|token|refresh[_-]?token|access[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key)["']\s*:\s*["'][^"'\s]+/i.test(text);
}
export function allowedProjectFileName(part: string) {
  return part !== "" && !excluded.test(part) && !/[\\:\x00-\x1f\x7f]|[ .]$/u.test(part) && part.length <= 200;
}
function parts(path: string) {
  const pieces = path.split("/");
  if (path.length > 500 || pieces.length > 30 || !pieces.every(allowedProjectFileName)) throw new MissionError("路径超出范围或文件受保护");
  return pieces;
}
// A new clone may occupy the same path after approval was requested.
// Keep the directory identity local to the daemon across pauses and restarts.
export async function projectLocation(path: string, expected?: string) {
  if (!isAbsolute(path)) throw new MissionError("项目缺少本地目录");
  const root = await realpath(path).catch(() => "");
  const stat = root && await lstat(root, { bigint: true }).catch(() => null);
  if (!root || root === parse(root).root || root === homedir() || !stat || !stat.isDirectory()) {
    throw new MissionError("项目目录不可用");
  }
  const rootId = stat.dev + ":" + stat.ino;
  if (expected && rootId !== expected) throw new MissionError("项目目录已被替换，请重新选择项目并新建任务");
  return { cwd: root, rootId };
}
export async function projectRoot(path: string, expected?: string) {
  return (await projectLocation(path, expected)).cwd;
}

function missing(e: unknown) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }

// Never follow a link in the workspace, even when a directory has changed since planning.
async function resolveSafe(root: string, path: string, rootId?: string) {
  if (await projectRoot(root, rootId) !== root) throw new MissionError("项目目录已变化");
  let current = root;
  for (const part of parts(path)) {
    current = join(current, part);
    const stat = await lstat(current).catch(e => { if (!missing(e)) throw e; return null; });
    if (stat?.isSymbolicLink()) throw new MissionError("不支持符号链接");
  }
  return current;
}
async function original(root: string | null, path: string, rootId?: string): Promise<string | null> {
  parts(path);
  if (!root) return null;
  const name = await resolveSafe(root, path, rootId);
  const stat = await lstat(name).catch(e => { if (!missing(e)) throw e; return null; });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile) throw new MissionError("仅支持 128 KB 以内的普通文本文件");
  const file = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await file.stat();
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size > maxFile) throw new MissionError("文件已变化");
    const bytes = await file.readFile();
    if (bytes.includes(0)) throw new MissionError("不支持二进制文件");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (containsSecrets(text)) throw new MissionError("文件包含敏感信息，不会读取或改写");
    return text;
  } finally { await file.close(); }
}

export class Workspace {
  constructor(private readonly run: Pick<MissionRecord, "root" | "rootId" | "files">) {}

  async browse(path: string, query?: string) {
    const directories = [path];
    const entries: string[] = [];
    const needle = query?.toLowerCase();
    let exhausted = false;
    // Bound each lookup even in generated trees. Each directory goes through
    // the same project identity, link and protected-name checks as model reads.
    for (const directory of directories) {
      const prefix = directory ? directory + "/" : "";
      const names = await this.entries(directory).catch(error => {
        if (directory === path) throw error;
        exhausted = true;
        return [];
      });
      for (const name of names) {
        const entry = prefix + name;
        if (entry.length > 500 || entry.split("/").length > 30) continue;
        if (needle && name.endsWith("/")) {
          if (directories.length < 256) directories.push(entry.slice(0, -1));
          else exhausted = true;
        }
        if (needle && !entry.toLowerCase().includes(needle)) continue;
        if (entries.length >= 150) return { entries, truncated: true };
        entries.push(entry);
      }
    }
    return { entries, truncated: exhausted };
  }

  async entries(path: string) {
    const prefix = path === "." || path === "" ? "" : parts(path).join("/") + "/";
    const entries = new Set<string>();
    if (this.run.root) {
      const dir = prefix ? await resolveSafe(this.run.root, path, this.run.rootId) : await projectRoot(this.run.root, this.run.rootId);
      if (!prefix && dir !== this.run.root) throw new MissionError("项目目录已变化");
      const rows = await readdir(dir, { withFileTypes: true }).catch(e => { if (!missing(e)) throw e; return []; });
      for (const row of rows) {
        if (allowedProjectFileName(row.name) && (row.isDirectory() || row.isFile())) entries.add(row.name + (row.isDirectory() ? "/" : ""));
      }
    }
    for (const f of this.run.files) if (f.path.startsWith(prefix)) {
      const name = f.path.slice(prefix.length);
      entries.add(name.includes("/") ? name.split("/")[0] + "/" : name);
    }
    return [...entries].sort();
  }

  async list(path: string) {
    return (await this.entries(path)).slice(0, 300).join("\n") || "（空目录）";
  }

  async image(path: string) {
    if (!this.run.root || !/\.(png|jpe?g|webp|gif|avif|heic|heif)$/i.test(path)) throw new MissionError("无法预览此图片");
    const name = await resolveSafe(this.run.root, path, this.run.rootId);
    const stat = await lstat(name);
    const limit = 30 * 1024 * 1024;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new MissionError("仅支持 30 MB 以内的普通图片文件");
    const file = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await file.stat();
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.size > limit) throw new MissionError("文件已变化");
      const bytes = await file.readFile();
      const magic = bytes.toString("hex",0,4);
      if (!(magic === "89504e47" || magic.startsWith("ffd8ff") || magic === "47494638" ||
          bytes.toString("ascii",8,12) === "WEBP" || bytes.toString("ascii",4,8) === "ftyp")) throw new MissionError("图片格式不可用");
      return bytes;
    } finally { await file.close(); }
  }

  async read(path: string) {
    const text = this.run.files.find(f => f.path === path)?.content ?? await original(this.run.root, path, this.run.rootId);
    if (text === null) throw new MissionError("文件不存在");
    return text;
  }

  async accept(proposal: Proposal) {
    const current = this.run.files.find(f => f.path === proposal.path);
    const base = current?.content ?? await original(this.run.root, proposal.path, this.run.rootId);
    if (!current && base !== proposal.original) throw new MissionError("工作区文件已变化，请重新检查");
    if (base === proposal.content) return;
    await this.stage(proposal.path, proposal.content, base ?? undefined);
  }

  async stage(path: string, content: string, before?: string) {
    const files = this.run.files;
    const staged = files.find(f => f.path === path);
    const base = staged ? staged.original : await original(this.run.root, path, this.run.rootId);
    const text = staged?.content ?? base;
    if (before !== undefined) {
      if (text !== "" || before !== "") {
        if (!before || text == null || text.split(before).length !== 2) throw new MissionError("替换文本需要在文件里唯一匹配");
        content = text.replace(before, () => content);
      }
    } else if (base !== null) {
      throw new MissionError("已有项目文件请使用 edit 精确修改");
    }
    if (content.includes("\0")) throw new MissionError("仅支持文本文件");
    if (containsSecrets(content)) throw new MissionError("不能写入敏感内容");
    if (Buffer.byteLength(content) > maxFile || (!staged && files.length >= 24) ||
        files.filter(f => f !== staged).reduce((n, f) => n + Buffer.byteLength(f.content), Buffer.byteLength(content)) > 768 * 1024) {
      throw new MissionError("超出文件数量或大小限制");
    }
    if (files.some(f => f !== staged && (f.path.toLowerCase() === path.toLowerCase() ||
      f.path.startsWith(path + "/") || path.startsWith(f.path + "/")))) throw new MissionError("文件路径冲突");
    if (staged) staged.content = content;
    else files.push({ path, content, original: base });
    return "已暂存 " + path + "，共 " + content.length + " 字符";
  }
}

// Parse without running any project or generated code.
export function inspectFile(path: string, text: string) {
  const ext = extname(path).slice(1).toLowerCase();
  if (ext === "json") {
    JSON.parse(text);
    return "JSON 解析通过";
  }
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(ext)) {
    const loader = ext === "jsx" || ext === "tsx" ? ext : ext.endsWith("ts") ? "ts" : "js";
    new Bun.Transpiler({ loader }).scan(text);
    return "源码语法检查通过";
  }
  if (!text.trim()) throw new MissionError("文件内容为空");
  return "已检查文本非空";
}
export function validateFiles(files: Proposal[]) {
  return files.map(f => {
    try { return { ok: true, text: f.path + " · " + inspectFile(f.path, f.content) }; }
    catch { return { ok: false, text: f.path + " · 文件校验失败，请检查语法或空内容" }; }
  });
}

// Both an inline approval and "apply after review" can target the same checkout.
// Hold the same lock across validation, temporary files and all final renames.
const applying = new Set<string>();
export async function applyFiles(root: string, files: Proposal[], ensure?: () => void, rootId?: string) {
  if (applying.has(root)) throw new MissionError("该项目正在写入其他变更，请稍后重试");
  applying.add(root);
  try { await applyChecked(root, files, ensure, rootId); }
  finally { applying.delete(root); }
}

// Check the whole set before the first write;
// an interrupted application can be retried without rewriting already applied files.
async function applyChecked(root: string, files: Proposal[], ensure?: () => void, rootId?: string) {
  const verify = async (f: Proposal) => {
    const current = await original(root, f.path, rootId);
    if (current === f.content) return false;
    if (current !== f.original) throw new MissionError(f.path + " 已被其他人修改，未覆盖");
    return true;
  };
  for (const f of files) await verify(f);
  for (const f of files) {
    if (!await verify(f)) continue;
    const file = await resolveSafe(root, f.path, rootId);
    ensure?.();
    await mkdir(dirname(file), { recursive: true });
    await resolveSafe(root, f.path, rootId);
    ensure?.();
    if (f.original === null) {
      await writeFile(file, f.content, { flag: "wx", mode: 0o600 });
    } else {
      const temp = join(dirname(file), ".ub-mission-" + randomUUID());
      try {
        await writeFile(temp, f.content, { flag: "wx", mode: (await lstat(file)).mode & 0o777 });
        if (await verify(f)) {
          ensure?.();
          await rename(temp, file);
        }
      } finally { await unlink(temp).catch(() => undefined); }
    }
  }
}

// Per-turn checkpoints only cover files the harness itself wrote. A shell
// command, deployment, or later manual edit is never silently rolled back.
export function recordWrites(run: MissionRecord, writes: Proposal[]) {
  const before = new Map((run.beforeWrite ?? []).map(f => [f.path,f]));
  for (const write of writes) {
    const earlier = before.get(write.path);
    before.set(write.path, earlier && earlier.content === write.original
      ? { ...write, original:earlier.original } : { ...write });
  }
  run.beforeWrite = [...before.values()].filter(f => f.content !== f.original);
}

export async function rewindFiles(root: string, files: Proposal[], ensure: () => void, rootId?: string) {
  if (applying.has(root)) throw new MissionError("项目正在写入，请稍后重试");
  applying.add(root);
  try {
    const reverse: Proposal[] = [];
    const added: Proposal[] = [];
    for (const f of files) {
      const current = await original(root, f.path, rootId);
      if (current === f.original) continue;
      if (current !== f.content) throw new MissionError(f.path + " 已被其他人修改，未覆盖");
      if (f.original === null) added.push(f);
      else reverse.push({ path:f.path, original:f.content, content:f.original });
    }
    await applyChecked(root, reverse, ensure, rootId);
    for (const f of added) {
      const path = await resolveSafe(root, f.path, rootId);
      if (await original(root,f.path,rootId) !== f.content) throw new MissionError("文件已变化，已停止恢复");
      ensure();
      await unlink(path);
    }
  } finally { applying.delete(root); }
}
