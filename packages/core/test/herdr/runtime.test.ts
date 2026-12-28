import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

import { HerdrRuntime, herdrEnvironment } from "../../src/herdr/runtime.js";

describe("U-Brain 管理 Herdr", () => {
  let home: string;
  let bin: string;
  let owner: string;
  const services: HerdrRuntime[] = [];
  const servers: Server[] = [];
  function runtime() {
    const service = new HerdrRuntime({
      dataDir: join(home, "brain"),
      homeDir: home,
      binDir: bin,
      env: { PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(home, "xdg"), ALMA_DATA_DIR: "unrelated", HC_SOCKET: "foreign" },
      ownerId: () => owner,
    });
    services.push(service);
    return service;
  }
  async function listenUnix(socketPath: string): Promise<Server> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    servers.push(server);
    return server;
  }
  beforeEach(async () => {
    home = await mkdtemp("/tmp/ub-hc-");
    owner = "first";
    bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "herdr-core"), `#!/bin/sh
set -eu
test -z "\${ALMA_DATA_DIR:-}"
test "$HC_SESSION" = "$HERDR_SESSION"
test "$PWD" = "$HOME" || test "$(cd "$HOME" && pwd -P)" = "$(pwd -P)"
if [ "$1" = "server" ] && [ "$2" = "status" ]; then
  pid=$(cat "$HOME/core-pid" 2>/dev/null || echo 12345)
  echo '{"pid":'"$pid"'}'
  exit 0
fi
if [ "$1" = "server" ] && [ "$2" = "restart" ]; then
  pid=$(cat "$HOME/core-pid" 2>/dev/null || echo 12345)
  echo $((pid + 1)) > "$HOME/core-pid"
fi
echo "$* $HC_SESSION" >> "$HOME/starts"
[ -S "$HC_SOCKET" ] || touch "$HC_SOCKET"
`, { mode: 0o700 });
  });
  afterEach(async () => {
    for (const service of services.splice(0)) service.close();
    await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r()))));
    await rm(home, { recursive: true, force: true });
  });

  it("并发打开只启动一次，换壳及重启仍使用原有会话地址与稳定运行目录", async () => {
    const service = runtime();
    const [a, b] = await Promise.all([service.connect(), service.connect()]);
    const name = "ubm-" + createHash("sha256").update(join(home, "brain/missions/alma/first")).digest("hex").slice(0, 14);
    const stagedBin = join(home, "brain/herdr-core");
    expect(b).toEqual(a);
    expect(herdrEnvironment(a)).toEqual({
      HC_SESSION: name, HC_SOCKET: join(home, ".config/ubm", name + ".sock"),
      HERDR_SESSION: name, HERDR_SOCKET_PATH: join(home, "xdg/herdr/sessions", name, "herdr.sock"),
      HC_INSTALL_DIR: stagedBin,
    });
    expect(await service.connect()).toEqual(a);
    expect(await readFile(join(home, "starts"), "utf8")).toBe("server start " + name + "\n");
    service.close();
    await expect(service.connect()).rejects.toThrow("已关闭");
    expect(await Bun.file(a.socket).exists()).toBe(true);
    expect(await runtime().connect()).toEqual(a);
  });

  it("重装覆盖同内容二进制时不改稳定文件 inode，也不重启已有 core；升级新内容或遇到旧无标记 core 时自动 server restart", async () => {
    const name = "ubm-" + createHash("sha256").update(join(home, "brain/missions/alma/first")).digest("hex").slice(0, 14);
    const sockDir = join(home, ".config/ubm");
    await mkdir(sockDir, { recursive: true, mode: 0o700 });
    const sockPath = join(sockDir, name + ".sock");
    await listenUnix(sockPath);

    // 1. 已有监听中的旧 core（无 build 标记，模拟升级前从 .app 启动的旧进程）-> 首次 connect 自动 server restart
    const first = runtime();
    const session = await first.connect();
    const stagedExe = join(home, "brain/herdr-core/herdr-core");
    const firstInode = (await stat(stagedExe)).ino;
    expect(session.binDir).toBe(join(home, "brain/herdr-core"));
    expect((await readFile(join(home, "starts"), "utf8")).trim().split("\n")).toEqual([`server restart ${name}`]);
    first.close();

    // 2. 模拟重装 U-Brain.app：删除并重写源目录的同名同内容文件（源 inode 变化）-> 稳定目录 inode 不变且不再触发 restart
    const srcExe = join(bin, "herdr-core");
    const bytes = await readFile(srcExe);
    await rm(srcExe);
    await writeFile(srcExe, bytes, { mode: 0o700 });
    const second = runtime();
    await second.connect();
    expect((await stat(stagedExe)).ino).toBe(firstInode);
    expect((await readFile(join(home, "starts"), "utf8")).trim().split("\n")).toEqual([`server restart ${name}`]);
    second.close();

    // 3. 模拟 herdr-core 真正版本升级（内容变化）-> 原子更新稳定文件，并自动 server restart 切换新版本
    await writeFile(srcExe, Buffer.concat([bytes, Buffer.from("\n# upgraded\n")]), { mode: 0o700 });
    const third = runtime();
    await third.connect();
    expect((await stat(stagedExe)).ino).not.toBe(firstInode);
    expect((await readFile(join(home, "starts"), "utf8")).trim().split("\n")).toEqual([
      `server restart ${name}`,
      `server restart ${name}`,
    ]);
  });

  it("restart 失败或未能切换 PID 时不写入错标记，外部进程替换 PID 后下次连接会重新迁移", async () => {
    const name = "ubm-" + createHash("sha256").update(join(home, "brain/missions/alma/first")).digest("hex").slice(0, 14);
    const sockDir = join(home, ".config/ubm");
    await mkdir(sockDir, { recursive: true, mode: 0o700 });
    await listenUnix(join(sockDir, name + ".sock"));
    const srcExe = join(bin, "herdr-core");
    await writeFile(srcExe, `#!/bin/sh
set -eu
if [ "$1" = "server" ] && [ "$2" = "status" ]; then
  if [ -f "$HOME/fail-status" ]; then exit 1; fi
  pid=$(cat "$HOME/core-pid" 2>/dev/null || echo 12345)
  echo '{"pid":'"$pid"'}'
  exit 0
fi
echo "$* $HC_SESSION" >> "$HOME/starts"
if [ "$1" = "server" ] && [ "$2" = "restart" ]; then
  if [ -f "$HOME/fail-restart" ]; then exit 1; fi
  if [ ! -f "$HOME/keep-pid" ]; then
    pid=$(cat "$HOME/core-pid" 2>/dev/null || echo 12345)
    echo $((pid + 1)) > "$HOME/core-pid"
  fi
fi
[ -S "$HC_SOCKET" ] || touch "$HC_SOCKET"
`, { mode: 0o700 });

    const stampPath = join(home, "brain/herdr-core", `${name}.build.json`);
    // 1. restart 失败且旧 core 仍在运行：不回退 start，也不写错标记，不缓存为已迁移
    await writeFile(join(home, "fail-restart"), "1");
    const first = runtime();
    await first.connect();
    expect(await Bun.file(stampPath).exists()).toBe(false);
    expect((await readFile(join(home, "starts"), "utf8")).trim().split("\n")).toEqual([`server restart ${name}`]);
    await rm(join(home, "fail-restart"));

    // 2. restart 返回 0 但 PID 未变：同样不写标记
    await writeFile(join(home, "keep-pid"), "1");
    await first.connect();
    expect(await Bun.file(stampPath).exists()).toBe(false);
    await rm(join(home, "keep-pid"));

    // 3. status 失败（无法确认 PID）：不写无 PID 标记
    await writeFile(join(home, "fail-status"), "1");
    await first.connect();
    expect(await Bun.file(stampPath).exists()).toBe(false);
    await rm(join(home, "fail-status"));

    // 4. 恢复正常后，重试 restart 成功并写入包含新 PID 的标记
    await first.connect();
    const stamp = JSON.parse(await readFile(stampPath, "utf8")) as { build: string; pid: number };
    expect(stamp.pid).toBe(12347);
    first.close();

    // 5. 外部进程替换了 core（PID 变成 99999），再次连接会检测到 PID 变化并重新 restart
    await writeFile(join(home, "core-pid"), "99999");
    const second = runtime();
    await second.connect();
    const nextStamp = JSON.parse(await readFile(stampPath, "utf8")) as { build: string; pid: number };
    expect(nextStamp.pid).toBe(100000);
  });

  it("切换账号后另开地址，旧进程启动中切换或关闭时拒绝交付", async () => {
    const service = runtime();
    const first = service.connect();
    owner = "second";
    const next = service.connect();
    await expect(first).rejects.toThrow("会话已变化");
    const second = await next;
    expect(second.ownerId).toBe("second");
    owner = "first";
    const again = await service.connect();
    expect(again.socket).not.toBe(second.socket);
    expect(again.legacySocket).not.toBe(second.legacySocket);
    await rm(again.socket);
    const last = service.connect();
    service.close();
    await expect(last).rejects.toThrow("会话已变化");
  });

  it("连接丢失后在原地址恢复，重试仍合并为一次启动", async () => {
    const service = runtime();
    const first = await service.connect();
    await rm(first.socket);
    expect(await Promise.all([service.connect(), service.connect()])).toEqual([first, first]);
    expect((await readFile(join(home, "starts"), "utf8")).trim().split("\n")).toHaveLength(2);
  });

  it("组件未安装时只提供隔离地址，安装后可以重试", async () => {
    const service = runtime();
    const exe = join(bin, "herdr-core");
    const script = await readFile(exe);
    await rm(exe);
    const missing = await service.connect();
    expect(missing.binDir).toBeUndefined();
    expect(missing.socket.startsWith(home + "/")).toBe(true);
    await writeFile(exe, script, { mode: 0o700 });
    expect((await service.connect()).socket).toBe(missing.socket);
    expect(await Bun.file(missing.socket).exists()).toBe(true);
  });

  it("拒绝其他用户可访问的会话目录", async () => {
    const dir = join(home, ".config/ubm");
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
    await expect(runtime().connect()).rejects.toThrow("权限异常");
  });
});
