import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { almaAdapter, discoverSessions, parseAlmaSession, parseSourceFile } from "../../src/adapters/index.js";
import { captureFileStamp, collectCaptureHits, type CaptureScanRequest } from "../../src/daemon/capture-scan.js";
import { AT, createAlmaFixture } from "./alma-fixture.js";

const options = { device: "test", includeSubagents: false };
let root: string;
let data: ReturnType<typeof createAlmaFixture>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yb-alma-"));
  data = createAlmaFixture(root);
});
afterEach(() => {
  data.db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("Alma chat capture", () => {
  it("follows the selected branch and latest slot, omitting non-dialogue and redacting before capture", async () => {
    const id = "thread#1";
    const path = data.thread(id, { activePath: ["s", "u", "old", "a", "job", "recover", "chip", "dup", "fake", "child", "bad"] });
    data.message(id, "u", "user", "请精简标题 password=example");
    data.message(id, "old", "assistant", "old", { slot: "answer" });
    data.message(id, "a", "assistant", [
      { type: "reasoning", text: "hidden" }, { type: "text", text: "完成" },
      { type: "tool-shell", input: "command", output: "output" },
      { type: "text", text: "不可见", hidden: true }, { type: "text", text: "保留原意" },
    ], { slot: "answer", at: "2026-10-18T01:00:02.000Z" });
    data.message(id, "s", "system", "system");
    data.message(id, "other", "user", "other branch");
    data.message(id, "recover", "user", "recovery", { meta: { isRecoveryInjected: true } });
    data.message(id, "job", "user", "auto job", { meta: { source: "heartbeat" } });
    data.message(id, "chip", "assistant", "summary", { meta: { isCompactionIndicator: true } });
    data.message(id, "dup", "assistant", "duplicate", { meta: { personalDuplicateOf: "a" } });
    data.message(id, "fake", "user", "# AGENTS.md instructions for example");
    data.message(id, "child", "assistant", "subagent", { parent: "task" });
    data.message(id, "bad", "user", "invalid");
    data.db.run("UPDATE chat_messages SET message = '{' WHERE id = 'bad'");
    data.db.run("UPDATE chat_threads SET updated_at = '2026-12-24T02:00:00.000Z'");
    const [result] = await almaAdapter.parse({ source: "alma", path }, options);
    expect(result).toMatchObject({
      source: "alma", conversationId: id, sourcePath: path, repo: "example",
      startedAt: AT, updatedAt: "2026-10-18T01:00:02.000Z",
      turns: [
        { role: "user", text: "请精简标题 password=[REDACTED]", images: [] },
        { role: "assistant", text: "完成\n保留原意", images: [] },
      ],
    });
    const full = await parseSourceFile("alma", path, { ...options, includeSubagents: true });
    expect(full.malformedLines).toBe(1);
    expect(full.session?.turns.at(-1)?.text).toBe("subagent");
  });

  it("ignores private, automated, empty and unselected chats, including during rematerialization", async () => {
    for (const [id, meta] of Object.entries({
      private: {}, cron: { isCron: true }, lane: { botLane: {} }, lead: { leadParentId: "parent" },
      empty: { activePath: [] }, init: {}, actual: {}, excluded: {},
    })) {
      const path = data.thread(id, meta, id === "private");
      data.message(id, id + "-1", "user", id === "init" ? "<environment_context>" : id);
      if (id === "private") expect((await parseAlmaSession(path, options)).session).toBeNull();
    }
    const result = await discoverSessions({
      ...options, sources: ["alma"], paths: { claude: [], codex: [], cursor: [], grok: [], alma: [root] },
      sourceFilters: { alma: { include: [], exclude: ["**/*#excluded"] } },
    });
    expect(result.sessions.map(s => s.conversationId)).toEqual(["actual"]);
    expect(result.status.alma).toMatchObject({ captured: 1, skippedSubagents: 1, errors: 0 });
    data.db.run("UPDATE chat_threads SET is_incognito=1 WHERE id='actual'");
    expect((await parseAlmaSession(result.sessions[0]!.sourcePath, options)).session).toBeNull();
  });

  it("reads a closed WAL profile without recreating sidecars and honors privacy changes on reopen", async () => {
    const folder = join(root, "Alma # 独立 ? 100%");
    const dbPath = join(folder, "chat_threads.db");
    const path = data.thread("cold#thread").replace(data.database, dbPath);
    data.message("cold#thread", "u", "user", "退出前保存");
    // SQLite builds can keep empty sidecars after close. Reproduce the
    // checkpointed single file left by Alma Desktop on a clean shutdown.
    data.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    mkdirSync(folder);
    copyFileSync(data.database, dbPath);
    const sidecars = ["-wal", "-shm"].map(suffix => dbPath + suffix);
    expect(sidecars.some(file => existsSync(file))).toBe(false);
    const files = [];
    for await (const file of almaAdapter.discover([folder])) files.push(file);
    expect(files.map(f => f.path)).toEqual([path]);
    expect((await captureFileStamp(path))?.stamp).toEndWith("#cold%23thread");
    expect((await parseAlmaSession(path, options)).session?.turns[0]?.text).toBe("退出前保存");
    expect(sidecars.some(file => existsSync(file))).toBe(false);
    const writer = new Database(dbPath);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0; UPDATE chat_threads SET is_incognito = 1");
      expect(existsSync(dbPath + "-wal")).toBe(true);
      expect((await parseAlmaSession(path, options)).session).toBeNull();
    } finally {
      writer.close();
    }
  });

  it("parses only changed threads across WAL writes, including same-length edits", async () => {
    const path = data.thread("first");
    data.thread("second");
    data.message("first", "1", "user", "提交文档");
    data.message("second", "2", "user", "修改字体");
    const request: CaptureScanRequest = {
      ...options, sources: ["alma"], paths: { claude: [], codex: [], cursor: [], grok: [], alma: [root] },
      cursors: {}, sourceFilters: {}, keepToolCalls: false, redact: true, generation: "g",
    };
    const hits = await collectCaptureHits(request);
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      request.cursors[hit.path] = { key: hit.key, stamp: hit.stamp, generation: "g", sourcePath: hit.path };
    }
    expect((await collectCaptureHits(request)).every(h => h.unchanged)).toBe(true);
    data.db.run("UPDATE chat_messages SET message=replace(message, '提交', '修改'), updated_at=? WHERE id='1'",
      ["2026-10-18T01:01:01.000Z"]);
    const next = await collectCaptureHits(request);
    expect(next.filter(h => !h.unchanged).map(h => h.path)).toEqual([path]);
    expect(next.find(h => h.path === path)?.meta?.hash).not.toBe(hits.find(h => h.path === path)?.meta?.hash);
    const edit = next.find(h => h.path === path)!;
    request.cursors[path] = { key: edit.key, stamp: edit.stamp, generation: "g", sourcePath: path };
    // Some streaming writes update only the serialized message.
    data.db.run("UPDATE chat_messages SET message=replace(message, '文档', '文档标题') WHERE id='1'");
    expect((await collectCaptureHits(request)).filter(h => !h.unchanged).map(h => h.path)).toEqual([path]);
  });
});
