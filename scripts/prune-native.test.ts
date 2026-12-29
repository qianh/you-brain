import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneOnnxDylib, prunePtyPrebuilds } from "./prune-native.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("ONNX 只移除字节相同的副本，保留链接目标、不同内容和主版本库", async () => {
  const dir = await mkdtemp(join(tmpdir(), "onnx-test-"));
  dirs.push(dir);
  const copy = "libonnxruntime.1.30.0.dylib";
  const main = "libonnxruntime.1.dylib";
  await writeFile(join(dir, copy), "ABC");
  await symlink(copy, join(dir, main));
  await pruneOnnxDylib(dir, "1.30.0");
  expect(await readdir(dir)).toHaveLength(2);
  await rm(join(dir, main));
  await writeFile(join(dir, main), "DEF");
  await pruneOnnxDylib(dir, "1.30.0");
  expect(await readdir(dir)).toHaveLength(2);
  await writeFile(join(dir, main), "ABC");
  await pruneOnnxDylib(dir, "1.31.0");
  expect(await readdir(dir)).toHaveLength(2);
  await pruneOnnxDylib(dir, "1.30.0");
  await pruneOnnxDylib(dir, "1.30.0");
  expect(await readdir(dir)).toEqual([main]);
});

test("node-pty 保留目标架构及未知目录，缺少本机二进制时不裁剪", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pty-test-"));
  dirs.push(dir);
  const prebuilds = join(dir, "node-pty", "prebuilds");
  for (const platform of ["darwin-arm64", "win32-arm64", "darwin-x64", "shared"]) {
    await mkdir(join(prebuilds, platform), { recursive: true });
  }
  await prunePtyPrebuilds(dir, "darwin", "arm64");
  expect(await readdir(prebuilds)).toHaveLength(4);
  await writeFile(join(prebuilds, "darwin-arm64", "pty.node"), "pty");
  await prunePtyPrebuilds(dir, "darwin", "arm64");
  expect((await readdir(prebuilds)).sort()).toEqual(["darwin-arm64", "shared"]);
});
