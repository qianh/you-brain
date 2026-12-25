import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

import { startDaemon, type YouBrainDaemon } from "../../src/daemon/daemon.js";
import { tokenWindowCutoffs } from "../../src/quota/usage-log.js";
import type { QuotaView } from "../../src/quota/types.js";
import { CLOCK_START, makeDaemonDirs, testClock } from "./helpers.js";

const started: YouBrainDaemon[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const OUTPUT = JSON.stringify([
  {
    agent: "claude",
    user: "someone@example.com",
    plan: "pro",
    active: true,
    windows: [{ name: "5 hours", used: 31, remaining: 69, resetsAt: "2026-11-17T00:10:00+08:00" }],
  },
]);

/** Request-log fixture built from the test clock, so bucketing holds in any timezone. */
async function writeUsageLog(homeDir: string): Promise<void> {
  const cuts = tokenWindowCutoffs(CLOCK_START.getTime());
  const row = (t: number, tokens: [number, number, number], agent = "codex"): string =>
    JSON.stringify({ t: new Date(t).toISOString(), agent, in: tokens[0], out: tokens[1], cache_read: tokens[2] });
  const dir = join(homeDir, ".config", "magpie");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "usage.jsonl"),
    `${[
      row(cuts.today + 3_600_000, [100, 10, 1000], "codex"),
      row(cuts.today + 7_200_000, [50, 5, 500], "t3code"),
      row(cuts.threeDays + 3_600_000, [200, 20, 2000], "codex"),
      row(cuts.sevenDays + 3_600_000, [300, 30, 3000], "t3code"),
    ].join("\n")}\n`,
  );
}

async function boot(magpie: string | null, homeDirs: readonly string[] = [], grok: string | null = null): Promise<YouBrainDaemon> {
  const dirs = await makeDaemonDirs("you-brain-quota-");
  roots.push(dirs.root);
  let bin = "/nonexistent/magpie";
  if (magpie !== null) {
    bin = join(dirs.root, "magpie");
    await writeFile(bin, `#!/bin/sh\n${magpie}\n`);
    await chmod(bin, 0o755);
  }
  let grokBin = "/nonexistent/grok";
  if (grok !== null) {
    grokBin = join(dirs.root, "grok");
    await writeFile(grokBin, `#!/bin/sh\n${grok}\n`);
    await chmod(grokBin, 0o755);
  }
  await writeUsageLog(dirs.homeDir);
  for (const name of homeDirs) await mkdir(join(dirs.homeDir, name), { recursive: true });
  const daemon = await startDaemon({
    homeDir: dirs.homeDir,
    platform: "darwin",
    env: { ...dirs.env, YOU_BRAIN_MAGPIE_BIN: bin, YOU_BRAIN_AGY_BIN: "/nonexistent/agy", YOU_BRAIN_GROK_BIN: grokBin },
    hostname: "test-host",
    clock: testClock(),
    sourceRoots: {},
    watch: false,
    signals: false,
    llm: null,
  });
  started.push(daemon);
  await daemon.settled();
  return daemon;
}

async function quota(daemon: YouBrainDaemon): Promise<QuotaView> {
  const response = await fetch(`${daemon.baseUrl}/api/quota`, {
    headers: { authorization: `Bearer ${daemon.token}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as QuotaView;
}

async function untilRead(daemon: YouBrainDaemon): Promise<QuotaView> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const view = await quota(daemon);
    if (view.readAt !== null) return view;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("quota never loaded");
}

describe("GET /api/quota", () => {
  it("answers at once with nothing, then serves what magpie printed, without the email", async () => {
    const daemon = await boot(`sleep 0.2; echo '2026/11/16 plugin: host starts'; echo '${OUTPUT}'`);
    const first = await quota(daemon);
    expect(first).toEqual({ accounts: [], tokens: {}, readAt: null, stale: false, local: [] });
    const view = await untilRead(daemon);
    expect(view.accounts.map(({ id: _id, readAt: _readAt, ...rest }) => rest)).toEqual([
      {
        agent: "claude",
        plan: "pro",
        active: true,
        windows: [{ name: "5 hours", used: 31, resetsAt: "2026-11-17T00:10:00+08:00" }],
        stale: false,
      },
    ]);
    expect(view.tokens.codex?.today).toEqual({ calls: 2, input: 150, output: 15, cacheRead: 1500, total: 1665 });
    expect(view.tokens.codex?.threeDays).toEqual({ calls: 3, input: 350, output: 35, cacheRead: 3500, total: 3885 });
    expect(view.tokens.codex?.sevenDays).toEqual({ calls: 4, input: 650, output: 65, cacheRead: 6500, total: 7215 });
    expect(JSON.stringify(view)).not.toContain("example.com");
  });

  it("lists agents found in the home directory even when magpie is not installed", async () => {
    const daemon = await boot(null, [".cursor"]);
    expect((await quota(daemon)).local).toEqual(["cursor"]);
  });

  it("is an empty list, not an error, when magpie is not installed", async () => {
    const daemon = await boot(null);
    await quota(daemon);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await quota(daemon)).toEqual({ accounts: [], tokens: {}, readAt: null, stale: false, local: [] });
  });

  it("is an empty list when magpie exits with an error", async () => {
    const daemon = await boot("echo boom >&2; exit 3");
    await quota(daemon);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await quota(daemon)).toEqual({ accounts: [], tokens: {}, readAt: null, stale: false, local: [] });
  });

  it("falls back to local grok usage --json when magpie is missing", async () => {
    const grokJson = JSON.stringify({
      status: "ok",
      plan: "Ultra",
      period: "monthly",
      usedPercent: 1.5,
      resetsAt: "2027-01-16T17:54:13Z",
    });
    const daemon = await boot(null, [], `echo '${grokJson}'`);
    const view = await untilRead(daemon);
    expect(view.accounts.map(({ id: _id, readAt: _readAt, ...rest }) => rest)).toEqual([
      {
        agent: "grok",
        plan: "Ultra",
        active: true,
        windows: [{ name: "30 days", used: 1.5, resetsAt: "2027-01-16T17:54:13.000Z" }],
        stale: false,
      },
    ]);
  });
});
