// A dedicated Chromium profile per local account and exact set of sites.
// The visible hand-off is a normal Chrome process, with no debugging port or
// pipe. Only the user interacts with login fields. Never export cookies.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findChromium } from "../deck/device-browser.js";
import { MissionError } from "./types.js";

export function browserProfile(dataDir: string, owner: string, origins: string[]) {
  const scope = JSON.stringify([owner, [...new Set(origins)].sort()]);
  const path = join(realpathSync(dataDir), "missions", "browser", createHash("sha256").update(scope).digest("hex"));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== resolve(path)) throw new MissionError("专用浏览器目录已变化");
  return path;
}

export function manualBrowser(profile: string, origin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const chrome = findChromium();
  if (!chrome) throw new MissionError("请安装 Chrome 或 Chromium 后继续");
  return new Promise<{ ok: boolean; output: string }>((resolve, reject) => {
    const child = spawn(chrome.path, [
      "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions",
      "--disable-background-mode", "--disable-background-networking", "--disable-component-update",
      "--user-data-dir=" + profile, "--app=" + origin,
    ], { stdio: "ignore", env: {
      HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8",
      ...Object.fromEntries(["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
        .filter(k => process.env[k]).map(k => [k, process.env[k]])),
    } });
    let forced: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill();
      forced = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2500);
      forced.unref();
    };
    const until = AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)]);
    until.addEventListener("abort", stop, { once: true });
    const clean = () => { until.removeEventListener("abort", stop); clearTimeout(forced); };
    child.once("error", () => { clean(); reject(new MissionError("无法打开本机专用浏览器")); });
    child.once("close", code => {
      clean();
      if (until.aborted || code !== 0) return resolve({ ok: false, output: "接管中断或已超时，未确认登录状态" });
      resolve({ ok: true, output: "用户已关闭接管窗口。登录状态尚未核实，请重新 open 所需页面检查，不得假设操作成功。" });
    });
  });
}
