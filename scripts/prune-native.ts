import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

/** vendor 展开符号链接后会有两份同样的动态库。当前绑定只链接主版本名。 */
export async function pruneOnnxDylib(dir: string, version: string): Promise<void> {
  if (!/^1\.\d+\.\d+$/u.test(version)) return;
  const runtime = join(dir, "libonnxruntime.1.dylib");
  const copy = join(dir, `libonnxruntime.${version}.dylib`);
  const [a, b] = await Promise.all([runtime, copy].map((path) => lstat(path).catch(() => null)));
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size) return;
  if ((await readFile(runtime)).equals(await readFile(copy))) await rm(copy);
}

/** 只处理 node-pty 明确按平台分发的目录，缺少目标预编译包时保留原始布局。 */
export async function prunePtyPrebuilds(modules: string, platform: string, arch: string): Promise<void> {
  const root = join(modules, "node-pty", "prebuilds");
  const host = `${platform}-${arch}`;
  if (!(await lstat(join(root, host, "pty.node")).catch(() => null))?.isFile()) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== host && /^(darwin|linux|win32)-(arm64|x64)$/u.test(entry.name)) {
      await rm(join(root, entry.name), { recursive: true });
    }
  }
}
