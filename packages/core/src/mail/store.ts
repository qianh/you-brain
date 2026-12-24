import { chmodSync, closeSync, openSync } from "node:fs";

import { Database } from "bun:sqlite";

import { snippetOf } from "./html.js";
import type { RemoteEnvelope, RemoteFlags, RemoteFolder } from "./imap.js";
import type { MailAddress, MailAttachmentView, MailDraftSource, MailFolderRole, MailProviderId, MailSummary } from "./types.js";

export interface MailAccountRow {
  id: string;
  email: string;
  label: string;
  provider: MailProviderId;
  host: string;
  port: number;
  user: string;
  /** 为空就按收信服务器推出来。 */
  smtpHost: string | null;
  smtpPort: number | null;
  senderName: string;
  lastSyncAt: string | null;
}

/** 草稿里分不出哪些是用户写的、哪些是引用的原邮件，存草稿时另记一份，继续写时还原。 */
export interface MailDraftMeta {
  html: string;
  source: MailDraftSource | null;
  quote: boolean;
  /** 存的是服务器上的哪一份。别的客户端改过再存，编号会变，这份记录就不能再用。 */
  uid: number;
}

export interface MailFolderRow extends RemoteFolder {
  uidValidity: string | null;
  /** 从这个 UID 往上的邮件都已在本地；更早的只有搜索时零散取回的。0 表示已经到底，null 是还没同步过。 */
  windowMin: number | null;
}

export interface MailMessageRow extends MailSummary {
  uid: number;
  /** 邮件自带的 Message-ID；同一封信在 Gmail 的多个标签下各有一份，靠它去重。 */
  rfcId: string;
  dateMs: number;
  cc: MailAddress[];
  replyTo: MailAddress[];
}

