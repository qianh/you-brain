import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { MissionError, type MissionRecord } from "./types.js";
import { containsSecrets, projectRoot } from "./workspace.js";

export interface SkillFile {
  name: string; description: string; source: "project" | "personal"; directory: string; folder: string; digest: string;
}
const maxBytes = 128 * 1024;
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const directories = [".agents/skills", ".claude/skills", ".codex/skills"];

async function readDocument(root: string, path: string) {
  const candidate = join(root, path);
  if (await realpath(candidate) !== candidate) throw new MissionError("不读取链接的技能文件");
  const f = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await f.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new MissionError("技能文件过大或不是普通文件");
    const source = await f.readFile("utf8");
    if (source.includes("\0") || containsSecrets(source)) throw new MissionError("技能文件含敏感内容");
    return source;
  } finally { await f.close(); }
}

function metadata(source: string) {
  const block = /^---\r?\n([\s\S]{1,8192}?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1];
  if (!block) return;
  const info: unknown = Bun.YAML.parse(block);
  if (!info || typeof info !== "object" || !("name" in info) || typeof info.name !== "string" ||
    !("description" in info) || typeof info.description !== "string") return;
  const name = info.name.trim();
  const description = info.description.trim().replace(/\s+/g, " ").slice(0, 480);
  if (!name || name.length > 100 || !description || containsSecrets(name + "\n" + description)) return;
  return { name, description };
}

// Sources are fixed by the host. The model never passes a directory or a file
// path. A change after indexing invalidates the entry instead of silently
// changing the instructions of a running task.
export async function indexSkillFiles(run: MissionRecord, homeDir?: string) {
  const sources = new Set(run.request.skillSources);
  if (!sources.size) return;
  if (run.invitedBy || run.request.mobile) throw new MissionError("磁盘技能仅供本机任务使用");
  run.localOnly = true;
  const entries: SkillFile[] = [];
  for (const source of sources) {
    const base = source === "project" ? run.root : homeDir;
    if (!base) throw new MissionError("请选择项目或检查已授权的技能目录");
    const root = source === "project" ? await projectRoot(base, run.rootId) : await realpath(base);
    for (const directory of directories) {
      const location = join(root, directory);
      if ((await realpath(location).catch(() => null)) !== location) continue;
      const files = await readdir(location, { withFileTypes: true }).catch(() => []);
      for (const item of files.slice(0, 150)) {
        if (!item.isDirectory() || item.name.startsWith(".") || /[\/\\\x00-\x1f]/.test(item.name) || entries.length >= 250) continue;
        try {
          const doc = await readDocument(root, join(directory, item.name, "SKILL.md"));
          const fields = metadata(doc);
          if (!fields || entries.some(e => e.digest === digest(doc))) continue;
          entries.push({ ...fields, source, directory, folder: item.name, digest: digest(doc) });
        } catch { /* Skip private, unreadable or malformed entries. */ }
      }
    }
  }
  run.skillFiles = entries;
}

export function matchSkillFiles(run: MissionRecord, query: string, limit: number) {
  const words = query.toLocaleLowerCase().match(/[a-z0-9_-]{2,}|[\p{Script=Han}]{2,}/gu) ?? [];
  return (run.skillFiles ?? []).map(f => {
    const name = f.name.toLocaleLowerCase();
    const terms = (name + " " + f.description).toLocaleLowerCase();
    const score = (query.toLowerCase().includes(name) ? 20 : 0) +
      words.reduce((n, w) => n + (terms.includes(w) ? 2 : 0), 0);
    return { f, score };
  }).filter(m => !query || m.score).sort((a, b) => b.score - a.score).slice(0, limit)
    .map(({ f }) => ({ name: f.name, description: f.description, id: f.digest, source: f.source }));
}

export async function readSkillFile(run: MissionRecord, id: string, offset: number, homeDir?: string) {
  const item = run.skillFiles?.find(f => f.digest === id);
  if (!item || !run.localOnly || !run.request.skillSources?.includes(item.source)) throw new MissionError("技能不在本次授权范围内");
  const base = item.source === "project" ? run.root : homeDir;
  if (!base) throw new MissionError("技能目录不可用");
  const root = item.source === "project" ? await projectRoot(base, run.rootId) : await realpath(base);
  const content = await readDocument(root, join(item.directory, item.folder, "SKILL.md"));
  if (digest(content) !== item.digest) throw new MissionError("技能内容已变化，请核对后新建任务");
  if (offset >= content.length) throw new MissionError("已到技能文件末尾");
  const used = run.usedSkillFiles ??= [];
  if (!used.includes(item.name)) used.push(item.name);
  return JSON.stringify({ name: item.name, offset, length: content.length, instructions: content.slice(offset, offset + 10000) });
}
