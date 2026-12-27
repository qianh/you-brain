import type { StoredBoard } from "./mission-boards.js";
import { MissionAttachments } from "./attachments.js";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MissionError, type PhoneAccess, type Operation, type MissionServer, type LearnedSkill, type MissionRecord, type MissionSummary, type Proposal } from "./types.js";

export function permissionKey(action: Operation) {
  return action.tool === "mcp" ? "mcp/" + action.digest : action.tool;
}
export function readOnlyQuery(action: Operation) {
  return ["list_devices", "get_dispatch_result", "project_status"].includes(action.tool);
}
export function requireReview(run: MissionRecord, action: Operation) {
  if (readOnlyQuery(action)) return;
  const keys = run.requireReview ??= [];
  const key = permissionKey(action);
  if (!keys.includes(key)) keys.push(key);
}
export function interruptTools(run: MissionRecord) {
  for (const m of run.board ?? []) if (m.state === "working" || (m.group && m.state === "waiting")) m.state = "blocked";
  for (const row of run.toolRuns ?? []) if (row.state === "running") {
    requireReview(run, row.action);
    row.state = "interrupted";
    row.output = readOnlyQuery(row.action) ? "查询已中断，继续时可重新查询。" : "执行已中断，外部操作结果未知。先核对结果，不能自动重放。";
    row.duration = Date.now() - row.at;
  }
}

// The skill draft is created only after final acceptance. Stopping optional
// learning must neither discard accepted work nor re-run the last model call.
export function finishInterruptedLearning(run: MissionRecord) {
  if (run.status !== "running" || !run.request.learning || !run.skill || run.skill.revision ||
      !run.total || run.current !== run.total || run.sprints.length !== run.total ||
      !run.sprints.every(s => s.passed && s.attempts.at(-1)?.passed) ||
      (run.request.goal && !run.rounds.at(-1)?.reached)) return false;
  run.status = "passed";
  run.version++;
  run.learningNote = "学习已中断，保留草稿，未自动保存技能";
  run.message = "任务已通过验收。" + run.learningNote;
  return true;
}

export function summary(run: MissionRecord): MissionSummary {
  const { id, title, project, status, phase, createdAt, updatedAt, current, total, version, calls, applied, needsInput } = run;
  return { ...(run.worktree && { worktree: run.worktree }), ...(run.previousId && { previousId: run.previousId }),
    ...(run.laterUntil && run.laterUntil > Date.now() && { laterUntil: run.laterUntil }),
    ...(run.pinned && { pinned: true }), ...(run.archived && { archived: true }),
    id, title, project, status, phase, createdAt, updatedAt, current, total, version, calls, applied, needsInput };
}

