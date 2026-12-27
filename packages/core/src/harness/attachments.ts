import type { Database } from "bun:sqlite";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MissionAttachmentSchema, MissionError, type MissionAttachment, type MissionRecord } from "./types.js";
import { allowedProjectFileName, containsSecrets } from "./workspace.js";

// A block stays below the phone tunnel's 192 KiB JSON request limit after base64.
const block = 128 * 1024;
const uploadSchema = MissionAttachmentSchema.extend({
  offset: z.number().int().nonnegative(), data: z.string().max(Math.ceil(block / 3) * 4),
});
type Upload = { sender: string; name: string; mime: string; size: number; retained: number };
function invalid(): never { throw new MissionError("附件不可用或上传未完成，请重新选择文件"); }
function folder(dataDir: string, owner: string, id: string, create = false) {
  if (!/^[a-f0-9]{64}$/.test(owner) || !MissionAttachmentSchema.shape.id.safeParse(id).success) invalid();
  let dir = join(dataDir, "missions");
  for (const part of ["attachments", owner, id]) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) invalid();
  }
  return dir;
}

export function attachmentPath(dataDir: string, owner: string, file: MissionAttachment) {
  const path = join(folder(dataDir, owner, file.id), "input");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size !== file.size) invalid();
  return path;
}

function same(row: Upload | null, sender: string, file: MissionAttachment) {
  return row && row.sender === sender && row.name === file.name && row.mime === file.mime && row.size === file.size;
}

// The name is display metadata only. An upload never chooses a filesystem path.
// Until a task references it only its originating phone (or desktop) can use it.
export class MissionAttachments {
  constructor(private readonly dir: string, private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS mission_uploads(
      owner TEXT NOT NULL, id TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL,
      mime TEXT NOT NULL, size INTEGER NOT NULL, touched INTEGER NOT NULL, retained INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(owner, id)
    )`);
  }
  private lookup(owner: string, id: string) {
    return this.db.query<Upload, [string, string]>(
      "SELECT sender,name,mime,size,retained FROM mission_uploads WHERE owner=? AND id=?").get(owner, id);
  }
  private prune(owner: string) {
    const stale = this.db.query<{ id: string }, [string, number]>(
      "SELECT id FROM mission_uploads WHERE owner=? AND retained=0 AND touched<?"
    ).all(owner, Date.now() - 7 * 86400000);
    for (const { id } of stale) {
      try {
        const dir = folder(this.dir, owner, id);
        const path = join(dir, "input");
        if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
        rmdirSync(dir);
      } catch { /* Never traverse an unexpected directory or link. */ }
      this.db.query("DELETE FROM mission_uploads WHERE owner=? AND id=? AND retained=0").run(owner, id);
    }
  }
  upload(owner: string, sender: string, input: unknown) {
    const file = uploadSchema.parse(input);
    const { id, name, size, mime, offset, data } = file;
    if (!allowedProjectFileName(name) || containsSecrets(name)) throw new MissionError("文件名不受支持或文件受保护，请换一个附件");
    if (size > 30_000_000 && !/^video\//i.test(mime)) throw new MissionError("普通附件不能超过 30 MB");
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data || bytes.length > block || !bytes.length || offset + bytes.length > size) invalid();
    const row = this.lookup(owner, id);
    if (row ? !same(row, sender, file) : offset !== 0) invalid();
    if (!row) {
      this.prune(owner);
      const usage = this.db.query<{ n: number; used: number }, [string]>(
        "SELECT COUNT(*) n,COALESCE(SUM(size),0) used FROM mission_uploads WHERE owner=? AND retained=0").get(owner)!;
      if (usage.n >= 512 || usage.used + size > 2_400_000_000) throw new MissionError("待发送的附件过多，请先发送已上传的附件");
    }
    const path = join(folder(this.dir, owner, id, !row), "input");
    let flags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR;
    if (row) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile() || info.nlink !== 1) invalid();
      flags = row.retained || info.size === file.size ? constants.O_RDONLY : constants.O_RDWR;
    }
    const fd = openSync(path, constants.O_NOFOLLOW | flags, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || offset > stat.size || stat.size > size) invalid();
      if (!row) this.db.query("INSERT INTO mission_uploads(owner,id,sender,name,mime,size,touched) VALUES(?,?,?,?,?,?,?)")
        .run(owner, id, sender, name, mime, size, Date.now());
      // Lost acknowledgements can safely replay a block, never overwrite one.
      const overlap = Math.min(bytes.length, stat.size - offset);
      if (overlap) {
        const previous = Buffer.alloc(overlap);
        if (readSync(fd, previous, 0, overlap, offset) !== overlap || !previous.equals(bytes.subarray(0, overlap))) invalid();
      }
      if (row?.retained && stat.size !== size) invalid();
      for (let pos = overlap; pos < bytes.length;) {
        const count = writeSync(fd, bytes, pos, bytes.length - pos, offset + pos);
        if (!count) invalid();
        pos += count;
      }
      const end = Math.max(stat.size, offset + bytes.length);
      if (end === size && (stat.mode & 0o222)) fchmodSync(fd, 0o400);
      this.db.query("UPDATE mission_uploads SET touched=? WHERE owner=? AND id=?").run(Date.now(), owner, id);
      return { offset: end, complete: end === size };
    } finally { closeSync(fd); }
  }
  verify(owner: string, sender: string, files?: MissionAttachment[], existing: MissionAttachment[] = []) {
    if (!files?.length) return;
    const ids = new Set(existing.map(f => f.id));
    if (existing.length + files.length > 36) throw new MissionError("本轮附件过多，请在下一轮继续发送");
    for (const file of files) {
      const row = this.lookup(owner, file.id);
      if (ids.has(file.id) || row?.retained || !same(row, sender, file)) invalid();
      attachmentPath(this.dir, owner, file);
      ids.add(file.id);
    }
  }
  retain(run: MissionRecord) {
    for (const file of run.request.attachments ?? []) {
      const result = this.db.query("UPDATE mission_uploads SET retained=1 WHERE owner=? AND id=?").run(run.owner, file.id);
      if (!result.changes) invalid();
    }
  }
  read(run: MissionRecord, id: string, offset: number) {
    const file = run.request.attachments?.find(f => f.id === id) ??
      run.history?.flatMap(turn => turn.attachments ?? []).find(f => f.id === id);
    if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset > file.size) invalid();
    const path = attachmentPath(this.dir, run.owner, file);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = Buffer.alloc(Math.min(file.size - offset, block));
      if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) invalid();
      return { data: bytes.toString("base64"), offset: offset + bytes.length, complete: offset + bytes.length === file.size };
    } finally { closeSync(fd); }
  }
}
