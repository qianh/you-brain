import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runInstall } from "./build-cache.ts";

export async function withDaemonCompiler(compile: (bun: string) => Promise<void>): Promise<void> {
  if (Bun.semver.order(Bun.version, "1.3.6") >= 0) return compile(process.execPath);

  const dir = await mkdtemp(join(tmpdir(), "you-brain-compiler-"));
  try {
    const arch = process.arch === "arm64" ? "aarch64" : process.arch;
    const name = `@oven/bun-${process.platform}-${arch}`;
    console.log("当前 Bun 不支持 WebSocket 代理，仅本次编译使用 Bun 1.3.14");
    await Bun.write(join(dir, "package.json"), '{"private":true}');
    await runInstall([process.execPath, "install", "--ignore-scripts", "--no-save", `${name}@1.3.14`], dir, {
      useMirror: false,
    });
    await compile(join(dir, "node_modules", name, "bin", "bun"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
