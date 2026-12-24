/**
 * 跨平台一键重新编译并就地部署本机（各设备拉取最新代码后统一执行 `bun run redeploy`）：
 *
 * - macOS：
 *   - 默认（未传 `--full` 且 `/Applications/U-Brain.app` 已存在）：`build:daemon` + `install:app`（约 35 秒，热替换 daemon/web/vendor/dsh 并自动重启 App）。
 *   - 传 `--full` 或 `/Applications/U-Brain.app` 不存在：走完整 `.app` 打包并替换 `/Applications/U-Brain.app`。
 *     装着的是原生壳（Info.plist 有 `UBrainShell=native`）就打原生壳，否则打 Tauri 壳。
 * - Linux（VPS 主控 / 服务器）：
 *   - 执行 `build:server` 产出最新服务器包与 `relay/`；
 *   - 直接运行包内 `install.sh`：整体更新 `you-brain`（二进制、web、vendor），若本机装有 `u-brain-relay` 则自动同步中转源码、注销旧 Telegram Webhook、清空 `BOT_TOKEN`、检查 coturn 并重启 `u-brain-relay` 与 `you-brain` 服务。
 */
import { cp, readdir, rm, stat } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runInstall } from "./build-cache.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bun = process.execPath;
// 用绝对路径启动时 PATH 里可能没有 bun，后面 `bun run build:daemon` 等脚本里写的 `bun ...` 会找不到。
process.env.PATH = [dirname(bun), process.env.PATH ?? ""].filter((part) => part !== "").join(delimiter);
const fullBundle = process.argv.includes("--full");

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/**
 * 用新包替换已装的 App，但保留 `.app` 目录本身、只换里面的内容。
 * Dock 里固定的图标按目录的文件身份找 App：整个删掉再复制，目录换了身份，Dock 就显示成禁止符号。
 */
async function replaceBundleInPlace(source: string, target: string): Promise<void> {
  if (!(await exists(target))) {
    await cp(source, target, { recursive: true, verbatimSymlinks: true });
    return;
  }
  for (const name of await readdir(target)) await rm(join(target, name), { recursive: true, force: true });
  for (const name of await readdir(source)) {
    await cp(join(source, name), join(target, name), { recursive: true, verbatimSymlinks: true });
  }
}

async function isNativeShell(app: string): Promise<boolean> {
  const child = Bun.spawn(["plutil", "-extract", "UBrainShell", "raw", join(app, "Contents", "Info.plist")], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const value = await new Response(child.stdout).text();
  return (await child.exited) === 0 && value.trim() === "native";
}

async function run(args: string[], cwd = root): Promise<void> {
  console.log(`$ ${args.join(" ")}`);
  const child = Bun.spawn(args, { cwd, stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${args[0] ?? "command"} 退出 ${code}`);
}

await runInstall([bun, "install"], root, { directFirst: true });

if (process.platform === "darwin") {
  const appPath = "/Applications/U-Brain.app";
  await run([bun, "run", "build:daemon"]);
  if (!fullBundle && (await exists(appPath))) {
    await run([bun, "run", "install:app", appPath]);
  } else {
    if (await isNativeShell(appPath)) {
      await run([bun, "apps/desktop-native/scripts/bundle.ts"]);
    } else {
      await run([bun, "run", "--cwd", "apps/desktop", "bundle", "--bundles", "app"]);
    }
    await run(["osascript", "-e", 'quit app "U-Brain"']).catch(() => undefined);
    await run(["pkill", "-TERM", "-f", `${appPath}/Contents/MacOS/you-brain daemon`]).catch(() => undefined);
    await Bun.sleep(2_000);
    const built = join(root, "dist", "app.noindex", "U-Brain.app");
    await replaceBundleInPlace(built, appPath);
    await run(["codesign", "--verify", "--deep", "--strict", appPath]);
    // 构建产物和 /Applications 里的是同一个 bundle id，只让系统认 /Applications 这一份。
    await run([LSREGISTER, "-u", built]).catch(() => undefined);
    await run([LSREGISTER, "-f", appPath]).catch(() => undefined);
    await run(["open", "-a", appPath]);
  }
  console.log("macOS 本机重装部署完成。");
} else if (process.platform === "linux") {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const triple = `${arch}-unknown-linux-gnu`;
  await run([bun, "run", "build:server"]);
  const pkg = JSON.parse(await Bun.file(join(root, "package.json")).text()) as { version?: string };
  const version = pkg.version ?? "0.0.0";
  const installSh = join(root, "dist", "server", `you-brain-${version}-${triple}`, "install.sh");
  await run(["sh", installSh]);
  console.log("Linux 服务器与中转本机重装部署完成。");
} else {
  throw new Error(`不支持的平台：${process.platform}`);
}
