import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { Database } from "bun:sqlite";
import {
  parseDeviceRecord,
  parseEvent,
  SessionKeySchema,
  type DeviceRecord,
  type Event,
  type EventOf,
  type EventType,
} from "@you-brain/protocol";

import { YouBrainError } from "../domain/errors.js";
import { SCHEMA_MIGRATIONS } from "./schema.js";
import { parseTimestamp, zonedDayRange } from "./time.js";
import type {
  ConclusionRecord,
  DerivedChanges,
  DerivedSnapshot,
  OutboxInput,
  OutboxKind,
  OutboxRecord,
  OutboxStatus,
  PortraitRecord,
  ReminderRecord,
  SessionListQuery,
  SessionRecord,
  SessionUpsert,
  TodoRecord,
  TodayQuery,
  TopicRecord,
} from "./types.js";

interface SessionRow {
  session_key: string;
  source: string;
  device: string;
  file_id: string | null;
  title: string;
  summary: string;
  started_at: string | null;
  updated_at: string | null;
  msg_count: number;
  refined_up_to: number;
  topic_id: string | null;
}

interface TopicRow {
  topic_id: string;
  name: string;
  aliases: string;
  status: TopicRecord["status"];
  status_by: TopicRecord["statusBy"];
  summary: string;
  next_step: string;
  last_active: string | null;
  merged_into: string | null;
  created_ts: string | null;
  last_user_op_at: string | null;
  last_content_at: string | null;
  user_locked: number;
}

interface ConclusionRow {
  conclusion_id: string;
  topic_id: string;
  session_key: string;
  text: string;
  ts: string;
}

interface TodoRow {
  todo_id: string;
  topic_id: string;
  session_key: string;
  text: string;
  status: TodoRecord["status"];
  status_by: TodoRecord["statusBy"];
  confidence: number;
  ts: string;
  user_locked: number;
}

interface EventRow {
  payload: string;
}

interface OutboxRow {
  id: string;
  kind: OutboxKind;
  payload: string;
  created_at: string;
  attempts: number;
  status: OutboxStatus;
  acked_at: string | null;
}

interface CursorRow {
  value: string;
}

interface DeviceRow {
  device_id: string;
  display_name: string;
  kind: string;
  platform: string;
  app_version: string;
  protocol_version: number;
  capabilities: string;
  last_seen_at: string;
  last_active_at: string;
  features: string | null;
}

interface PortraitRow {
  variant: string;
  path: string;
  version: string;
  updated_at: string;
}

interface ReminderRow {
  reminder_id: string;
  kind: string;
  topic_id: string | null;
  session_key: string | null;
  text: string;
  status: string;
  until_at: string | null;
  issued_at: string;
  updated_at: string;
}

function sqlBool(value: boolean): number {
  return value ? 1 : 0;
}

function parseAliases(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Fall through to the typed error below.
  }
  throw new YouBrainError("INVALID_INPUT", "Invalid topic aliases");
}

function parsePayload(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new YouBrainError("INVALID_INPUT", "Invalid JSON payload");
  }
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    sessionKey: row.session_key,
    source: row.source,
    device: row.device,
    fileId: row.file_id,
    title: row.title,
    summary: row.summary,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    msgCount: row.msg_count,
    refinedUpTo: row.refined_up_to,
    topicId: row.topic_id,
  };
}

function mapTopic(row: TopicRow): TopicRecord {
  return {
    topicId: row.topic_id,
    name: row.name,
    aliases: parseAliases(row.aliases),
    status: row.status,
    statusBy: row.status_by,
    summary: row.summary,
    nextStep: row.next_step,
    lastActive: row.last_active,
    mergedInto: row.merged_into,
    createdTs: row.created_ts,
    lastUserOpAt: row.last_user_op_at,
    lastContentAt: row.last_content_at ?? null,
    userLocked: row.user_locked === 1,
  };
}

function mapConclusion(row: ConclusionRow): ConclusionRecord {
  return {
    conclusionId: row.conclusion_id,
    topicId: row.topic_id,
    sessionKey: row.session_key,
    text: row.text,
    ts: row.ts,
  };
}