export interface MailBodyRow {
  html: string | null;
  text: string;
  remoteImages: boolean;
  truncated: boolean;
  attachments: MailAttachmentView[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  label TEXT NOT NULL,
  provider TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  user TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  last_sync_at TEXT
);
CREATE TABLE IF NOT EXISTS folders (
  account_id TEXT NOT NULL,
  path TEXT NOT NULL,
  idx INTEGER NOT NULL,
  name TEXT NOT NULL,
  depth INTEGER NOT NULL,
  role TEXT,
  selectable INTEGER NOT NULL,
  total INTEGER NOT NULL,
  unread INTEGER NOT NULL,
  uid_validity TEXT,
  window_min INTEGER,
  PRIMARY KEY (account_id, path)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  uid INTEGER NOT NULL,
  rfc_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  sender TEXT,
  recipients TEXT NOT NULL,
  cc TEXT NOT NULL,
  reply_to TEXT NOT NULL,
  date_ms INTEGER NOT NULL,
  seen INTEGER NOT NULL,
  flagged INTEGER NOT NULL,
  answered INTEGER NOT NULL,
  has_attachments INTEGER NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  -- 主题、收发件人和已取回的正文，搜索用。
  haystack TEXT NOT NULL,
  UNIQUE (account_id, folder, uid)
);
CREATE INDEX IF NOT EXISTS messages_date ON messages(account_id, folder, date_ms DESC, id DESC);
CREATE TABLE IF NOT EXISTS bodies (
  message_id INTEGER PRIMARY KEY,
  html TEXT,
  text TEXT NOT NULL,
  remote_images INTEGER NOT NULL,
  truncated INTEGER NOT NULL,
  attachments TEXT NOT NULL,
  read_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS drafts (
  account_id TEXT NOT NULL,
  rfc_id TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (account_id, rfc_id)
);
-- 正在写、还没发也没存草稿的那一封，网页意外关掉时找回来。
CREATE TABLE IF NOT EXISTS unsent (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL
);
`;

/** 第一版之后加的列；老库打开时补上。 */
const ACCOUNT_COLUMNS = { smtp_host: "TEXT", smtp_port: "INTEGER", sender_name: "TEXT NOT NULL DEFAULT ''" } as const;
const DRAFTS_KEPT = 200;

/** 正文缓存上限，超出时先丢最久没看的；邮件本身都在服务器上。 */
const MAX_BODIES = 1_000;
const HAYSTACK_BODY = 20_000;

/** 邮件的本地索引，`<dataDir>/mail.sqlite`，仅本用户可读。密码不在这里，在系统钥匙串。 */
export class MailStore {
  readonly #db: Database;

  constructor(path: string) {
    // 先建好 0600 的空文件再交给 SQLite；它的 -wal、-shm 会沿用这个权限。
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    this.#db = new Database(path);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec(SCHEMA);
    const columns = new Set(this.#db.query<{ name: string }, []>("PRAGMA table_info(accounts)").all().map((item) => item.name));
    for (const [name, type] of Object.entries(ACCOUNT_COLUMNS)) {
      if (!columns.has(name)) this.#db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${type}`);
    }
  }

  close(): void {
    this.#db.close();
  }

  // --- 邮箱 ---

  accounts(): MailAccountRow[] {
    return this.#db
      .query<MailAccountRow, []>(
        `SELECT id, email, label, provider, host, port, user, smtp_host AS smtpHost, smtp_port AS smtpPort,
           sender_name AS senderName, last_sync_at AS lastSyncAt FROM accounts ORDER BY created_ms, id`,
      )
      .all();
  }

  account(id: string): MailAccountRow | null {
    return this.accounts().find((item) => item.id === id) ?? null;
  }

  /** 邮箱是什么时候加到本机的（毫秒）；没有返回 null。 */
  accountCreatedMs(id: string): number | null {
    const row = this.#db.query(`SELECT created_ms AS createdMs FROM accounts WHERE id = ?`).get(id) as { createdMs: number } | null;
    return row?.createdMs ?? null;
  }

  saveAccount(row: Omit<MailAccountRow, "lastSyncAt">, nowMs: number): void {
    this.#db
      .query(
        `INSERT INTO accounts (id, email, label, provider, host, port, user, smtp_host, smtp_port, sender_name, created_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET label = excluded.label, host = excluded.host, port = excluded.port, user = excluded.user,
           smtp_host = excluded.smtp_host, smtp_port = excluded.smtp_port, sender_name = excluded.sender_name`,
      )
      .run(row.id, row.email, row.label, row.provider, row.host, row.port, row.user, row.smtpHost, row.smtpPort, row.senderName, nowMs);
  }

  markSynced(id: string, at: string): void {
    this.#db.query("UPDATE accounts SET last_sync_at = ? WHERE id = ?").run(at, id);
  }

  removeAccount(id: string): void {
    this.#db.transaction(() => {
      this.#db.query("DELETE FROM bodies WHERE message_id IN (SELECT id FROM messages WHERE account_id = ?)").run(id);
      this.#db.query("DELETE FROM messages WHERE account_id = ?").run(id);
      this.#db.query("DELETE FROM folders WHERE account_id = ?").run(id);
      this.#db.query("DELETE FROM drafts WHERE account_id = ?").run(id);
      this.#db.query("DELETE FROM accounts WHERE id = ?").run(id);
    })();
  }

  // --- 文件夹 ---

  folders(accountId: string): MailFolderRow[] {
    return this.#db
      .query<Record<string, unknown>, [string]>("SELECT * FROM folders WHERE account_id = ? ORDER BY idx")
      .all(accountId)
      .map((row) => ({
        path: String(row.path),
        name: String(row.name),
        depth: Number(row.depth),
        role: (row.role as MailFolderRole | null) ?? null,
        selectable: row.selectable === 1,
        total: Number(row.total),
        unread: Number(row.unread),
        uidValidity: (row.uid_validity as string | null) ?? null,
        windowMin: row.window_min === null ? null : Number(row.window_min),
      }));
  }

  folder(accountId: string, path: string): MailFolderRow | null {
    return this.folders(accountId).find((item) => item.path === path) ?? null;
  }

  /** 按服务器的列表更新；服务器上没了的文件夹连同邮件一起删。 */
  replaceFolders(accountId: string, folders: readonly RemoteFolder[]): void {
    this.#db.transaction(() => {
      if (!this.account(accountId)) return;
      const kept = new Set(folders.map((item) => item.path));
      for (const old of this.folders(accountId)) {
        if (kept.has(old.path)) continue;
        this.clearFolder(accountId, old.path);
        this.#db.query("DELETE FROM folders WHERE account_id = ? AND path = ?").run(accountId, old.path);
      }
      const upsert = this.#db.query(
        `INSERT INTO folders (account_id, path, idx, name, depth, role, selectable, total, unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, path) DO UPDATE SET idx = excluded.idx, name = excluded.name, depth = excluded.depth,
           role = excluded.role, selectable = excluded.selectable, total = excluded.total, unread = excluded.unread`,
      );
      folders.forEach((item, index) => {
        upsert.run(accountId, item.path, index, item.name, item.depth, item.role, item.selectable ? 1 : 0, item.total, item.unread);
      });
    })();
  }

  setFolderCounts(accountId: string, path: string, total: number, unread: number): void {
    this.#db
      .query("UPDATE folders SET total = ?, unread = ? WHERE account_id = ? AND path = ?")
      .run(total, unread, accountId, path);
  }

  setUidValidity(accountId: string, path: string, uidValidity: string): void {
    this.#db.query("UPDATE folders SET uid_validity = ? WHERE account_id = ? AND path = ?").run(uidValidity, accountId, path);
  }

  setWindow(accountId: string, path: string, windowMin: number): void {
    this.#db.query("UPDATE folders SET window_min = ? WHERE account_id = ? AND path = ?").run(windowMin, accountId, path);
  }

  clearFolder(accountId: string, path: string): void {
    this.#db
      .query("DELETE FROM bodies WHERE message_id IN (SELECT id FROM messages WHERE account_id = ? AND folder = ?)")
      .run(accountId, path);
    this.#db.query("DELETE FROM messages WHERE account_id = ? AND folder = ?").run(accountId, path);
    this.#db
      .query("UPDATE folders SET uid_validity = NULL, window_min = NULL WHERE account_id = ? AND path = ?")
      .run(accountId, path);
  }

  // --- 邮件 ---

  saveEnvelopes(accountId: string, folder: string, list: readonly RemoteEnvelope[]): void {
    const insert = this.#db.query(
      `INSERT INTO messages (account_id, folder, uid, rfc_id, subject, sender, recipients, cc, reply_to, date_ms, seen, flagged, answered, has_attachments, haystack)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, folder, uid) DO UPDATE SET seen = excluded.seen, flagged = excluded.flagged, answered = excluded.answered`,
    );
    this.#db.transaction(() => {
      // 等服务器回应时邮箱或文件夹可能已被移除，不能再写回来。
      if (!this.folder(accountId, folder)) return;
      for (const item of list) {
        const people = [item.from, ...item.to, ...item.cc].map((one) => (one ? `${one.name} ${one.address}` : "")).join(" ");
        insert.run(
          accountId, folder, item.uid, item.messageId, item.subject, item.from ? JSON.stringify(item.from) : null,
          JSON.stringify(item.to), JSON.stringify(item.cc), JSON.stringify(item.replyTo), item.dateMs,
          item.seen ? 1 : 0, item.flagged ? 1 : 0, item.answered ? 1 : 0, item.hasAttachments ? 1 : 0,
          `${item.subject}\n${people}`,
        );
      }
    })();
  }

  maxUid(accountId: string, folder: string): number {
    const row = this.#db
      .query<{ uid: number | null }, [string, string]>("SELECT MAX(uid) AS uid FROM messages WHERE account_id = ? AND folder = ?")
      .get(accountId, folder);
    return row?.uid ?? 0;
  }

  /** 最近 `count` 封里最小的 UID；对账标记时从它开始。 */
  recentFloor(accountId: string, folder: string, count: number): number {
    const row = this.#db
      .query<{ uid: number | null }, [string, string, number]>(
        "SELECT MIN(uid) AS uid FROM (SELECT uid FROM messages WHERE account_id = ? AND folder = ? ORDER BY uid DESC LIMIT ?)",
      )
      .get(accountId, folder, count);
    return row?.uid ?? 0;
  }

  /** 按服务器的标记更新 `from` 以上的邮件，服务器上没了的删掉。返回有没有变化。 */
  reconcile(accountId: string, folder: string, from: number, remote: ReadonlyMap<number, RemoteFlags>): boolean {
    let changed = false;
    const local = this.#db
      .query<{ id: number; uid: number; seen: number; flagged: number; answered: number }, [string, string, number]>(
        "SELECT id, uid, seen, flagged, answered FROM messages WHERE account_id = ? AND folder = ? AND uid >= ?",
      )
      .all(accountId, folder, from);
    this.#db.transaction(() => {
      for (const row of local) {
        const now = remote.get(row.uid);
        if (!now) {
          this.#db.query("DELETE FROM bodies WHERE message_id = ?").run(row.id);
          this.#db.query("DELETE FROM messages WHERE id = ?").run(row.id);
          changed = true;
        } else if ((row.seen === 1) !== now.seen || (row.flagged === 1) !== now.flagged || (row.answered === 1) !== now.answered) {
          this.#db
            .query("UPDATE messages SET seen = ?, flagged = ?, answered = ? WHERE id = ?")
            .run(now.seen ? 1 : 0, now.flagged ? 1 : 0, now.answered ? 1 : 0, row.id);
          changed = true;
        }
      }
    })();
    return changed;
  }

  message(id: number): MailMessageRow | null {
    const row = this.#db.query<Record<string, unknown>, [number]>("SELECT * FROM messages WHERE id = ?").get(id);
    return row ? messageOf(row) : null;
  }

  messageByUid(accountId: string, folder: string, uid: number): MailMessageRow | null {
    const row = this.#db
      .query<Record<string, unknown>, [string, string, number]>("SELECT * FROM messages WHERE account_id = ? AND folder = ? AND uid = ?")
      .get(accountId, folder, uid);
    return row ? messageOf(row) : null;
  }

  /** 各文件夹窗口内的邮件，新的在前。`before` 是上一页最后一封。 */
  list(
    targets: ReadonlyArray<{ accountId: string; folder: string; windowMin: number }>,
    options: { filter?: "unread" | "flagged" | undefined; before?: { dateMs: number; id: number } | undefined; limit: number },
  ): MailMessageRow[] {
    if (targets.length === 0) return [];
    const params: Array<string | number> = [];
    const where = targets.map((item) => {
      params.push(item.accountId, item.folder, item.windowMin);
      return "(account_id = ? AND folder = ? AND uid >= ?)";
    });
    let sql = `SELECT * FROM messages WHERE (${where.join(" OR ")})`;
    if (options.filter === "unread") sql += " AND seen = 0";
    if (options.filter === "flagged") sql += " AND flagged = 1";
    if (options.before) {
      sql += " AND (date_ms < ? OR (date_ms = ? AND id < ?))";
      params.push(options.before.dateMs, options.before.dateMs, options.before.id);
    }
    sql += " ORDER BY date_ms DESC, id DESC LIMIT ?";
    params.push(options.limit);
    return this.#db.query<Record<string, unknown>, Array<string | number>>(sql).all(...params).map(messageOf);
  }

  /**
   * 每个词都要出现在主题、收发件人或已取回的正文里。用 LIKE 而不是三元分词的全文索引：
   * 中文常搜两个字，三元索引查不到；本地邮件量下逐行扫描足够快。
   */
  search(query: string, accountId: string | undefined, limit: number): MailMessageRow[] {
    const terms = query.split(/\s+/u).filter((term) => term !== "");
    if (terms.length === 0) return [];
    const params: Array<string | number> = terms.map((term) => `%${term.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`);
    let sql = `SELECT * FROM messages WHERE ${terms.map(() => "haystack LIKE ? ESCAPE '\\'").join(" AND ")}`;
    if (accountId !== undefined) {
      sql += " AND account_id = ?";
      params.push(accountId);
    }
    sql += " ORDER BY date_ms DESC, id DESC LIMIT ?";
    params.push(limit);
    return this.#db.query<Record<string, unknown>, Array<string | number>>(sql).all(...params).map(messageOf);
  }

  /** 改本地标记，并同步文件夹的未读数。 */
  setFlag(ids: readonly number[], flag: "seen" | "flagged" | "answered", on: boolean): void {
    this.#db.transaction(() => {
      for (const id of ids) {
        const row = this.message(id);
        if (!row || row[flag] === on) continue;
        this.#db.query(`UPDATE messages SET ${flag} = ? WHERE id = ?`).run(on ? 1 : 0, id);
        if (flag === "seen") {
          this.#db
            .query("UPDATE folders SET unread = MAX(0, unread + ?) WHERE account_id = ? AND path = ?")
            .run(on ? -1 : 1, row.accountId, row.folder);
        }
      }
    })();
  }

  /** 服务器已把 `upTo` 及以前的邮件都标成已读，本地跟上；`left` 是还剩的未读数。 */
  markSeen(accountId: string, folder: string, upTo: number, left: number): void {
    this.#db.transaction(() => {
      this.#db.query("UPDATE messages SET seen = 1 WHERE account_id = ? AND folder = ? AND uid <= ? AND seen = 0").run(accountId, folder, upTo);
      this.#db.query("UPDATE folders SET unread = ? WHERE account_id = ? AND path = ?").run(left, accountId, folder);
    })();
  }

  // --- 正文 ---

  body(id: number, nowMs: number): MailBodyRow | null {
    const row = this.#db.query<Record<string, unknown>, [number]>("SELECT * FROM bodies WHERE message_id = ?").get(id);
    if (!row) return null;
    this.#db.query("UPDATE bodies SET read_ms = ? WHERE message_id = ?").run(nowMs, id);
    return {
      html: (row.html as string | null) ?? null,
      text: String(row.text),
      remoteImages: row.remote_images === 1,
      truncated: row.truncated === 1,
      attachments: JSON.parse(String(row.attachments)) as MailAttachmentView[],
    };
  }

  saveBody(id: number, body: MailBodyRow, snippet: string, nowMs: number): void {
    const row = this.message(id);
    if (!row) return;
    const people = [row.from, ...row.to, ...row.cc].map((one) => (one ? `${one.name} ${one.address}` : "")).join(" ");
    this.#db.transaction(() => {
      this.#db
        .query("INSERT OR REPLACE INTO bodies (message_id, html, text, remote_images, truncated, attachments, read_ms) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, body.html, body.text, body.remoteImages ? 1 : 0, body.truncated ? 1 : 0, JSON.stringify(body.attachments), nowMs);
      this.#db
        .query("UPDATE messages SET snippet = ?, has_attachments = ?, haystack = ? WHERE id = ?")
        .run(snippet, body.attachments.length > 0 ? 1 : 0, `${row.subject}\n${people}\n${body.text.slice(0, HAYSTACK_BODY)}`, id);
      this.#db
        .query("DELETE FROM bodies WHERE message_id IN (SELECT message_id FROM bodies ORDER BY read_ms DESC, message_id DESC LIMIT -1 OFFSET ?)")
        .run(MAX_BODIES);
    })();
  }

  // --- 写信 ---

  messageByRfcId(accountId: string, folder: string, rfcId: string): MailMessageRow | null {
    const row = this.#db
      .query<Record<string, unknown>, [string, string, string]>(
        "SELECT * FROM messages WHERE account_id = ? AND folder = ? AND rfc_id = ? ORDER BY uid DESC LIMIT 1",
      )
      .get(accountId, folder, rfcId);
    return row ? messageOf(row) : null;
  }

  draftMeta(accountId: string, rfcId: string): MailDraftMeta | null {
    const row = this.#db.query<{ data: string }, [string, string]>("SELECT data FROM drafts WHERE account_id = ? AND rfc_id = ?").get(accountId, rfcId);
    return row ? (JSON.parse(row.data) as MailDraftMeta) : null;
  }

  saveDraftMeta(accountId: string, rfcId: string, meta: MailDraftMeta): void {
    this.#db.transaction(() => {
      if (!this.account(accountId)) return;
      this.#db.query("INSERT OR REPLACE INTO drafts (account_id, rfc_id, data) VALUES (?, ?, ?)").run(accountId, rfcId, JSON.stringify(meta));
      // 草稿可能在别处被删掉，这里只留最近的。
      this.#db.query("DELETE FROM drafts WHERE rowid NOT IN (SELECT rowid FROM drafts ORDER BY rowid DESC LIMIT ?)").run(DRAFTS_KEPT);
    })();
  }

  removeDraftMeta(accountId: string, rfcId: string): void {
    this.#db.query("DELETE FROM drafts WHERE account_id = ? AND rfc_id = ?").run(accountId, rfcId);
  }

  unsent(): string | null {
    return this.#db.query<{ data: string }, []>("SELECT data FROM unsent WHERE id = 1").get()?.data ?? null;
  }

  setUnsent(data: string | null): void {
    if (data === null) this.#db.query("DELETE FROM unsent").run();
    else this.#db.query("INSERT OR REPLACE INTO unsent (id, data) VALUES (1, ?)").run(data);
  }

  /** 往来过的地址，最近的在前。 */
  contacts(query: string, limit: number): MailAddress[] {
    const like = `%${query.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
    const rows = this.#db
      .query<{ sender: string | null; recipients: string; cc: string }, [string, string, string]>(
        `SELECT sender, recipients, cc FROM messages
         WHERE sender LIKE ? ESCAPE '\\' OR recipients LIKE ? ESCAPE '\\' OR cc LIKE ? ESCAPE '\\'
         ORDER BY date_ms DESC LIMIT 500`,
      )
      .all(like, like, like);
    const needle = query.toLowerCase();
    const found = new Map<string, MailAddress>();
    for (const row of rows) {
      const all = [...(row.sender === null ? [] : [JSON.parse(row.sender) as MailAddress]), ...(JSON.parse(row.recipients) as MailAddress[]), ...(JSON.parse(row.cc) as MailAddress[])];
      for (const item of all) {
        const key = item.address.toLowerCase();
        if (!key.includes("@") || !(key.includes(needle) || item.name.toLowerCase().includes(needle))) continue;
        const known = found.get(key);
        // 同一地址有的信里带名字、有的不带，留带名字的。
        if (!known) found.set(key, item);
        else if (known.name === "" && item.name !== "") known.name = item.name;
      }
    }
    return [...found.values()].slice(0, limit);
  }

  /** 最近 `recent` 封里从没取过正文的，新的在前。 */
  withoutBody(accountId: string, folder: string, recent: number, limit: number): MailMessageRow[] {
    return this.#db
      .query<Record<string, unknown>, [string, string, number, number]>(
        `SELECT * FROM (SELECT * FROM messages WHERE account_id = ? AND folder = ? ORDER BY uid DESC LIMIT ?)
         WHERE id NOT IN (SELECT message_id FROM bodies) ORDER BY uid DESC LIMIT ?`,
      )
      .all(accountId, folder, recent, limit)
      .map(messageOf);
  }
}

function messageOf(row: Record<string, unknown>): MailMessageRow {
  const dateMs = Number(row.date_ms);
  return {
    id: Number(row.id),
    accountId: String(row.account_id),
    folder: String(row.folder),
    uid: Number(row.uid),
    rfcId: String(row.rfc_id),
    subject: String(row.subject),
    from: row.sender === null ? null : (JSON.parse(String(row.sender)) as MailAddress),
    to: JSON.parse(String(row.recipients)) as MailAddress[],
    cc: JSON.parse(String(row.cc)) as MailAddress[],
    replyTo: JSON.parse(String(row.reply_to)) as MailAddress[],
    dateMs,
    date: new Date(dateMs).toISOString(),
    snippet: snippetOf(String(row.snippet)),
    seen: row.seen === 1,
    flagged: row.flagged === 1,
    answered: row.answered === 1,
    hasAttachments: row.has_attachments === 1,
  };
}
