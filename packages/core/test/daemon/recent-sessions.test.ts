import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { conversationKey } from "@you-brain/protocol";
import { afterEach, describe, expect, it } from "bun:test";

import { startDaemon, type YouBrainDaemon } from "../../src/daemon/daemon.js";
import { createDaemonClient } from "../../src/http/client.js";
import { encodeReferenceId } from "../../src/reference/index.js";
import { RecentSessions } from "../../src/search/recent-sessions.js";
import { CLOCK_START, makeDaemonDirs, testClock } from "./helpers.js";

const started: YouBrainDaemon[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function writeDsh(root: string, answer: string, offset = 0, id = "session-latest"): Promise<void> {
  const path = join(root, "workspace", id, "session.v4.jsonl.zstd");
  await mkdir(dirname(path), { recursive: true });
  const time = CLOCK_START.getTime() - 5_000;
  const events = [
    { type: "session", createdAt: time, delegationDepth: 0 },
    { type: "user/message", time, data: { source: { kind: "user" }, content: [{ type: "text", text: "调研一下 UU 远程的相关功能" }] } },
    { type: "assistant/message", time: time + offset, data: { message: { content: [{ type: "text", text: answer }] } } },
  ];
  await writeFile(path, Bun.zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event)).join("\n"))));
}

async function boot() {
  const dirs = await makeDaemonDirs("you-brain-recent-");
  roots.push(dirs.root);
  await writeDsh(dirs.sourceDir, "支持超级屏，password=placeholder");
  const daemon = await startDaemon({
    homeDir: dirs.homeDir, platform: "darwin", env: dirs.env, hostname: "device-a", clock: testClock(),
    drive: null, llm: null, sourceRoots: { dsh: [dirs.sourceDir] }, watch: false, signals: false,
  });
  started.push(daemon);
  await daemon.settled();
  const client = createDaemonClient({ port: Number(new URL(daemon.baseUrl).port), token: daemon.token });
  return { daemon, client, dirs };
}

describe("recent local session search", () => {
  it("streams the redacted recent document from the capture worker without persisting its body", async () => {
    const dirs = await makeDaemonDirs("you-brain-recent-worker-");
    roots.push(dirs.root);
    await writeDsh(dirs.sourceDir, "最新答复".repeat(12_000) + " password=placeholder");
    const request = join(dirs.root, "request.json");
    const result = join(dirs.root, "result.json");
    await writeFile(request, JSON.stringify({
      device: "test", includeSubagents: false, keepToolCalls: false, redact: true, generation: "0|0|1",
      sources: ["dsh"], sourceFilters: {}, cursors: {}, modifiedAfter: { dsh: "2026-01-01T00:00:00Z" },
      paths: { claude: [], codex: [], grok: [], cursor: [], dsh: [dirs.sourceDir] },
    }));
    const worker = fileURLToPath(new URL("../../src/daemon/capture-scan.ts", import.meta.url));
    const child = Bun.spawnSync([process.execPath, "-e", `await (await import(${JSON.stringify(worker)})).runCaptureWorker()`], {
      env: { ...dirs.env, YOU_BRAIN_CAPTURE_REQUEST: request, YOU_BRAIN_CAPTURE_RESULT: result },
    });
    expect(child.exitCode).toBe(0);
    const hits = JSON.parse(child.stdout.toString());
    expect(hits[0].recent.text.endsWith("password=[REDACTED]")).toBe(true);
    expect(await Bun.file(result).exists()).toBe(false);
  });

  it("filters by source before capping recent sessions and retries failed reads only after the cooldown", async () => {
    const recent = new RecentSessions();
    const sessions = Array.from({ length: 51 }, (_, index) => ({
      source: index === 50 ? "dsh" : "codex", conversationId: String(index), hash: String(index),
      startedAt: CLOCK_START.toISOString(), updatedAt: new Date(CLOCK_START.getTime() - index).toISOString(),
    }));
    let reads = 0;
    const options = {
      sessions, now: CLOCK_START.getTime(), allowed: () => true, generation: "0|0|1",
      read: async () => { reads++; return null; },
    };
    const request = { query: "UU 远程", sources: ["dsh"] };
    await recent.search(request, options);
    await recent.search(request, options);
    expect(reads).toBe(1);
    await recent.search(request, { ...options, now: options.now + 16_000 });
    expect(reads).toBe(2);
  });

  it("includes DSH files written between scans and keeps the same reference after capture", async () => {
    const { daemon, client, dirs } = await boot();
    await writeDsh(dirs.sourceDir, "新增屏幕墙", 3000, "session-next");
    const found = await client.referenceCandidates({ query: "UU远程", kinds: ["session"] });
    expect(found.candidates).toHaveLength(2);
    const uri = found.candidates[0]!.uri;
    expect((await client.referenceContent({ uri })).text).toContain("新增屏幕墙");
    await daemon.scan();
    const captured = await client.referenceCandidates({ query: "屏幕墙", kinds: ["session"] });
    expect(captured.candidates.map((candidate) => candidate.uri)).toEqual([uri]);
  });

  it("finds and materializes a redacted DSH conversation without Drive or embeddings", async () => {
    const { client } = await boot();
    const { candidates } = await client.referenceCandidates({ kinds: ["session"] });
    expect(candidates).toHaveLength(1);
    const uri = candidates[0]!.uri;
    for (const query of ["UU 远程", "uu远程", "超级屏"]) {
      const found = await client.referenceCandidates({ query, kinds: ["session"] });
      expect(found.candidates.map((item) => item.uri)).toEqual([uri]);
    }
    const preview = await client.referenceContent({ uri });
    expect(preview.text).toContain("支持超级屏");
    expect(preview.text).toContain("[REDACTED]");
    expect(preview.text).not.toContain("placeholder");
    const snapshot = await client.materializeReference({ uri });
    expect(await readFile(snapshot.path, "utf8")).toContain(preview.text);
    const sessionKey = conversationKey("dsh", "session-latest");
    const byKey = await client.referenceContent({ uri: `u-brain-session:${encodeReferenceId({ source: "dsh", sessionKey })}` });
    expect(byKey.text).toBe(preview.text);
    const wrongSource = await client.referenceContent({ uri: `u-brain-session:${encodeReferenceId({ source: "codex", sessionKey })}` });
    expect(wrongSource.error).toBeDefined();
  });

  it("invalidates changed text, applies filters and reads the latest answer through the original URI", async () => {
    const { daemon, client, dirs } = await boot();
    const { candidates } = await client.referenceCandidates({ query: "超级屏", kinds: ["session"] });
    const uri = candidates[0]!.uri;
    expect((await client.search({ query: "超级屏", sources: ["codex"] })).results).toHaveLength(0);
    expect((await client.search({ query: "超级屏", to: "2026-10-17" })).results).toHaveLength(0);
    await writeDsh(dirs.sourceDir, "长文本".repeat(20_000) + "新增多屏协作", 2_000);
    await daemon.scan();
    expect((await client.search({ query: "超级屏" })).results).toHaveLength(0);
    expect((await client.search({ query: "多屏协作" })).results[0]?.conversationId).toBe("session-latest");
    const content = await client.referenceContent({ uri });
    expect(content.text).toContain("调研一下 UU 远程的相关功能");
    expect(content.text).toContain("新增多屏协作");
    expect(content.text.length).toBeLessThanOrEqual(48_000);
  });
});
