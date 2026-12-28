import { afterEach, describe, expect, it } from "bun:test";
import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { conversationKey, parseSharedConfig } from "@you-brain/protocol";
import { almaCaptureRoots, almaSessionsRoot, standaloneAlmaRoots } from "../../src/adapters/index.js";
import { readTwinSessions } from "../../src/consolidate/portrait-drive.js";
import { startDaemon, type YouBrainDaemon } from "../../src/daemon/daemon.js";
import { createDefaultLocalConfig } from "../../src/domain/config.js";
import { writeLocalConfig } from "../../src/domain/config-io.js";
import { MemoryDrive } from "../../src/drive/memory-drive.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { createAlmaFixture } from "../adapters/alma-fixture.js";
import { fakeBackend, makeDaemonDirs, readStatus, refineJson, refineNow, testClock, throwingEmbedder } from "./helpers.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(role: "desktop" | "server" = "desktop", watch = false) {
  const dirs = await makeDaemonDirs("yb-alma-daemon-");
  delete dirs.env.ALMA_DATA_DIR;
  cleanup.push(() => rm(dirs.root, { recursive: true, force: true }));
  const config = createDefaultLocalConfig({ hostname: "device-" + role, dataDir: dirs.dataDir, role });
  config.account.permissionId = "owner";
  await writeLocalConfig(join(dirs.dataDir, "config.toml"), config);
  const createProfile = (owner: string) => {
    const profile = createAlmaFixture(almaSessionsRoot(dirs.dataDir, { ...config.account, permissionId: owner }));
    cleanup.push(() => profile.db.close());
    profile.thread(owner);
    profile.message(owner, "1", "user", owner === "owner" ? "我偏好先写结论" : "另一个账号");
    profile.message(owner, "2", "assistant", "同一份文档按项目分组吗？");
    return profile;
  };
  const data = createProfile("owner");
  createProfile("other");
  const clock = testClock();
  const drive = new MemoryDrive({ now: () => clock.now() });
  const start = async (remote = drive, llm: ReturnType<typeof fakeBackend> | null = null) => {
    const daemon = await startDaemon({
      clock, drive: remote, homeDir: dirs.homeDir, platform: "darwin", env: dirs.env,
      llm, watch, signals: false, embedder: throwingEmbedder,
    });
    cleanup.push(() => daemon.stop());
    await daemon.settled();
    return daemon;
  };
  return { start, dirs, data, drive, clock, config };
}

