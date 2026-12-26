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
  return { id, title, project, status, phase, createdAt, updatedAt, current, total, version, calls, applied, needsInput };
}

// Local to the executing device. Keep proposals out of the synced memory event log.
export class MissionStore {
  readonly #db: Database;
  constructor(dataDir: string) {
    const folder = join(dataDir, "missions");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(folder, "missions.sqlite"), { create: true });
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, updated TEXT NOT NULL,
        summary TEXT NOT NULL, record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_owner ON runs(owner, updated DESC);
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
      if (run.skill?.revision) this.#db.query("INSERT OR REPLACE INTO skills VALUES (?, ?, ?, ?)").run(
        run.id, run.owner, run.updatedAt, JSON.stringify(run.skill));
      if (revision) this.#db.query("INSERT INTO revisions VALUES (?, ?, ?, ?)").run(
        run.id, revision.sprint, revision.attempt, JSON.stringify(run.files));
      this.#db.query("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?, ?, ?)").run(
        run.id, run.owner, run.status, run.updatedAt, JSON.stringify({
          ...summary(run), remote: run.request.remote, mobile: !run.localOnly && run.request.mobile,
          library: run.requiresLibrary || run.request.accessLibrary, projectId: run.request.projectId,
          realExecution: run.request.workspace === "project" || !!run.request.devices,
        }), JSON.stringify(run));
    })();
  }

  list(owner: string, allowed?: (id: string) => boolean, phone = false, library = false, execute = false): MissionSummary[] {
    // Do not load all the project sources and revisions to answer a remote progress poll.
    const rows = this.#db.query<{ summary: string }, [string]>(
      "SELECT summary FROM runs WHERE owner=? " + (phone ? "AND json_extract(summary, '$.mobile') = 1 " : "") +
        "ORDER BY updated DESC LIMIT 100",
    ).all(owner);
    return rows.flatMap(row => {
      const { remote, mobile, library: requiresLibrary, realExecution, projectId, ...item } = JSON.parse(row.summary) as MissionSummary & { remote: boolean; mobile?: boolean; library?: boolean; realExecution?: boolean; projectId: string | null };
      if (phone && realExecution && !execute) return [];
      if (phone && requiresLibrary && !library) return [];
      if (allowed && (!(phone ? mobile : remote) || (projectId && !allowed(projectId)))) return [];
      return [item];
    });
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
