/**
 * Installs the built daemon into the local `U-Brain.app` for ad-hoc testing.
 *
 * Replaces the three paths wholesale instead of copying over them: `cp -R src dest`
 * puts `src` *inside* an existing `dest`, which silently produced
 * `Resources/web/web/...` and `Resources/vendor/vendor/...` after a couple of installs.
 *
 * The app is re-signed ad-hoc afterwards, which changes its code signature: macOS then
 * refuses the existing keychain item, so a Google account signed in before the install
 * has to sign in once more.
 *
 * Usage: bun scripts/install-app.ts [path/to/U-Brain.app]
 */
import { cp, rm, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const triple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
const built = join(root, "dist", "daemon", triple);
const app = resolve(process.argv[2] ?? "/Applications/U-Brain.app");

if (process.platform !== "darwin") {
  console.error("这个脚本只处理 macOS 的 .app；Linux 用 apps/desktop/scripts/bundle-linux.sh");
  process.exit(2);
}

async function run(args: string[]): Promise<void> {
  console.log(`$ ${args.join(" ")}`);
  const child = Bun.spawn(args, { stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${args[0] ?? "command"} 退出 ${code}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

for (const name of ["you-brain", "web", "vendor", "dsh", "Alma.app", "herdr-core"]) {
  if (!(await exists(join(built, name)))) {
    console.error(`缺少 ${join(built, name)}，先运行 bun run build:daemon`);
    process.exit(2);
  }
}
if (!(await exists(app))) {
  console.error(`找不到 ${app}`);
  process.exit(2);
}

async function running(pattern: string): Promise<boolean> {
  const child = Bun.spawn(["pgrep", "-f", pattern], { stdout: "ignore", stderr: "ignore" });
  return (await child.exited) === 0;
}

// 整个 App（桌面壳 + daemon）都要停：壳活着会在 daemon 退出后立刻用替换到一半的文件重新拉起它。
// 停之前记下壳在不在跑，装完再打开，免得装完 App 整个消失、daemon 也没人拉起。
const shellWasRunning = await running(`${app}/Contents/MacOS/you-brain-desktop`);
await run(["pkill", "-TERM", "-f", `${app}/Contents/MacOS/you-brain`]).catch(() => undefined);
await Bun.sleep(3_000);

const staging = await mkdtemp(join(tmpdir(), "you-brain-app-"));
const resources = join(app, "Contents", "Resources");
const binaries = join(app, "Contents", "MacOS");

// Replace, never merge: a leftover `web/web` would keep serving stale assets.
await rm(join(resources, "web"), { recursive: true, force: true });
await rm(join(resources, "vendor"), { recursive: true, force: true });
await rm(join(resources, "dsh"), { recursive: true, force: true });
await cp(join(built, "web"), join(staging, "web"), { recursive: true, dereference: true });
await cp(join(built, "vendor"), join(staging, "vendor"), { recursive: true, dereference: true });
await cp(join(staging, "web"), join(resources, "web"), { recursive: true, dereference: true });
await cp(join(staging, "vendor"), join(resources, "vendor"), { recursive: true, dereference: true });
// dsh 不经 staging：体积大，且 node_modules/.bin 里的链接要原样保留。
// 用 ditto 而不是 fs.cp：2026-11-17 一次安装里 Bun 的 cp 在这一步无声挂起（进程空等、没有子进程），
// 只拷了 8 MB，留下一个不完整的 App。ditto 默认保留符号链接。
await run(["ditto", join(built, "dsh"), join(resources, "dsh")]);
for (const name of ["Alma.app", "herdr-core"]) {
  await rm(join(resources, name), { recursive: true, force: true });
  await run(["ditto", join(built, name), join(resources, name)]);
}
await rm(staging, { recursive: true, force: true });

await cp(join(built, "you-brain"), join(binaries, "you-brain"));
await run(["chmod", "755", join(binaries, "you-brain")]);
if (await exists(join(built, "sing-box"))) {
  await cp(join(built, "sing-box"), join(binaries, "sing-box"));
  await run(["chmod", "755", join(binaries, "sing-box")]);
}
if (await exists(join(built, "proxy"))) {
  await rm(join(resources, "proxy"), { recursive: true, force: true });
  await cp(join(built, "proxy"), join(resources, "proxy"), { recursive: true, dereference: true });
}

const appPlist = join(app, "Contents", "Info.plist");
await run([
  "plutil",
  "-replace",
  "NSBluetoothAlwaysUsageDescription",
  "-string",
  "用于在指挥台通过蓝牙发现并绑定你的 Muse 个人助手。",
  appPlist,
]);
await run([
  "plutil",
  "-replace",
  "NSBluetoothPeripheralUsageDescription",
  "-string",
  "用于在配对期间将当前 Mac 广播为 Muse 设备。",
  appPlist,
]);

await run(["codesign", "--force", "--deep", "--sign", "-", app]);
await run(["codesign", "--verify", "--deep", "--strict", app]);
if (shellWasRunning) {
  // 等旧壳彻底退出，否则 open 只会激活正在退出的那个实例。
  for (let waited = 0; waited < 10_000 && (await running(`${app}/Contents/MacOS/you-brain-desktop`)); waited += 500) {
    await Bun.sleep(500);
  }
  await run(["open", app]);
}
console.log(JSON.stringify({ app, triple, signed: "ad-hoc", reopened: shellWasRunning }));