// Local to the executing device. Keep proposals out of the synced memory event log.
export class MissionStore {
  readonly attachments: MissionAttachments;
  readonly #db: Database;
  constructor(dataDir: string) {
    const folder = join(dataDir, "missions");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(folder, "missions.sqlite"), { create: true });
    this.attachments = new MissionAttachments(dataDir, this.#db);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, updated TEXT NOT NULL,
        summary TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_owner ON runs(owner, updated DESC);
      CREATE TABLE IF NOT EXISTS mission_worktrees (
        owner TEXT NOT NULL, project TEXT NOT NULL, enabled INTEGER NOT NULL, base TEXT NOT NULL,
        PRIMARY KEY(owner, project)
      );
      CREATE TABLE IF NOT EXISTS mission_boards (
        owner TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(owner,id)
      );
      CREATE TABLE IF NOT EXISTS mission_phones (
        owner TEXT NOT NULL, id TEXT NOT NULL, grant_json TEXT NOT NULL, PRIMARY KEY(owner, id)
      );
      CREATE TABLE IF NOT EXISTS integrations (
        owner TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL, PRIMARY KEY(owner, name)
      );
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated TEXT NOT NULL, skill TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        id TEXT NOT NULL, sprint INTEGER NOT NULL, attempt INTEGER NOT NULL, files TEXT NOT NULL,
        PRIMARY KEY (id, sprint, attempt)
      );
    `);
    // Never replay model calls or project changes on startup.
    for (const { record } of this.#db.query<{ record: string }, []>("SELECT record FROM runs WHERE status='running'").all()) {
      const run = JSON.parse(record) as MissionRecord;
      run.evidence ??= [];
      interruptTools(run);
      delete run.approved;
      if (!finishInterruptedLearning(run)) {
        run.status = "paused";
        run.version++;
        run.message = "上次执行中断，已保留进度。请确认后继续。";
      }
      this.save(run);
    }
  }

  save(run: MissionRecord, revision?: { sprint: number; attempt: number }) {
    run.updatedAt = new Date().toISOString();
    this.#db.transaction(() => {
      this.attachments.retain(run);
      if (run.skill?.revision) this.#db.query("INSERT OR REPLACE INTO skills VALUES (?, ?, ?, ?)").run(
        run.id, run.owner, run.updatedAt, JSON.stringify(run.skill));
      if (revision) this.#db.query("INSERT INTO revisions VALUES (?, ?, ?, ?)").run(
        run.id, revision.sprint, revision.attempt, JSON.stringify(run.files));
      this.#db.query("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?, ?, ?)").run(
        run.id, run.owner, run.status, run.updatedAt, JSON.stringify({
          ...summary(run), forkedFrom: run.forkedFrom, cancelledSend: !!run.previousId && !!run.request.sendAt && !run.calls && run.status === "cancelled",
          provider: run.provider, waiting: run.waiting, remote: run.request.remote, mobile: !run.localOnly && run.request.mobile,
          library: run.requiresLibrary || run.request.accessLibrary, projectId: run.request.projectId,
          realExecution: !!run.worktree || run.request.workspace === "project" || !!run.request.devices,
        }), JSON.stringify(run));
    })();
  }

  list(owner: string, options: {
    allowed?: (id: string) => boolean; phone?: boolean; library?: boolean; execute?: boolean;
    query?: string; conversations?: boolean;
  } = {}): MissionSummary[] {
    const { allowed, phone, library, execute, query, conversations } = options;
    // Do not load all the project sources and revisions to answer a remote progress poll.
    // Scope results before searching. A hidden task can neither produce a hit nor
    // consume a result slot. Keep queries literal and out of the activity log.
    const rows = this.#db.query<{ id: string; summary: string }, [string]>(
      "SELECT id,summary FROM runs WHERE owner=? " + (phone ? "AND json_extract(summary, '$.mobile') = 1 " : "") +
      "ORDER BY updated DESC",
    );
    const needle = query?.trim().toLowerCase();
    const items: MissionSummary[] = [];
    const previous = new Set<string>();
    for (const row of rows.iterate(owner)) {
      const { forkedFrom: _forkedFrom, remote, mobile, library: requiresLibrary, realExecution, projectId, cancelledSend, ...item } = JSON.parse(row.summary) as MissionSummary & { forkedFrom?: string; remote: boolean; mobile?: boolean; library?: boolean; realExecution?: boolean; projectId: string | null; cancelledSend?: boolean };
      if (cancelledSend && conversations) continue;
      if (phone && (realExecution && !execute || requiresLibrary && !library)) continue;
      if (allowed && (!(phone ? mobile : remote) || (projectId && !allowed(projectId)))) continue;
      if (conversations && item.previousId) previous.add(item.previousId);
      if (allowed && !phone) {
        delete item.worktree;
        delete item.provider;
        delete item.waiting;
        delete item.previousId;
      }
      if (item.laterUntil && item.laterUntil <= Date.now()) delete item.laterUntil;
      if (needle && ![item.title, item.project].some(text => text?.toLowerCase().includes(needle))) {
        const run = this.get(row.id, owner);
        const messages = [
          run.request.brief, ...run.notes, run.answer, run.sprints.at(-1)?.attempts.at(-1)?.answer,
          ...run.request.attachments?.map(f => f.name) ?? [],
          ...run.history?.flatMap(h => [h.user, h.answer, ...h.attachments?.map(f => f.name) ?? []]) ?? [],
        ];
        if (!messages.some(text => text?.toLowerCase().includes(needle))) continue;
      }
      items.push(item);
      if (!conversations && items.length === 100) break;
    }
    // Search keeps all matching turns. The normal sidebar shows each branch once.
    return conversations ? items.filter(item => !previous.has(item.id)).slice(0, 100) : items;
  }

  worktree(owner: string, project: string, enabled?: boolean, base = "") {
    if (enabled !== undefined) this.#db.query("INSERT OR REPLACE INTO mission_worktrees VALUES(?,?,?,?)").run(owner, project, +enabled, base);
    const row = this.#db.query<{ enabled: number; base: string }, [string,string]>(
      "SELECT enabled,base FROM mission_worktrees WHERE owner=? AND project=?").get(owner, project);
    return { enabled: !!row?.enabled, base: row?.base ?? "" };
  }

  sharedConversation(owner: string, id: string) {
    const rows = this.#db.query<{ id: string; parent: string | null; mobile: number }, [string]>(
      "SELECT id,coalesce(json_extract(summary,'$.forkedFrom'),json_extract(summary,'$.previousId')) parent,json_extract(summary,'$.mobile') mobile FROM runs WHERE owner=?",
    ).all(owner);
    const links = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parent) continue;
      for (const [a, b] of [[row.id, row.parent], [row.parent, row.id]] as const) {
        if (!links.has(a)) links.set(a, []);
        links.get(a)!.push(b);
      }
    }
    const connected = new Set([id]);
    for (const key of connected) for (const next of links.get(key) ?? []) connected.add(next);
    return rows.filter(row => row.mobile && connected.has(row.id)).map(row => row.id);
  }

  saveConversation(turns: MissionRecord[]) {
    this.#db.transaction(() => { for (const turn of turns) this.save(turn); })();
  }

  boardContinuations(owner: string) {
    const next = new Map<string, string>();
    const cancelled = new Map<string, string>();
    for (const row of this.#db.query<{ id: string; parent: string; cancelled: number }, [string]>(
      "SELECT id, json_extract(summary,'$.previousId') parent, json_extract(summary,'$.cancelledSend') cancelled " +
      "FROM runs WHERE owner=? AND json_extract(summary,'$.previousId') IS NOT NULL " +
      "AND json_extract(summary,'$.forkedFrom') IS NULL ORDER BY json_extract(summary,'$.createdAt')",
    ).iterate(owner)) {
      if (row.cancelled) cancelled.set(row.id, row.parent);
      else next.set(row.parent, row.id);
    }
    return (id: string) => {
      let last = cancelled.get(id) ?? id;
      const seen = new Set<string>();
      while (next.has(last) && !seen.has(last)) { seen.add(last); last = next.get(last)!; }
      return last;
    };
  }
  boards(owner: string): StoredBoard[] {
    return this.#db.query<{ state: string }, [string]>("SELECT state FROM mission_boards WHERE owner=? ORDER BY rowid DESC")
      .all(owner).map(r => JSON.parse(r.state) as StoredBoard);
  }
  saveBoard(owner: string, board: StoredBoard) {
    this.#db.query("INSERT INTO mission_boards VALUES(?,?,?) ON CONFLICT(owner,id) DO UPDATE SET state=excluded.state")
      .run(owner, board.id, JSON.stringify(board));
  }
  removeBoard(owner: string, id: string) {
    this.#db.query("DELETE FROM mission_boards WHERE owner=? AND id=?").run(owner, id);
  }

  phones(owner: string): PhoneAccess[] {
    return this.#db.query<{ grant_json: string }, [string]>("SELECT grant_json FROM mission_phones WHERE owner=?")
      .all(owner).map(r => JSON.parse(r.grant_json) as PhoneAccess);
  }
  setPhone(owner: string, grant: PhoneAccess) {
    if (grant.enabled) this.#db.query("INSERT OR REPLACE INTO mission_phones VALUES (?, ?, ?)").run(owner, grant.id, JSON.stringify(grant));
    else this.#db.query("DELETE FROM mission_phones WHERE owner=? AND id=?").run(owner, grant.id);
  }

  servers(owner: string): MissionServer[] {
    return this.#db.query<{ config: string }, [string]>("SELECT config FROM integrations WHERE owner=? ORDER BY name")
      .all(owner).map(r => JSON.parse(r.config) as MissionServer);
  }
  addServer(owner: string, server: MissionServer) {
    const entries = this.servers(owner);
    if (entries.length >= 32 || entries.some(s => s.id === server.id)) throw new MissionError("服务名已使用或数量达到上限");
    this.#db.query("INSERT INTO integrations VALUES (?, ?, ?)").run(owner, server.id, JSON.stringify(server));
  }
  removeServer(owner: string, name: string) {
    this.#db.query("DELETE FROM integrations WHERE owner=? AND name=?").run(owner, name);
  }

  skills(owner: string): LearnedSkill[] {
    return this.#db.query<{ skill: string }, [string]>("SELECT skill FROM skills WHERE owner=? ORDER BY updated DESC")
      .all(owner).map(r => JSON.parse(r.skill) as LearnedSkill);
  }

  scheduled(owner: string) {
    return this.#db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE owner=? AND status='scheduled' ORDER BY updated").all(owner);
  }

  has(id: string, owner: string) {
    return !!this.#db.query("SELECT 1 FROM runs WHERE id=? AND owner=?").get(id, owner);
  }

  get(id: string, owner: string) {
    const row = this.#db.query<{ record: string }, [string, string]>(
      "SELECT record FROM runs WHERE id=? AND owner=?",
    ).get(id, owner);
    if (!row) throw new MissionError("找不到此任务");
    const run = JSON.parse(row.record) as MissionRecord;
    run.evidence ??= [];
    run.usage ??= [];
    run.archive ??= [];
    run.compressed ??= 0;
    run.board ??= [];
    run.rounds ??= [];
    run.skills ??= [];
    if (run.waiting === "operation" && run.pendingTool && readOnlyQuery(run.pendingTool)) {
      delete run.pendingTool;
      delete run.approvalId;
      run.waiting = null;
      run.needsInput = false;
      run.message = "只读查询已中断，可继续查询。";
    }
    return run;
  }

  revision(id: string, sprint: number, attempt: number) {
    const row = this.#db.query<{ files: string }, [string, number, number]>(
      "SELECT files FROM revisions WHERE id=? AND sprint=? AND attempt=?",
    ).get(id, sprint, attempt);
    if (!row) throw new MissionError("找不到这轮产物");
    return JSON.parse(row.files) as Proposal[];
  }

  close() { this.#db.close(); }
}
