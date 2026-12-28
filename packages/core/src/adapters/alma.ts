import { constants, Database } from "bun:sqlite";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { applyCaptureRedaction } from "../capture/redact.js";
import { ALMA_DATABASE, standaloneAlmaRoots } from "../harness/alma-data.js";
import { NormalizedSessionSchema, repoOfCwd, type Turn } from "../domain/session.js";
import { isDedicatedCwd, llmCliWorkDir } from "../llm/cli/workdir.js";
import { timestampBounds, visibleTurnContent } from "./content.js";
import { isConversation, isInjectedPrompt } from "./conversation.js";
import { asRecord } from "./jsonl.js";
import {
  adapterOptions,
  resolveCaptureOptions,
  type AdapterOptions,
  type AdapterResult,
  type SourceAdapter,
  type SourceFile,
} from "./types.js";

// Alma's own chats live here. Herdr displays the original CLI transcripts, which
// their respective adapters already capture. Terminal screens are not transcripts.
const AUTOMATED = new Set(["cron", "heartbeat", "system", "loop", "goal", "background-resume", "auto", "recovery"]);
const INJECTED = /^\[System(?: Event - CronJob "|: The app was restarted (?:mid-task|while you were in the middle of a task))/u;

interface MessageRow {
  id: string;
  slot_id: string | null;
  message: string;
  metadata: string | null;
  timestamp: string;
  created_at: string;
  updated_at: string;
  parent_tool_call_id: string | null;
}

function object(text: string | null) {
  try {
    return asRecord(JSON.parse(text ?? "{}") as unknown);
  } catch {
    return null;
  }
}

function empty(extra: Partial<AdapterResult> = {}): AdapterResult {
  return { session: null, skippedSubagent: false, malformedLines: 0, ...extra };
}

export function parseAlmaPath(path: string) {
  const split = path.lastIndexOf("#");
  if (split < 1 || split === path.length - 1 || !path.slice(0, split).endsWith("/" + ALMA_DATABASE)) return null;
  try {
    return { database: path.slice(0, split), threadId: decodeURIComponent(path.slice(split + 1)) };
  } catch {
    return null;
  }
}

// The UI selects one branch and the last selected version in each edit/retry slot.
// An explicitly empty path is different from a legacy thread without a path.
function activeMessages(rows: MessageRow[], path: unknown): MessageRow[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const selected = Array.isArray(path) ? path.map(id => byId.get(id)).filter(row => !!row) : rows;
  const slots = new Map<string, number>();
  selected.forEach((row, index) => slots.set(row.slot_id || row.id, index));
  return selected.filter((row, index) => slots.get(row.slot_id || row.id) === index);
}

function visibleMessage(message: Record<string, unknown>, meta: Record<string, unknown>): Turn | null {
  const role = message.role;
  if (role !== "user" && role !== "assistant") return null;
  if (meta.isCompactionIndicator || meta.isCompactionSummary || meta.isRecoveryInjected ||
      meta.personalDuplicateOf || meta.hidden || meta.isHidden || meta.automated ||
      meta.steeringState === "dropped" || meta.steeringState === "queued" ||
      AUTOMATED.has(String(meta.source))) return null;
  // A teammate's message is displayed as "user" in a shared thread.
  if (role === "user" && meta.teamAuthor) return null;
  const content = message.parts ?? message.content;
  const parts = Array.isArray(content) ? content.flatMap(value => {
    const part = asRecord(value);
    if (!part || part.hidden || part.isHidden) return [];
    if (part.type === "text") return [part];
    if ((part.type === "image" || (part.type === "file" && String(part.mediaType).startsWith("image/"))) &&
        typeof part.url === "string" && /^(?:https?:\/\/|data:image\/)/iu.test(part.url)) {
      return [{ type: "image", url: part.url }];
    }
    return [];
  }) : content;
  const turn = visibleTurnContent(role, parts);
  if (!turn) return null;
  turn.text = turn.text.trim();
  if (!turn.text && !turn.images.length) return null;
  if (role === "user" && (isInjectedPrompt(turn.text) || INJECTED.test(turn.text))) return null;
  return turn;
}

function readThread(db: Database, threadId: string, path: string, options: AdapterOptions): AdapterResult {
  const thread = db.query<{ metadata: string | null; cwd: string | null; created_at: string }, [string]>(`
    SELECT t.metadata, w.path AS cwd, t.created_at
    FROM chat_threads t LEFT JOIN workspaces w ON w.id = t.workspace_id
    WHERE t.id = ? AND COALESCE(t.is_incognito, 0) = 0
  `).get(threadId);
  if (!thread || isDedicatedCwd(thread.cwd, options.llmCliWorkDir ?? llmCliWorkDir())) return empty();
  const meta = object(thread.metadata);
  if (!meta) return empty({ malformedLines: 1 });
  if (meta.isCron || meta.botLane || meta.teamChannel) return empty({ skippedNoise: true });
  if (meta.leadParentId && !options.includeSubagents) return empty({ skippedSubagent: true });
  const rows = db.query<MessageRow, [string]>(`
    SELECT id, slot_id, message, metadata, timestamp, created_at, updated_at, parent_tool_call_id
    FROM chat_messages WHERE thread_id = ? ORDER BY timestamp, rowid
  `).all(threadId);
  const turns: Turn[] = [];
  const dates: string[] = [];
  let malformedLines = 0;
  for (const row of activeMessages(rows, meta.activePath)) {
    if (options.signal?.aborted) return empty();
    if (row.parent_tool_call_id && !options.includeSubagents) continue;
    const message = object(row.message);
    const metadata = object(row.metadata);
    if (!message || !metadata) { malformedLines++; continue; }
    if (!options.includeSubagents && (metadata.subagentTaskId || metadata.subagentParentMessageId)) continue;
    const turn = visibleMessage(message, metadata);
    if (!turn) continue;
    turns.push(turn);
    dates.push(row.created_at || row.timestamp, row.updated_at || row.timestamp);
  }
  if (!isConversation(turns)) return empty({ skippedNoise: true, malformedLines });
  // Thread updated_at also changes on a rename, a pin or a model change.
  const repo = repoOfCwd(thread.cwd);
  const session = NormalizedSessionSchema.parse({
    source: "alma",
    conversationId: threadId,
    device: options.device,
    ...timestampBounds(dates, thread.created_at),
    turns,
    ...(repo ? { repo } : {}),
    sourcePath: path,
    warnings: [],
  });
  return { session, skippedSubagent: false, malformedLines };
}

// On macOS, SQLite can refuse a read-only WAL database after the last
// writer checkpoints and removes its sidecars (SQLITE_CANTOPEN). A clean
// database needs no sidecar. Never use immutable mode for a live WAL: doing
// so could read a stale branch, or miss a recently enabled incognito flag.
function readSnapshot<T>(file: string, read: (db: Database) => T): T {
  const journal = () => existsSync(file + "-wal") || existsSync(file + "-journal");
  const before = lstatSync(file);
  if (!before.isFile()) throw new Error("Alma 会话数据库不是普通文件");
  if (!journal()) {
    const uri = pathToFileURL(file).href + "?mode=ro&immutable=1";
    const db = new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    try {
      const value = read(db);
      const after = lstatSync(file);
      if (!after.isFile()) throw new Error("Alma 会话数据库不是普通文件");
      // If Alma opened or replaced this file mid-read, retry with SQLite locking.
      if (!journal() && before.ino === after.ino && before.dev === after.dev &&
          before.size === after.size && before.mtimeMs === after.mtimeMs) return value;
    } finally {
      db.close();
    }
  }
  const db = new Database(file, { readonly: true });
  try {
    return db.transaction(() => read(db))();
  } finally {
    db.close();
  }
}

export async function parseAlmaSession(path: string, options: AdapterOptions): Promise<AdapterResult> {
  const target = parseAlmaPath(path);
  if (!target || options.signal?.aborted) return empty();
  return readSnapshot(target.database, db => readThread(db, target.threadId, path, options));
}

interface ThreadRow {
  id: string;
  updated_at: string;
  is_generating: number;
  last_message: string | null;
  last_at: string;
}

function listThreads(database: string): ThreadRow[] {
  try {
    // Use Alma's (thread_id, timestamp, id) index. A message edit can change only
    // the last row, and a streamed reply can write just the WAL until it settles.
    return readSnapshot(database, db => db.query<ThreadRow, []>(`
      SELECT t.id, t.updated_at, t.is_generating,
        m.id || ':' || COALESCE(m.updated_at, m.timestamp) || ':' || length(CAST(m.message AS BLOB)) AS last_message,
        COALESCE(m.updated_at, m.timestamp) AS last_at
      FROM chat_threads t JOIN chat_messages m ON m.rowid = (
        SELECT rowid FROM chat_messages
        WHERE thread_id = t.id ORDER BY timestamp DESC, id DESC LIMIT 1
      )
      WHERE COALESCE(t.is_incognito, 0) = 0 ORDER BY t.updated_at
    `).all());
  } catch {
    // Alma creates the profile and schema on its first launch.
    return [];
  }
}

export const almaAdapter: SourceAdapter = {
  id: "alma",
  defaultRoots: standaloneAlmaRoots,
  async *discover(roots: string[]): AsyncIterable<SourceFile> {
    // Copied or imported profiles retain Alma's thread UUIDs. Keep one copy
    // per conversation, preferring the most recent message and then the
    // first root (the active embedded profile) on a tie.
    const threads = new Map<string, { database: string; row: ThreadRow }>();
    const files = new Set<string>();
    for (const root of roots) {
      const database = join(root, ALMA_DATABASE);
      let stat;
      try {
        stat = lstatSync(database, { throwIfNoEntry: false });
      } catch {
        // An inaccessible profile should not block capture of the other one.
        continue;
      }
      if (!stat?.isFile()) continue;
      const file = stat.dev + ":" + stat.ino;
      if (files.has(file)) continue;
      files.add(file);
      for (const row of listThreads(database)) {
        if (!row.last_message) continue;
        const previous = threads.get(row.id);
        if (!previous || row.last_at > previous.row.last_at) threads.set(row.id, { database, row });
      }
    }
    for (const { database, row } of threads.values()) {
      yield {
        source: "alma",
        path: database + "#" + encodeURIComponent(row.id),
        ...(row.is_generating ? {} : { stamp: "alma:" + row.updated_at + ":" + row.last_message }),
      };
    }
  },
  async parse(file, opts) {
    const result = await parseAlmaSession(file.path, adapterOptions(opts));
    return result.session ? [applyCaptureRedaction(result.session, resolveCaptureOptions(opts)).session] : [];
  },
};