function mapTodo(row: TodoRow): TodoRecord {
  return {
    todoId: row.todo_id,
    topicId: row.topic_id,
    sessionKey: row.session_key,
    text: row.text,
    status: row.status,
    statusBy: row.status_by,
    confidence: row.confidence,
    ts: row.ts,
    userLocked: row.user_locked === 1,
  };
}

function mapOutbox(row: OutboxRow): OutboxRecord {
  return {
    id: row.id,
    kind: row.kind,
    payload: parsePayload(row.payload),
    createdAt: row.created_at,
    attempts: row.attempts,
    status: row.status,
    ackedAt: row.acked_at,
  };
}

function mapPortrait(row: PortraitRow): PortraitRecord {
  return {
    variant: row.variant,
    path: row.path,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

function mapReminder(row: ReminderRow): ReminderRecord {
  return {
    reminderId: row.reminder_id,
    kind: row.kind,
    topicId: row.topic_id,
    sessionKey: row.session_key,
    text: row.text,
    status: row.status,
    until: row.until_at,
    issuedAt: row.issued_at,
    updatedAt: row.updated_at,
  };
}

function assertNonNegativeInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new YouBrainError("INVALID_INPUT", `${field} must be a non-negative integer`);
  }
}

/** Generation of the derived tables; see SqliteStore.derivedGeneration. */
const DERIVED_GENERATION_CURSOR = "derived.generation";

