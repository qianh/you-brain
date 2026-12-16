import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, opendir, rm, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";

import { FILE_MAX_BYTES } from "./types.js";

export interface SharedEntry {
  name: string;
  size: number;
  directory: boolean;
}

function allowedSegment(name: string): boolean {
  return name.length > 0 && name.length <= 200 && !name.startsWith(".") && name === name.trim()
    && !/[\x00-\x1f\x7f/\\:]/u.test(name);
}

export async function sharedDirectory(downloads: string, path: string, create: boolean): Promise<string> {
  if (typeof path !== "string" || path.length > 1024) throw new Error("目录路径无效");
  const parts = path === "" ? [] : path.split("/");
  if (parts.length > 32 || !parts.every(allowedSegment)) throw new Error("目录路径无效");
  await mkdir(downloads, { recursive: true });
  if (!(await lstat(downloads)).isDirectory()) throw new Error("下载目录不可用");
  let current = downloads;
  for (const part of ["U-Brain", ...parts]) {
    current = join(current, part);
    if (create || current === join(downloads, "U-Brain")) {
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    if (!(await lstat(current)).isDirectory()) throw new Error("目录不可用，不能访问链接");
  }
  return current;
}

export async function listSharedFiles(downloads: string, path: string, page = 0): Promise<{ entries: SharedEntry[]; more: boolean }> {
  if (!Number.isSafeInteger(page) || page < 0) throw new Error("目录页码无效");
  const directory = await sharedDirectory(downloads, path, false);
  const entries: SharedEntry[] = [];
  let skip = page * 2000;
  let more = false;
  for await (const entry of await opendir(directory)) {
    if (!allowedSegment(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
    const info = await lstat(join(directory, entry.name)).catch(() => null);
    if (!info || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) continue;
    if (skip > 0) { skip -= 1; continue; }
    if (entries.length >= 2000) { more = true; break; }
    entries.push({ name: entry.name, directory: info.isDirectory(), size: info.isDirectory() ? 0 : info.size });
  }
  entries.sort((left, right) => Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name));
  return { entries, more };
}

export function fileVersion(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
}

export async function openSharedFile(downloads: string, relative: string): Promise<FileHandle> {
  const parts = relative.split("/");
  const name = parts.pop();
  if (!name || relative.startsWith("/") || !allowedSegment(name)) throw new Error("文件路径无效");
  const directory = await sharedDirectory(downloads, parts.join("/"), false);
  const path = join(directory, name);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > FILE_MAX_BYTES) throw new Error("只能下载 4 GB 以内的普通文件");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fileVersion(await handle.stat()) !== fileVersion(info)) throw new Error("文件已变化");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export interface PartialUpload {
  key: string;
  directory: string;
  name: string;
  path: string;
  handle: FileHandle;
  size: number;
  received: number;
  stamp?: string;
}

const paused = new Map<string, { upload: PartialUpload; timer: ReturnType<typeof setTimeout> }>();
const completed = new Map<string, { path: string; size: number; directory: string; name: string }>();

export function uploadKey(downloads: string, peer: string, id: string): string {
  if (!peer) throw new Error("缺少传输设备标识");
  return JSON.stringify([downloads, peer, id]);
}

function takePaused(key: string): PartialUpload | undefined {
  const previous = paused.get(key);
  if (!previous) return;
  clearTimeout(previous.timer);
  paused.delete(key);
  return previous.upload;
}

export async function discardPaused(key: string): Promise<void> {
  const partial = takePaused(key);
  if (partial) await closePartial(partial);
}

export async function closePartial(partial: Pick<PartialUpload, "handle" | "path">): Promise<void> {
  try {
    const actual = await partial.handle.stat();
    const entry = await lstat(partial.path).catch(() => null);
    if (entry && entry.ino === actual.ino && entry.dev === actual.dev) {
      await rm(partial.path, { force: true }).catch(() => undefined);
    }
  } finally {
    await partial.handle.close().catch(() => undefined);
  }
}

export async function pauseUpload(upload: PartialUpload): Promise<void> {
  upload.stamp = fileVersion(await upload.handle.stat());
  if (paused.size >= 32) void discardPaused(paused.keys().next().value!);
  void discardPaused(upload.key);
  const timer = setTimeout(() => void discardPaused(upload.key), 9 * 60_000);
  timer.unref?.();
  paused.set(upload.key, { upload, timer });
}

export async function beginUpload(key: string, directory: string, name: string, size: number): Promise<PartialUpload | string> {
  if (!allowedSegment(name)) throw new Error("文件名无效");
  const previous = completed.get(key) ?? paused.get(key)?.upload;
  if (previous && (previous.name !== name || previous.size !== size || previous.directory !== directory)) {
    throw new Error("续传文件与原任务不一致");
  }
  const saved = completed.get(key);
  if (saved) return saved.path;
  const partial = takePaused(key);
  if (partial) {
    try {
      const info = await partial.handle.stat();
      if (info.size !== partial.received || info.nlink !== 1 || partial.stamp !== fileVersion(info) || fileVersion(await lstat(partial.path)) !== partial.stamp) {
        throw new Error("临时文件已变化，请重新上传");
      }
      return partial;
    } catch (error) {
      await closePartial(partial);
      throw error;
    }
  }
  const path = join(directory, `.ubrain-${randomUUID()}.part`);
  const handle = await open(path, "wx", 0o600);
  return { key, directory, name, size, path, handle, received: 0 };
}

export async function publishUpload(upload: PartialUpload): Promise<string> {
  const { directory, path, name, size, key } = upload;
  const info = await upload.handle.stat();
  if (info.size !== size || info.nlink !== 1 || fileVersion(await lstat(path)) !== fileVersion(info)) {
    throw new Error("临时文件已变化，请重新上传");
  }
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const target = join(directory, attempt ? `${stem} (${attempt})${ext}` : name);
    try {
      await link(path, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    if (completed.size >= 256) completed.delete(completed.keys().next().value!);
    completed.set(key, { directory, size, path: target, name });
    return target;
  }
  throw new Error("重名文件过多");
}
