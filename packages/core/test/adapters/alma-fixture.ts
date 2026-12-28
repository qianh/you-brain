import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const AT = "2026-10-18T01:00:00.000Z";

// Relevant columns of Alma's chat_threads.db, including the write-ahead log.
export function createAlmaFixture(root: string) {
  mkdirSync(root, { recursive: true });
  const database = join(root, "chat_threads.db");
  const db = new Database(database, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, path TEXT);
    INSERT INTO workspaces VALUES ('w', '/projects/example');
    CREATE TABLE chat_threads (id TEXT PRIMARY KEY, workspace_id TEXT, created_at TEXT,
      updated_at TEXT, is_incognito INTEGER, is_generating INTEGER, metadata TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT, slot_id TEXT, parent_tool_call_id TEXT,
      timestamp TEXT, created_at TEXT, updated_at TEXT, metadata TEXT, message TEXT);
    CREATE INDEX idx_messages_version_info ON chat_messages(thread_id, timestamp, id, slot_id, created_at);
  `);
  return {
    database,
    db,
    thread(id: string, metadata: object = {}, incognito = false) {
      db.run("INSERT INTO chat_threads VALUES (?, 'w', ?, ?, ?, 0, ?)", [id, AT, AT, +incognito, JSON.stringify(metadata)]);
      return database + "#" + encodeURIComponent(id);
    },
    message(thread: string, id: string, role: string, text: string | object[], options: {
      at?: string; meta?: object; slot?: string; parent?: string;
    } = {}) {
      const at = options.at ?? AT;
      const parts = typeof text === "string" ? [{ type: "text", text }] : text;
      db.run("INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, thread, options.slot ?? id, options.parent ?? null, at, at, at,
          JSON.stringify(options.meta ?? {}), JSON.stringify({ role, parts })]);
    },
  };
}
