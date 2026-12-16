import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import type { TunnelSession } from "../dispatch/tunnel.js";
import { buildMacOsRemoteHostHelper } from "./remote-desktop/host-macos.js";

export type DeviceResource = "thumbnail" | "services";

const run = promisify(execFile);
const MAX_PNG = 1024 * 1024;
const MAX_SERVICES = 64;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const devCommand = /^(?:node|nodejs|bun|deno|next-server|vite|python(?:3(?:\.\d+)?)?|uvicorn|gunicorn|ruby|php|java|dotnet|go|flask|rails|http-server)$/iu;
const busy = new Set<DeviceResource>();

export function parseListeners(output: string) {
  const items = new Map<number, { pid: number; command: string; port: number; host: string }>();
  let pid = 0;
  let command = "";
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      command = "";
    }
    if (line.startsWith("c")) command = line.slice(1);
    if (!Number.isSafeInteger(pid) || pid < 1 || !devCommand.test(command)) continue;
    const match = /^n(127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]):(\d+)$/u.exec(line);
    if (!match) continue;
    const port = Number(match[2]);
    if (port < 1024 || port > 65_535 || items.has(port)) continue;
    const host = match[1]?.startsWith("[") ? "[::1]" : "127.0.0.1";
    items.set(port, { pid, command, port, host });
    if (items.size === MAX_SERVICES) break;
  }
  return [...items.values()].sort((left, right) => left.port - right.port);
}

export function serviceList(listeners: ReturnType<typeof parseListeners>, directories: string) {
  const projects = new Map<number, string>();
  let pid = 0;
  for (const line of directories.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n/")) projects.set(pid, basename(line.slice(1)).slice(0, 80));
  }
  return listeners.map(({ pid, ...service }) => ({ ...service, project: projects.get(pid) ?? "" }));
}

async function discover() {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("当前系统不支持开发服务发现");
  const lsof = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  const query = async (args: string[]) => {
    try {
      const result = await run(lsof, ["-nP", "-a", "-u", String(uid), ...args], { timeout: 4000, maxBuffer: 512 * 1024 });
      return result.stdout;
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return "";
      throw new Error("无法读取本机开发服务，请确认系统可用 lsof");
    }
  };
  const listeners = parseListeners(await query(["-iTCP", "-sTCP:LISTEN", "-Fpcn"]));
  if (!listeners.length) return [];
  const pids = [...new Set(listeners.map((item) => item.pid))];
  const directories = await query(["-p", pids.join(","), "-d", "cwd", "-Fpn"]).catch(() => "");
  return serviceList(listeners, directories);
}

export function validPreview(bytes: Buffer): boolean {
  if (bytes.length < 33 || bytes.length > MAX_PNG || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") return false;
  return [16, 20].every((offset) => bytes.readUInt32BE(offset) > 0 && bytes.readUInt32BE(offset) <= 480);
}

function png(bytes: Buffer) {
  if (!validPreview(bytes)) throw new Error("预览图无效");
  return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
}

export async function readDeviceInfo(resource: DeviceResource): Promise<Response> {
  if (busy.has(resource)) throw new Error("设备正在处理请求，请稍后重试");
  busy.add(resource);
  try {
    if (resource === "services") return Response.json(await discover());
    try {
      const app = await buildMacOsRemoteHostHelper();
      const output = await run(join(app, "Contents", "MacOS", "UBrainRemoteHost"), ["--thumbnail"], {
        encoding: "buffer", timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_PNG,
      });
      return png(output.stdout);
    } catch {
      throw new Error("桌面预览不可用，请检查 macOS 版本及屏幕录制权限");
    }
  } finally {
    busy.delete(resource);
  }
}

export async function requestDeviceInfo(session: TunnelSession, resource: DeviceResource): Promise<Response> {
  if (!session.supportsDeviceInfo) throw new Error("请先更新目标设备的 U-Brain");
  const result = await session.fetch(`/${resource}`, { target: "device", method: "GET", headers: [] });
  if (!result.ok || !result.body) throw new Error("对端请求失败");
  const reader = result.body.getReader();
  const limit = resource === "thumbnail" ? MAX_PNG : 64 * 1024;
  const parts: Buffer[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error("设备响应过大");
    }
    parts.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(parts);
  const response = resource === "thumbnail" ? png(bytes) : Response.json(JSON.parse(bytes.toString("utf8")));
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}