async function request(daemon: YouBrainDaemon, url: string, method: string, body?: object) {
  const response = await fetch(daemon.baseUrl + "/api/" + url, {
    headers: { authorization: "Bearer " + daemon.token, "content-type": "application/json" },
    method, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(response.status).toBe(200);
  await response.text();
}

describe("Alma → Drive → digital twin", () => {
  it("captures the active account, resumes an unuploaded edit, and feeds the main server from one Drive file", async () => {
    const { start, data, clock, drive } = await setup();
    const desktop = await start();
    expect((await readStatus(desktop)).captures).toMatchObject([{ source: "alma", sessionCount: 1 }]);
    await clock.advance(5 * 60_000);
    await desktop.settled();
    const files = await drive.list({ prefix: "inbox/" });
    expect(files).toHaveLength(1);
    const file = files[0]!;
    const key = conversationKey("alma", "owner");
    expect(file.appProperties).toMatchObject({ source: "alma", brainhubKey: key });
    const initial = (await drive.read(file.id)).bytes.toString();
    expect(initial).toContain("我偏好先写结论");
    expect(initial).not.toContain("另一个账号");
    data.message("owner", "3", "user", "对，每个项目只出现一次", { at: clock.now().toISOString() });
    await desktop.scan();
    await desktop.stop();
    const restarted = await start();
    expect((await readStatus(restarted)).capture?.parsed).toBe(0);
    await clock.advance(6 * 60_000);
    await restarted.settled();
    expect((await drive.list({ prefix: "inbox/" })).map(f => f.id)).toEqual([file.id]);
    expect((await drive.read(file.id)).bytes.toString()).toContain("每个项目只出现一次");
    await restarted.stop();

    const main = await setup("server");
    const prompts: string[] = [];
    const server = await main.start(drive, fakeBackend(async req => {
      prompts.push(req.user);
      return refineJson("写作约定");
    }));
    expect((await readStatus(server)).captures).toEqual([]);
    await request(server, "roles", "PUT", { mainDevice: main.config.deviceId });
    await server.settleConfigPush();
    await request(server, "actions/sync", "POST");
    await main.clock.advance(12 * 60_000);
    await server.settled();
    await refineNow(main.clock, server);
    expect(prompts.join("\n")).toContain("每个项目只出现一次");
    const store = new SqliteStore(join(main.dirs.dataDir, "state.sqlite"));
    try {
      expect(store.getSession(key)).toMatchObject({ source: "alma", fileId: file.id, msgCount: 3 });
      const inputs = await readTwinSessions({ drive, sessions: store.listSessions(), timeZone: "Asia/Shanghai", day: "2026-10-18" });
      expect(inputs).toMatchObject([{
        sessionKey: key, repo: "example", turns: ["我偏好先写结论", "对，每个项目只出现一次"],
        contexts: ["", "同一份文档按项目分组吗？"],
      }]);
    } finally {
      store.close();
    }
  }, 30_000);

  it("combines standalone and embedded chats, with one Drive file for imported copies", async () => {
    const { dirs, start, clock, drive } = await setup();
    const root = join(dirs.homeDir, "Library", "Application Support", "alma");
    const standalone = createAlmaFixture(root);
    cleanup.push(() => standalone.db.close());
    standalone.thread("standalone");
    standalone.message("standalone", "a", "user", "独立客户端的问题");
    standalone.message("standalone", "b", "assistant", "独立客户端的回复");
    standalone.thread("private", {}, true);
    standalone.message("private", "p", "user", "隐身窗口");
    standalone.thread("owner");
    standalone.message("owner", "c", "user", "我偏好先写结论");
    standalone.message("owner", "d", "assistant", "同一份文档按项目分组吗？");
    standalone.message("owner", "e", "user", "这是导入后追加的对话", { at: "2026-10-18T01:00:02.000Z" });
    const daemon = await start();
    expect((await readStatus(daemon)).captures).toMatchObject([{ source: "alma", sessionCount: 2 }]);
    await clock.advance(6 * 60_000);
    await daemon.settled();
    const files = await drive.list({ prefix: "inbox/" });
    expect(files).toHaveLength(2);
    const content = async (id: string) => {
      const file = files.find(item => item.appProperties?.brainhubKey === conversationKey("alma", id));
      return (await drive.read(file!.id)).bytes.toString();
    };
    expect(await content("owner")).toContain("这是导入后追加的对话");
    expect(await content("standalone")).toContain("独立客户端的回复");
    standalone.message("standalone", "f", "user", "独立版续写", { at: clock.now().toISOString() });
    await daemon.scan();
    await clock.advance(6 * 60_000);
    await daemon.settled();
    expect(await content("standalone")).toContain("独立版续写");
    expect(await drive.list({ prefix: "inbox/" })).toHaveLength(2);
  });

  it("notices the first standalone launch without a restart or a full scan", async () => {
    const { dirs, start, clock } = await setup("desktop", true);
    const daemon = await start();
    const root = standaloneAlmaRoots(dirs.homeDir, "darwin", {})[0]!;
    expect(await Bun.file(join(root, "chat_threads.db")).exists()).toBe(false);
    const profile = createAlmaFixture(root);
    cleanup.push(() => profile.db.close());
    profile.thread("new");
    profile.message("new", "u", "user", "独立版首次打开");
    // The watcher uses the real filesystem. Advance only the status cache
    // clock, keeping the ten-minute fallback scan out of this test.
    for (let attempt = 0; attempt < 70; attempt++) {
      await Bun.sleep(100);
      await clock.advance(1_100);
      if ((await readStatus(daemon)).captures?.some(c => c.source === "alma" && c.sessionCount === 2)) return;
    }
    throw new Error("独立版首次打开后未触发采集");
  }, 12_000);

  it("rejects an embedded account redirected to another account's folder", async () => {
    const { dirs, config } = await setup();
    const link = almaSessionsRoot(dirs.dataDir, { ...config.account, permissionId: "redirected" });
    await symlink(almaSessionsRoot(dirs.dataDir, config.account), link);
    expect(almaCaptureRoots(dirs.dataDir, { ...config.account, permissionId: "redirected" }, [link])).toEqual([]);
  });

  it("resolves profiles locally and never treats a sibling account as a standalone installation", async () => {
    const { dirs, config, start, drive, clock } = await setup();
    const embedded = almaSessionsRoot(dirs.dataDir, config.account);
    const other = almaSessionsRoot(dirs.dataDir, { ...config.account, permissionId: "other" });
    const alias = join(dirs.root, "alias");
    await symlink(other, alias);
    expect(almaCaptureRoots(dirs.dataDir, config.account, [embedded, other, alias])).toEqual([embedded]);
    expect(standaloneAlmaRoots("/u", "darwin", {})).toEqual(["/u/Library/Application Support/alma"]);
    expect(standaloneAlmaRoots("/u", "linux", {})).toEqual(["/u/.config/alma", "/u/.local/share/alma"]);
    expect(standaloneAlmaRoots("/u", "linux", { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d" }))
      .toEqual(["/c/alma", "/d/alma"]);
    dirs.env.ALMA_DATA_DIR = join(dirs.root, "custom-profile");
    const standalone = createAlmaFixture(dirs.env.ALMA_DATA_DIR);
    cleanup.push(() => standalone.db.close());
    standalone.thread("custom");
    standalone.message("custom", "u", "user", "独立安装的自定义路径");
    const daemon = await start();
    await clock.advance(6 * 60_000);
    await daemon.settled();
    const files = await drive.list({ prefix: "inbox/" });
    expect(files.map(item => item.appProperties?.brainhubKey).sort()).toEqual(
      ["custom", "owner"].map(id => conversationKey("alma", id)).sort(),
    );
  });

  it("honors the capture switch and adds Alma to old shared configs without changing existing choices", async () => {
    const { dirs, start, clock, drive } = await setup();
    const shared = parseSharedConfig({ capture: { sources: { codex: { enabled: false } } } });
    expect(shared.capture.sources.alma.enabled).toBe(true);
    expect(shared.capture.sources.codex.enabled).toBe(false);
    shared.capture.sources.alma.enabled = false;
    await writeFile(join(dirs.dataDir, "shared.json"), JSON.stringify(shared));
    const daemon = await start();
    await clock.advance(6 * 60_000);
    await daemon.settled();
    expect((await readStatus(daemon)).captures).toEqual([]);
    expect(await drive.list({ prefix: "inbox/" })).toEqual([]);
  });
});
