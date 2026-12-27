/**
 * 拼出原生 GPUI 壳的 `U-Brain.app`，用来替换 Tauri 版。名字、bundle id、可执行文件名都和 Tauri 包一样，
 * 所以 MCP 配置、开机启动项、`bun run install:app` 不用改。Info.plist 里的 `UBrainShell=native`
 * 让 `bun run redeploy -- --full` 认出装的是原生壳。布局：
 *
 *   Contents/MacOS/you-brain-desktop   原生壳
 *   Contents/MacOS/you-brain           daemon sidecar（`locate_sidecar` 在可执行文件旁边找它）
 *   Contents/Resources/{web,vendor,dsh,Alma.app,herdr-core} 网页、依赖、dsh、Alma 运行组件（daemon 按 YOU_BRAIN_WEB_DIR 等读取）
 *   Contents/Resources/icon.icns
 *
 * 资源来自 `bun run build:daemon` 的产物（dist/daemon/<triple>），原生壳用 cargo 现编。
 * 最后整包 ad-hoc 签名并跑 `codesign --verify --deep --strict`。产物在 dist/app.noindex/，不写 /Applications。
 *
 * 用法：bun apps/desktop-native/scripts/bundle.ts
 * 设了 CARGO_TARGET_DIR 时用它的编译缓存（例如 apps/desktop-native/spikes/proto/target）。
 */
import { cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const native = resolve(import.meta.dirname, "..");
const repo = resolve(native, "../..");
const triple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
const built = join(repo, "dist", "daemon", triple);
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(native, "target");
const appName = "U-Brain";
const executable = "you-brain-desktop";
const app = join(repo, "dist", "app.noindex", `${appName}.app`);
const icon = join(repo, "apps", "desktop", "src-tauri", "icons", "icon.icns");

if (process.platform !== "darwin") {
  console.error("这个脚本只打 macOS 的 .app");
  process.exit(2);
}

async function run(args: string[], cwd = repo): Promise<void> {
  console.log(`$ ${args.join(" ")}`);
  const child = Bun.spawn(args, { cwd, stdout: "inherit", stderr: "inherit", env: { ...process.env, CARGO_TARGET_DIR: targetDir } });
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

for (const name of ["you-brain", "web", "vendor", "dsh"]) {
  if (!(await exists(join(built, name)))) {
    console.error(`缺少 ${join(built, name)}，先运行 bun run build:daemon`);
    process.exit(2);
  }
}

/** 和 Tauri 包的 Info.plist 一致，多一个 `UBrainShell` 标记。 */
function infoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>English</string>
	<key>CFBundleDisplayName</key>
	<string>${appName}</string>
	<key>CFBundleExecutable</key>
	<string>${executable}</string>
	<key>CFBundleIdentifier</key>
	<string>dev.youbrain.app</string>
	<key>UBrainShell</key>
	<string>native</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>${appName}</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${version}</string>
	<key>CFBundleVersion</key>
	<string>${version}</string>
	<key>LSMinimumSystemVersion</key>
	<string>10.15</string>
	<key>CFBundleIconFile</key>
	<string>icon.icns</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>LSUIElement</key>
	<false/>
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	<key>NSBluetoothAlwaysUsageDescription</key>
	<string>用于在指挥台通过蓝牙发现并绑定你的 Muse 个人助手。</string>
	<key>NSBluetoothPeripheralUsageDescription</key>
	<string>用于在配对期间将当前 Mac 广播为 Muse 设备。</string>
</dict>
</plist>
`;
}

// 在 apps/desktop-native 里跑，才会用它的 rust-toolchain.toml 指定的工具链。
await run(["cargo", "build", "--release", "--offline"], native);

const manifest = await Bun.file(join(native, "Cargo.toml")).text();
const version = /^version\s*=\s*"([^"]+)"/m.exec(manifest)?.[1] ?? "0.1.0";

await rm(app, { recursive: true, force: true });
const contents = join(app, "Contents");
const macos = join(contents, "MacOS");
const resources = join(contents, "Resources");
await mkdir(macos, { recursive: true });
await mkdir(resources, { recursive: true });
await writeFile(join(contents, "Info.plist"), infoPlist(version));
await cp(join(targetDir, "release", "u-brain-native"), join(macos, executable));
await cp(join(built, "you-brain"), join(macos, "you-brain"));
if (await exists(join(built, "sing-box"))) {
  await cp(join(built, "sing-box"), join(macos, "sing-box"));
}
for (const name of ["web", "vendor", "dsh"]) {
  await cp(join(built, name), join(resources, name), { recursive: true, verbatimSymlinks: true });
}
if (await exists(join(built, "proxy"))) {
  await cp(join(built, "proxy"), join(resources, "proxy"), { recursive: true, verbatimSymlinks: true });
}
for (const name of ["Alma.app", "herdr-core"]) {
  if (await exists(join(built, name))) {
    await run(["ditto", join(built, name), join(resources, name)]);
  }
}
await cp(icon, join(resources, "icon.icns"));

await run(["xattr", "-cr", app]);
await run(["codesign", "--force", "--deep", "--sign", "-", app]);
await run(["codesign", "--verify", "--deep", "--strict", app]);

console.log(app);
console.log(`安装：先退出 U-Brain，再用它替换 /Applications/U-Brain.app`);