export class SqliteStore {
  readonly #db: Database;
  #closed = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path);
    this.#db.query("PRAGMA journal_mode = WAL").get();
    this.#db.query("PRAGMA foreign_keys = ON").get();
    this.#db.query("PRAGMA busy_timeout = 5000").get();
    this.#migrate();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  schemaVersion(): number {
    const row = this.#db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    return row?.user_version ?? 0;
  }

  migrationCount(): number {
    const row = this.#db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schema_migrations")
      .get();
    return row?.count ?? 0;
  }

  journalMode(): string {
    const row = this.#db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    return row?.journal_mode ?? "";
  }

  schemaObjects(): string[] {
    const rows = this.#db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    return rows.map((row) => row.name);
  }

  upsertSession(input: SessionUpsert): SessionRecord {
    const sessionKey = SessionKeySchema.parse(input.sessionKey);
    if (input.source.length === 0 || input.device.length === 0) {
      throw new YouBrainError("INVALID_INPUT", "source and device are required");
    }
    const startedMs = parseTimestamp(input.startedAt, "startedAt");
    const updatedMs = parseTimestamp(input.updatedAt, "updatedAt");
    if ("msgCount" in input) assertNonNegativeInt(input.msgCount ?? 0, "msgCount");
    if ("refinedUpTo" in input) assertNonNegativeInt(input.refinedUpTo ?? 0, "refinedUpTo");
    const existing = this.getSession(sessionKey);
    const next: SessionRecord = existing
      ? {
          ...existing,
          source: input.source,
          device: input.device,
          startedAt: input.startedAt,
          updatedAt: input.updatedAt,
        }
      : {
          sessionKey,
          source: input.source,
          device: input.device,
          fileId: null,
          title: "",
          summary: "",
          startedAt: input.startedAt,
          updatedAt: input.updatedAt,
          msgCount: 0,
          refinedUpTo: 0,
          topicId: null,
        };
    if ("fileId" in input) next.fileId = input.fileId ?? null;
    if ("title" in input) next.title = input.title ?? "";
    if ("summary" in input) next.summary = input.summary ?? "";
    if ("msgCount" in input) next.msgCount = input.msgCount ?? 0;
    if ("refinedUpTo" in input) next.refinedUpTo = input.refinedUpTo ?? 0;
    if ("topicId" in input) next.topicId = input.topicId ?? null;
    this.#db
      .query(
        `
        INSERT INTO sessions (
          session_key, source, device, file_id, title, summary,
          started_at, updated_at, started_at_ms, updated_at_ms,
          msg_count, refined_up_to, topic_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          source = excluded.source,
          device = excluded.device,
          file_id = excluded.file_id,
          title = excluded.title,
          summary = excluded.summary,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at,
          started_at_ms = excluded.started_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          msg_count = excluded.msg_count,
          refined_up_to = excluded.refined_up_to,
          topic_id = excluded.topic_id
      `,
      )
      .run(
        next.sessionKey,
        next.source,
        next.device,
        next.fileId,
        next.title,
        next.summary,
        next.startedAt,
        next.updatedAt,
        startedMs,
        updatedMs,
        next.msgCount,
        next.refinedUpTo,
        next.topicId,
      );
    return next;
  }

  getSession(sessionKey: string): SessionRecord | null {
    const row = this.#db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE session_key = ?")
      .get(sessionKey);
    return row ? mapSession(row) : null;
  }

  listTodaySessions(query: TodayQuery): SessionRecord[] {
    const now =
      query.now === undefined
        ? new Date()
        : query.now instanceof Date
          ? query.now
          : new Date(parseTimestamp(query.now, "now"));
    const { startMs, endMs } = zonedDayRange(now, query.timeZone);
    const rows = this.#db
      .query<SessionRow, [number, number]>(
        `
        SELECT * FROM sessions
        WHERE updated_at_ms >= ? AND updated_at_ms < ?
        ORDER BY updated_at_ms DESC, session_key ASC
      `,
      )
      .all(startMs, endMs);
    return rows.map(mapSession);
  }

  /** Newest activity first. `limit` and `topicId` narrow the sessions table. */
  listSessions(query: SessionListQuery = {}): SessionRecord[] {
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (query.topicId !== undefined) {
      if (query.topicId.length === 0) {
        throw new YouBrainError("INVALID_INPUT", "topicId is required");
      }
      filters.push("topic_id = ?");
      params.push(query.topicId);
    }
    if (query.unrefinedOnly) filters.push("refined_up_to < msg_count");
    if (query.updatedSince !== undefined) {
      const ms = parseTimestamp(query.updatedSince, "updatedSince");
      filters.push("updated_at_ms >= ?");
      params.push(ms);
    }
    let sql = "SELECT * FROM sessions";
    if (filters.length > 0) sql += ` WHERE ${filters.join(" AND ")}`;
    sql += " ORDER BY updated_at_ms DESC, session_key ASC";
    if (query.limit !== undefined) {
      assertNonNegativeInt(query.limit, "limit");
      sql += " LIMIT ?";
      params.push(query.limit);
    }
    return this.#db
      .query<SessionRow, Array<string | number>>(sql)
      .all(...params)
      .map(mapSession);
  }

  countOutbox(status?: OutboxStatus): number {
    const row =
      status === undefined
        ? this.#db
            .query<{ count: number }, []>(
              // IN, not != 'acked': only an equality range can use outbox_pending, and acked rows are nearly all of the table.
              "SELECT COUNT(*) AS count FROM outbox WHERE status IN ('pending', 'inflight')",
            )
            .get()
        : this.#db
            .query<{ count: number }, [OutboxStatus]>(
              "SELECT COUNT(*) AS count FROM outbox WHERE status = ?",
            )
            .get(status);
    return row?.count ?? 0;
  }

  /**
   * 会话维度的积压：未 ack 事件里出现过的不同 sessionKey。事件数可能是它的几十倍。
   * 用 IN 而不是 != 'acked'：outbox 几乎全是已 ack 的行，!= 只能整表扫描并逐行解析 payload
   * （约 0.1～0.2 s，每次状态轮询都在主线程上跑一次）；IN 走 outbox_pending 索引，只读未 ack 的行。
   */
  countOutboxSessions(): number {
    const row = this.#db
      .query<{ count: number }, []>(
        "SELECT COUNT(DISTINCT json_extract(payload, '$.data.sessionKey')) AS count " +
          "FROM outbox WHERE status IN ('pending', 'inflight') " +
          "AND json_extract(payload, '$.data.sessionKey') IS NOT NULL",
      )
      .get();
    return row?.count ?? 0;
  }

  getTopic(topicId: string): TopicRecord | null {
    const row = this.#db
      .query<TopicRow, [string]>("SELECT * FROM topics WHERE topic_id = ?")
      .get(topicId);
    return row ? mapTopic(row) : null;
  }

  listTopics(options?: { liveOnly?: boolean }): TopicRecord[] {
    const sql =
      options?.liveOnly === true
        ? "SELECT * FROM topics WHERE merged_into IS NULL ORDER BY topic_id"
        : "SELECT * FROM topics ORDER BY topic_id";
    return this.#db.query<TopicRow, []>(sql).all().map(mapTopic);
  }

  listConclusions(): ConclusionRecord[] {
    return this.#db
      .query<ConclusionRow, []>("SELECT * FROM conclusions ORDER BY conclusion_id")
      .all()
      .map(mapConclusion);
  }

  listTodos(): TodoRecord[] {
    return this.#db
      .query<TodoRow, []>("SELECT * FROM todos ORDER BY todo_id")
      .all()
      .map(mapTodo);
  }

  /**
   * Every event, oldest first. Parsed events are cached: reading and validating all of them
   * took about 170 ms and left 230,000 objects for the collector, and the daemon asks several
   * times a tick and per page request. Events are only ever added (INSERT OR IGNORE), so the
   * row count and the largest rowid tell whether anything changed, including writes from
   * other processes (CLI, MCP) on the same file. New rows are read and merged; anything else
   * reloads. Events come back frozen: a caller that changed one would corrupt the cache.
   */
  listEvents(): Event[] {
    return this.#cachedEvents().slice();
  }

  /** Same order as {@link listEvents}. An empty type list matches nothing. */
  listEventsByType(types: readonly EventType[]): Event[] {
    const wanted = new Set(types);
    if (wanted.size === 0) return [];
    const rows = this.#cachedEvents();
    const key = [...wanted].sort().join(",");
    const previous = this.#lastSelection;
    if (previous?.snapshot === this.#eventCache && previous.key === key) return previous.events.slice();
    const events = rows.filter((event) => wanted.has(event.type));
    this.#lastSelection = { snapshot: this.#eventCache!, key, events };
    return events.slice();
  }

  #lastSelection: { snapshot: object; key: string; events: Event[] } | null = null;
  #eventCache: {
    rows: Event[];
    count: number;
    maxRowid: number;
    reminderIssues?: Map<string, EventOf<"reminder.issued">["data"]>;
  } | null = null;

  reminderIssues(ids: readonly string[]): Map<string, EventOf<"reminder.issued">["data"]> {
    const selected = new Map<string, EventOf<"reminder.issued">["data"]>();
    if (ids.length === 0) return selected;
    const events = this.#cachedEvents();
    const cache = this.#eventCache;
    if (!cache) return selected;
    if (!cache.reminderIssues) {
      cache.reminderIssues = new Map();
      for (const event of events) {
        if (event.type === "reminder.issued") cache.reminderIssues.set(event.data.reminderId, event.data);
      }
    }
    for (const id of ids) {
      const issue = cache.reminderIssues.get(id);
      if (issue) selected.set(id, issue);
    }
    return selected;
  }

  #cachedEvents(): Event[] {
    // Separate scalar subqueries let SQLite use Count and the last rowid directly,
    // in one snapshot. Combining both aggregates scans every event on every read.
    const now = this.#db
      .query<{ count: number; maxRowid: number | null }, []>(
        "SELECT (SELECT COUNT(*) FROM events) AS count, (SELECT MAX(rowid) FROM events) AS maxRowid",
      )
      .get() ?? { count: 0, maxRowid: null };
    const maxRowid = now.maxRowid ?? 0;
    const cache = this.#eventCache;
    if (cache !== null && cache.count === now.count && cache.maxRowid === maxRowid) return cache.rows;
    this.#lastSelection = null;
    if (cache !== null && now.count > cache.count && maxRowid > cache.maxRowid) {
      const added = this.#db
        .query<EventRow, [number]>("SELECT payload FROM events WHERE rowid > ?")
        .all(cache.maxRowid)
        .map((row) => freezeEvent(parseEvent(parsePayload(row.payload))));
      if (cache.count + added.length === now.count) {
        added.sort(compareEvents);
        const last = cache.rows.at(-1);
        // Usually this device's own new events, all later than the cache: append. A pulled
        // event from another device can land earlier, then the whole list is re-sorted.
        const rows =
          last === undefined || added.length === 0 || compareEvents(last, added[0]!) <= 0
            ? cache.rows.concat(added)
            : cache.rows.concat(added).sort(compareEvents);
        this.#eventCache = { rows, count: now.count, maxRowid };
        return rows;
      }
    }
    const rows = this.#db
      .query<EventRow, []>("SELECT payload FROM events ORDER BY ts_ms, device, seq, id")
      .all()
      .map((row) => freezeEvent(parseEvent(parsePayload(row.payload))));
    this.#eventCache = { rows, count: now.count, maxRowid };
    return rows;
  }

  replaceDerived(snapshot: DerivedSnapshot): void {
    const write = this.#db.transaction(() => {
      this.#insertEvents(snapshot.events);
      this.#db.exec("DELETE FROM conclusions");
      this.#db.exec("DELETE FROM todos");
      this.#db.exec("DELETE FROM topics");
      this.#db.exec("UPDATE sessions SET topic_id = NULL");
      this.#writeDerivedRows(snapshot);
      if (snapshot.reminders !== undefined) {
        this.#db.exec("DELETE FROM reminders");
        for (const reminder of snapshot.reminders) this.upsertReminder(reminder);
      }
      this.#bumpDerivedGeneration();
    });
    write();
  }

  /**
   * Bumped by every derived write. `applyDerivedChanges` only applies a diff computed against
   * the generation it was based on, so a full rewrite elsewhere (the CLI, another store
   * instance) sends the next persist back to `replaceDerived`.
   */
  derivedGeneration(): number {
    const raw = this.getCursor(DERIVED_GENERATION_CURSOR);
    const value = raw === null ? 0 : Number(raw);
    return Number.isSafeInteger(value) ? value : 0;
  }

  #bumpDerivedGeneration(): number {
    const next = this.derivedGeneration() + 1;
    this.setCursor(DERIVED_GENERATION_CURSOR, String(next));
    return next;
  }

  /**
   * Writes only what changed since the derived tables were at `changes.basedOn`. Returns the
   * new generation, or null when the tables moved on meanwhile (nothing is written then).
   */
  applyDerivedChanges(changes: DerivedChanges): number | null {
    let generation: number | null = null;
    const write = this.#db.transaction(() => {
      if (this.derivedGeneration() !== changes.basedOn) return;
      this.#insertEvents(changes.events);
      const removeConclusion = this.#db.query("DELETE FROM conclusions WHERE conclusion_id = ?");
      for (const id of changes.removedConclusions) removeConclusion.run(id);
      const removeTodo = this.#db.query("DELETE FROM todos WHERE todo_id = ?");
      for (const id of changes.removedTodos) removeTodo.run(id);
      const removeTopic = this.#db.query("DELETE FROM topics WHERE topic_id = ?");
      for (const id of changes.removedTopics) removeTopic.run(id);
      const detach = this.#db.query("UPDATE sessions SET topic_id = NULL WHERE session_key = ?");
      for (const key of changes.detachedSessions) detach.run(key);
      this.#writeDerivedRows(changes);
      if (changes.reminders !== undefined) {
        this.#db.exec("DELETE FROM reminders");
        for (const reminder of changes.reminders) this.upsertReminder(reminder);
      }
      generation = this.#bumpDerivedGeneration();
    });
    write();
    return generation;
  }

  #insertEvents(events: readonly Event[]): void {
    const insertEvent = this.#db.query(
      `
      INSERT OR IGNORE INTO events (id, ts, ts_ms, device, seq, type, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    );
    for (const event of events) {
      const parsed = parseEvent(event);
      const tsMs = parseTimestamp(parsed.ts, "event.ts");
      insertEvent.run(
        parsed.id,
        parsed.ts,
        tsMs,
        parsed.device,
        parsed.seq,
        parsed.type,
        JSON.stringify(parsed),
      );
    }
  }

  #writeDerivedRows(rows: Pick<DerivedSnapshot, "topics" | "conclusions" | "todos" | "sessions">): void {
    const insertTopic = this.#db.query(
      `
      INSERT OR REPLACE INTO topics (
        topic_id, name, aliases, status, status_by, summary, next_step,
        last_active, merged_into, created_ts, last_user_op_at, last_content_at, user_locked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    );
    for (const topic of rows.topics) {
      insertTopic.run(
        topic.topicId,
        topic.name,
        JSON.stringify(topic.aliases),
        topic.status,
        topic.statusBy,
        topic.summary,
        topic.nextStep,
        topic.lastActive,
        topic.mergedInto,
        topic.createdTs,
        topic.lastUserOpAt,
        topic.lastContentAt,
        sqlBool(topic.userLocked),
      );
    }
    const insertConclusion = this.#db.query(
      `
      INSERT OR REPLACE INTO conclusions (conclusion_id, topic_id, session_key, text, ts)
      VALUES (?, ?, ?, ?, ?)
    `,
    );
    for (const conclusion of rows.conclusions) {
      insertConclusion.run(
        conclusion.conclusionId,
        conclusion.topicId,
        conclusion.sessionKey,
        conclusion.text,
        conclusion.ts,
      );
    }
    const insertTodo = this.#db.query(
      `
      INSERT OR REPLACE INTO todos (
        todo_id, topic_id, session_key, text, status, status_by,
        confidence, ts, user_locked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    );
    for (const todo of rows.todos) {
      insertTodo.run(
        todo.todoId,
        todo.topicId,
        todo.sessionKey,
        todo.text,
        todo.status,
        todo.statusBy,
        todo.confidence,
        todo.ts,
        sqlBool(todo.userLocked),
      );
    }
    const upsertDerivedSession = this.#db.query(
      `
      INSERT INTO sessions (
        session_key, source, device, file_id, title, summary,
        started_at, updated_at, started_at_ms, updated_at_ms,
        msg_count, refined_up_to, topic_id
      ) VALUES (?, ?, '', ?, ?, ?, NULL, ?, NULL, ?, 0, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        updated_at = COALESCE(sessions.updated_at, excluded.updated_at),
        updated_at_ms = COALESCE(sessions.updated_at_ms, excluded.updated_at_ms),
        source = CASE WHEN excluded.source = '' THEN sessions.source ELSE excluded.source END,
        file_id = CASE
          WHEN excluded.file_id IS NULL THEN sessions.file_id
          ELSE excluded.file_id
        END,
        title = excluded.title,
        summary = excluded.summary,
        refined_up_to = excluded.refined_up_to,
        topic_id = excluded.topic_id
    `,
    );
    for (const session of rows.sessions) {
      const refinedMs = session.refinedAt ? Date.parse(session.refinedAt) : Number.NaN;
      upsertDerivedSession.run(
        session.sessionKey,
        session.source,
        session.fileId,
        session.title,
        session.summary,
        Number.isNaN(refinedMs) ? null : session.refinedAt ?? null,
        Number.isNaN(refinedMs) ? null : refinedMs,
        session.refinedUpTo,
        session.topicId,
      );
    }
  }

  enqueueOutbox(input: OutboxInput): void {
    if (input.id.length === 0) {
      throw new YouBrainError("INVALID_INPUT", "outbox id is required");
    }
    const payload = JSON.stringify(input.payload);
    if (payload === undefined) {
      throw new YouBrainError("INVALID_INPUT", "outbox payload must be JSON");
    }
    const createdAt =
      input.createdAt === undefined
        ? new Date().toISOString()
        : input.createdAt;
    if (input.createdAt !== undefined) parseTimestamp(input.createdAt, "createdAt");
    const existing = this.#db
      .query<{ id: string }, [string]>("SELECT id FROM outbox WHERE id = ?")
      .get(input.id);
    if (existing) {
      throw new YouBrainError("INVALID_INPUT", `Outbox item already exists: ${input.id}`);
    }
    this.#db
      .query(
        `
        INSERT INTO outbox (id, kind, payload, created_at, attempts, status)
        VALUES (?, ?, ?, ?, 0, 'pending')
      `,
      )
      .run(input.id, input.kind, payload, createdAt);
  }

  dequeueOutbox(limit: number): OutboxRecord[] {
    assertNonNegativeInt(limit, "limit");
    if (limit === 0) return [];
    const take = this.#db.transaction(() => {
      const ids = this.#db
        .query<{ id: string }, [number]>(
          `
          SELECT id FROM outbox
          WHERE status = 'pending'
          ORDER BY created_at, id
          LIMIT ?
        `,
        )
        .all(limit);
      if (ids.length === 0) return [];
      const mark = this.#db.query(
        "UPDATE outbox SET status = 'inflight', attempts = attempts + 1 WHERE id = ?",
      );
      for (const row of ids) mark.run(row.id);
      const load = this.#db.query<OutboxRow, [string]>("SELECT * FROM outbox WHERE id = ?");
      const records: OutboxRecord[] = [];
      for (const row of ids) {
        const loaded = load.get(row.id);
        if (loaded) records.push(mapOutbox(loaded));
      }
      return records;
    });
    return take();
  }

  ackOutbox(ids: readonly string[]): number {
    const ack = this.#db.transaction(() => {
      const now = new Date().toISOString();
      const mark = this.#db.query(
        `
        UPDATE outbox
        SET status = 'acked', acked_at = ?
        WHERE id = ? AND status != 'acked'
      `,
      );
      let changed = 0;
      for (const id of ids) changed += mark.run(now, id).changes;
      return changed;
    });
    return ack();
  }

  getOutbox(id: string): OutboxRecord | null {
    const row = this.#db
      .query<OutboxRow, [string]>("SELECT * FROM outbox WHERE id = ?")
      .get(id);
    return row ? mapOutbox(row) : null;
  }

  getCursor(key: string): string | null {
    const row = this.#db
      .query<CursorRow, [string]>("SELECT value FROM cursors WHERE key = ?")
      .get(key);
    return row ? row.value : null;
  }

  setCursor(key: string, value: string): void {
    if (key.length === 0) throw new YouBrainError("INVALID_INPUT", "cursor key is required");
    this.#db
      .query(
        `
        INSERT INTO cursors (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `,
      )
      .run(key, value, new Date().toISOString());
  }

  deleteCursor(key: string): void {
    this.#db.query("DELETE FROM cursors WHERE key = ?").run(key);
  }

  /** Every stored capture fingerprint: the source file's path and its JSON value. */
  listCaptureFiles(): Array<{ path: string; value: string }> {
    return this.#db.query<{ path: string; value: string }, []>("SELECT path, value FROM capture_files").all();
  }

  /** Writes changed fingerprints and drops removed ones in one transaction. */
  writeCaptureFiles(put: ReadonlyArray<readonly [string, string]>, remove: readonly string[]): void {
    if (put.length === 0 && remove.length === 0) return;
    this.#db.transaction(() => {
      const upsert = this.#db.query(
        "INSERT INTO capture_files (path, value) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET value = excluded.value",
      );
      for (const [path, value] of put) upsert.run(path, value);
      const drop = this.#db.query("DELETE FROM capture_files WHERE path = ?");
      for (const path of remove) drop.run(path);
    })();
  }

  /** Keys that start with `prefix`, ordered by key. The match is case-sensitive. */
  listCursors(prefix: string): Array<{ key: string; value: string }> {
    const rows = this.#db
      .query<{ key: string; value: string }, [string, string]>(
        `
        SELECT key, value FROM cursors
        WHERE substr(key, 1, length(?)) = ?
        ORDER BY key
      `,
      )
      .all(prefix, prefix);
    return rows.map((row) => ({ key: row.key, value: row.value }));
  }

  upsertDevice(record: DeviceRecord): DeviceRecord {
    const parsed = parseDeviceRecord(record);
    this.#db
      .query(
        `
        INSERT INTO devices (
          device_id, display_name, kind, platform, app_version, protocol_version,
          capabilities, last_seen_at, last_active_at, features
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          display_name = excluded.display_name,
          kind = excluded.kind,
          platform = excluded.platform,
          app_version = excluded.app_version,
          protocol_version = excluded.protocol_version,
          capabilities = excluded.capabilities,
          last_seen_at = excluded.last_seen_at,
          last_active_at = excluded.last_active_at,
          features = excluded.features
      `,
      )
      .run(
        parsed.deviceId,
        parsed.displayName,
        parsed.kind,
        parsed.platform,
        parsed.appVersion,
        parsed.protocolVersion,
        JSON.stringify(parsed.capabilities),
        parsed.lastSeenAt,
        parsed.lastActiveAt,
        parsed.features === undefined ? null : JSON.stringify(parsed.features),
      );
    return parsed;
  }

  getDevice(deviceId: string): DeviceRecord | null {
    const row = this.#db
      .query<DeviceRow, [string]>("SELECT * FROM devices WHERE device_id = ?")
      .get(deviceId);
    if (!row) return null;
    return parseDeviceRecord({
      deviceId: row.device_id,
      displayName: row.display_name,
      kind: row.kind,
      platform: row.platform,
      appVersion: row.app_version,
      protocolVersion: row.protocol_version,
      capabilities: parsePayload(row.capabilities),
      lastSeenAt: row.last_seen_at,
      lastActiveAt: row.last_active_at,
      ...(row.features === null || row.features === undefined ? {} : { features: parsePayload(row.features) }),
    });
  }

  deleteDevice(deviceId: string): void {
    this.#db.query("DELETE FROM devices WHERE device_id = ?").run(deviceId);
  }

  listDevices(): DeviceRecord[] {
    const rows = this.#db
      .query<DeviceRow, []>("SELECT * FROM devices ORDER BY device_id")
      .all();
    return rows.flatMap((row) => {
      const device = this.getDevice(row.device_id);
      return device ? [device] : [];
    });
  }

  upsertPortrait(record: PortraitRecord): void {
    if (record.variant.length === 0) {
      throw new YouBrainError("INVALID_INPUT", "portrait variant is required");
    }
    parseTimestamp(record.updatedAt, "updatedAt");
    this.#db
      .query(
        `
        INSERT INTO portrait (variant, path, version, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(variant) DO UPDATE SET
          path = excluded.path,
          version = excluded.version,
          updated_at = excluded.updated_at
      `,
      )
      .run(record.variant, record.path, record.version, record.updatedAt);
  }

  getPortrait(variant: string): PortraitRecord | null {
    const row = this.#db
      .query<PortraitRow, [string]>("SELECT * FROM portrait WHERE variant = ?")
      .get(variant);
    return row ? mapPortrait(row) : null;
  }

  deletePortrait(variant: string): void {
    this.#db.query("DELETE FROM portrait WHERE variant = ?").run(variant);
  }

  listPortraits(): PortraitRecord[] {
    return this.#db
      .query<PortraitRow, []>("SELECT * FROM portrait ORDER BY variant")
      .all()
      .map(mapPortrait);
  }

  upsertReminder(record: ReminderRecord): void {
    if (record.reminderId.length === 0) {
      throw new YouBrainError("INVALID_INPUT", "reminder id is required");
    }
    parseTimestamp(record.issuedAt, "issuedAt");
    parseTimestamp(record.updatedAt, "updatedAt");
    if (record.until !== null) parseTimestamp(record.until, "until");
    this.#db
      .query(
        `
        INSERT INTO reminders (
          reminder_id, kind, topic_id, session_key, text, status, until_at, issued_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(reminder_id) DO UPDATE SET
          kind = excluded.kind,
          topic_id = excluded.topic_id,
          session_key = excluded.session_key,
          text = excluded.text,
          status = excluded.status,
          until_at = excluded.until_at,
          issued_at = excluded.issued_at,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        record.reminderId,
        record.kind,
        record.topicId,
        record.sessionKey,
        record.text,
        record.status,
        record.until,
        record.issuedAt,
        record.updatedAt,
      );
  }

  listReminders(): ReminderRecord[] {
    return this.#db
      .query<ReminderRow, []>(
        "SELECT * FROM reminders ORDER BY issued_at, reminder_id",
      )
      .all()
      .map(mapReminder);
  }

  #migrate(): void {
    let previous = 0;
    for (const migration of SCHEMA_MIGRATIONS) {
      if (!Number.isInteger(migration.version) || migration.version <= previous) {
        throw new Error("schema migrations must be strictly increasing");
      }
      previous = migration.version;
    }
    const apply = this.#db.transaction(() => {
      let current = this.schemaVersion();
      for (const migration of SCHEMA_MIGRATIONS) {
        if (migration.version <= current) continue;
        this.#db.exec(migration.sql);
        this.#db
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
        this.#db.exec(`PRAGMA user_version = ${migration.version}`);
        current = migration.version;
      }
    });
    apply();
  }
}

/** The table's order: ts_ms, device, seq, id. */
function compareEvents(left: Event, right: Event): number {
  const byTime = Date.parse(left.ts) - Date.parse(right.ts);
  if (byTime !== 0) return byTime;
  if (left.device !== right.device) return left.device < right.device ? -1 : 1;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function freezeEvent<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeEvent(child);
    Object.freeze(value);
  }
  return value;
}
