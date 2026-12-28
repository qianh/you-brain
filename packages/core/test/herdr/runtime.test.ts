import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { HerdrRuntime, herdrEnvironment } from "../../src/herdr/runtime.js";

describe("U-Brain 管理 Herdr", () => {
  let home: string;
  let bin: string;
  let owner: string;
  const services: HerdrRuntime[] = [];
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
echo "$* $HC_SESSION" >> "$HOME/starts"
touch "$HC_SOCKET"
`, { mode: 0o700 });
  });
  afterEach(async () => {
    for (const service of services.splice(0)) service.close();
    await rm(home, { recursive: true, force: true });
  });

  it("并发打开只启动一次，换壳及重启仍使用原有会话地址", async () => {
    const service = runtime();
    const [a, b] = await Promise.all([service.connect(), service.connect()]);
    const name = "ubm-" + createHash("sha256").update(join(home, "brain/missions/alma/first")).digest("hex").slice(0, 14);
    expect(b).toEqual(a);
    expect(herdrEnvironment(a)).toEqual({
      HC_SESSION: name, HC_SOCKET: join(home, ".config/ubm", name + ".sock"),
      HERDR_SESSION: name, HERDR_SOCKET_PATH: join(home, "xdg/herdr/sessions", name, "herdr.sock"),
      HC_INSTALL_DIR: bin,
    });
    expect(await service.connect()).toEqual(a);
    expect(await readFile(join(home, "starts"), "utf8")).toBe("server start " + name + "\n");
    service.close();
    await expect(service.connect()).rejects.toThrow("已关闭");
    expect(await Bun.file(a.socket).exists()).toBe(true);
    expect(await runtime().connect()).toEqual(a);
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
