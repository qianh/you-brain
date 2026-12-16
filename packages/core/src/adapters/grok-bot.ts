import { readFile, readdir, stat } from "node:fs/promises";
import { homedir as osHomedir, platform } from "node:os";
import { basename, join } from "node:path";

import type { NormalizedSession } from "../domain/session.js";
import type { AdapterResult, CaptureOptions, SourceAdapter, SourceFile } from "./types.js";

/**
 * Grok Bot（xAI 桌面应用）把线程数据落在 Electron 的 `sand-client-persistence`
 * 目录：每个 `*.blob` 的文件名是逻辑键的小写 RFC4648 base32（无 padding），
 * 正文为明文 JSON（`{"schemaVersion":n,"value":…}`）。
 *
 * 已知键后缀：
 * - `.roster.last-roster`：全部专岗/Agent 名单
 * - `.sidebar.last-sections`：侧栏分组
 * - `.selection.last-agent`：当前选中专岗 ID
 * - `.transcript.replicas.<agentId>`：单个专岗的完整转录副本
 */

export function grokBotPersistenceRoot(homeDir: string = osHomedir()): string | null {
  if (platform() !== "darwin") return null;
  return join(homeDir, "Library", "Application Support", "Grok Bot", "sand-client-persistence");
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 解码 `sand-client-persistence` 的无填充小写 base32 文件名；不是合法 base32 返回 null。 */
export function decodeGrokBotBlobKey(filename: string): string | null {
  const stem = basename(filename).replace(/\.blob$/u, "").toUpperCase();
  if (stem.length === 0) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < stem.length; i += 1) {
    const ch = stem[i];
    if (ch === "=") break;
    const idx = BASE32_ALPHABET.indexOf(ch ?? "");
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** 将逻辑键编码为 Grok Bot 使用的小写无填充 base32 文件名（测试与查找共用）。 */
export function encodeGrokBotBlobKey(key: string): string {
  const bytes = new TextEncoder().encode(key);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return `${out.toLowerCase()}.blob`;
}

export interface GrokBotTurn {
  role: "user" | "assistant";
  text: string;
  atMs: number | null;
}

export interface GrokBotAgent {
  id: string;
  name: string;
  title: string;
  description: string;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  hasUnread: boolean;
  lastMessageId: string | null;
  newestEntryId: string | null;
  sectionId: string | null;
  sectionName: string | null;
}

export interface GrokBotSection {
  id: string;
  name: string;
  agentIds: string[];
}

export interface GrokBotRosterSnapshot {
  agents: GrokBotAgent[];
  sections: GrokBotSection[];
  selectedAgentId: string | null;
  persistenceRoot: string;
}

export interface GrokBotArtifact {
  kind: "attachment" | "image" | "widget";
  fileName?: string;
  url?: string;
  sourcePath?: string;
  alt?: string;
  width?: number;
  height?: number;
  summary?: string;
}

export interface GrokBotWaitingSignal {
  kind: "secret-request" | "auto-review-approval" | "connector";
  summary: string;
  seq: number | null;
  atMs: number | null;
}

export interface GrokBotRichEntry {
  seq: number | null;
  role: "user" | "assistant" | "system";
  kind: string;
  text: string | null;
  isStreaming: boolean;
  atMs: number | null;
  artifacts: GrokBotArtifact[];
  waiting: GrokBotWaitingSignal | null;
}

export interface GrokBotReplicaSnapshot {
  agentId: string;
  path: string;
  entries: GrokBotRichEntry[];
  maxSeq: number;
  streaming: boolean;
  updatedAtMs: number;
}

interface BlobEntry {
  kind?: unknown;
  role?: unknown;
  content?: unknown;
  richText?: unknown;
  message?: unknown;
  timestampMs?: unknown;
  agentId?: unknown;
  seq?: unknown;
  isStreaming?: unknown;
  respondedValue?: unknown;
  secretProvided?: unknown;
  widgetSkipped?: unknown;
  file_name?: unknown;
  file_path?: unknown;
  width?: unknown;
  height?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function coerceEntryText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (!isRecord(value)) return null;
  // 结构化正文（{type:"text",content:"…"} 或 {content:"…"}）取 content。
  if (typeof value.content === "string") return coerceEntryText(value.content);
  return null;
}

function coerceRole(value: unknown): "user" | "assistant" | null {
  return value === "user" || value === "assistant" ? value : null;
}

/** Bot 发给用户的文字（`send-message`）；图片、卡片等其它类型返回 null。 */
function sentMessageText(entry: BlobEntry): string | null {
  if (entry.kind !== "send-message" || !isRecord(entry.message) || entry.message.type !== "text") return null;
  return coerceEntryText(entry.message.content);
}

/** 从一份 blob JSON 里抽转录 turns；不是转录 blob 返回空数组。 */
export function grokBotTurns(value: unknown): GrokBotTurn[] {
  if (!isRecord(value)) return [];
  const entries = value.entries;
  if (!Array.isArray(entries)) return [];
  const turns: GrokBotTurn[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const entry = raw as BlobEntry;
    const sent = sentMessageText(entry);
    const role = sent === null ? coerceRole(entry.role) : "assistant";
    const text = sent ?? coerceEntryText(entry.content) ?? coerceEntryText(entry.message);
    if (!role || text === null) continue;
    turns.push({ role, text, atMs: coerceTimestampMs(entry.timestampMs) });
  }
  return turns;
}

function isoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

/** 解析单个 blob。不是转录（UI 状态、外发队列）返回 session:null。 */
export async function parseGrokBotBlob(
  path: string,
  options: CaptureOptions,
): Promise<AdapterResult> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { session: null, skippedSubagent: false, malformedLines: 1 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { session: null, skippedSubagent: false, malformedLines: 1 };
  }
  const turns = grokBotTurns(isRecord(parsed) ? parsed.value ?? parsed : parsed);
  if (turns.length === 0) {
    return { session: null, skippedSubagent: false, malformedLines: 0 };
  }
  let statMs: number | null = null;
  try {
    statMs = (await stat(path)).mtimeMs;
  } catch {
    statMs = null;
  }
  const stamps = turns.map((turn) => turn.atMs).filter((ms): ms is number => ms !== null);
  const isRecordValue = isRecord(parsed) ? parsed.value ?? parsed : null;
  const persistedAt =
    isRecordValue && isRecord(isRecordValue) && "persistedAt" in isRecordValue
      ? coerceTimestampMs((isRecordValue as Record<string, unknown>).persistedAt)
      : null;
  const startMs = stamps.length > 0 ? Math.min(...stamps) : (statMs ?? 0);
  const endMs =
    stamps.length > 0
      ? Math.max(...stamps)
      : (persistedAt ?? statMs ?? startMs);
  if (startMs <= 0) {
    return { session: null, skippedSubagent: false, malformedLines: 0 };
  }
  const startedAt = isoFromMs(startMs);
  const updatedAt = isoFromMs(Math.max(endMs, startMs));
  const session: NormalizedSession = {
    source: "grok-bot",
    conversationId: basename(path).replace(/\.blob$/u, ""),
    device: options.device,
    startedAt,
    updatedAt,
    turns: turns.map((turn) => ({
      role: turn.role,
      text: turn.text,
      images: [],
    })),
    sourcePath: path,
    warnings: [],
  };
  return { session, skippedSubagent: false, malformedLines: 0 };
}

export const grokBotAdapter: SourceAdapter = {
  id: "grok-bot",
  defaultRoots(homeDir?: string): string[] {
    const root = grokBotPersistenceRoot(homeDir);
    return root === null ? [] : [root];
  },
  async *discover(roots: string[]): AsyncIterable<SourceFile> {
    for (const root of roots) {
      let names: string[];
      try {
        names = await readdir(root);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".blob")) continue;
        yield { path: join(root, name), source: grokBotAdapter.id };
      }
    }
  },
  parse(file: SourceFile, opts: CaptureOptions): Promise<NormalizedSession[]> {
    return parseGrokBotBlob(file.path, opts).then((result) =>
      result.session === null ? [] : [result.session],
    );
  },
};

/** 指挥台 GUI 桥回收与探测脚本用：读出本机全部 Grok Bot 转录，新→旧。 */
export async function readGrokBotTranscripts(homeDir?: string): Promise<
  Array<{ conversationId: string; path: string; turns: GrokBotTurn[]; updatedAtMs: number }>
> {
  const root = grokBotPersistenceRoot(homeDir);
  if (root === null) return [];
  const out: Array<{
    conversationId: string;
    path: string;
    turns: GrokBotTurn[];
    updatedAtMs: number;
  }> = [];
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith(".blob")) continue;
    const path = join(root, name);
    try {
      const raw = await readFile(path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const value = isRecord(parsed) ? (parsed.value ?? parsed) : null;
      const turns = grokBotTurns(value);
      if (turns.length === 0) continue;
      const stamps = turns.map((turn) => turn.atMs).filter((ms): ms is number => ms !== null);
      const updatedAtMs =
        stamps.length > 0 ? Math.max(...stamps) : (await stat(path)).mtimeMs;
      out.push({
        conversationId: name.replace(/\.blob$/u, ""),
        path,
        turns,
        updatedAtMs,
      });
    } catch {
      continue;
    }
  }
  out.sort((left, right) => right.updatedAtMs - left.updatedAtMs);
  return out;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function coerceSeq(value: unknown): number | null {
  const num = asFiniteNumber(value);
  return num !== null && Number.isInteger(num) && num >= 0 ? num : null;
}

function parseImagesFromTextMessage(images: unknown): GrokBotArtifact[] {
  if (!Array.isArray(images)) return [];
  const out: GrokBotArtifact[] = [];
  for (const raw of images) {
    if (typeof raw === "string" && raw.trim() !== "") {
      out.push({ kind: "image", url: raw.trim() });
      continue;
    }
    if (!isRecord(raw)) continue;
    const url = asString(raw.url) ?? asString(raw.src);
    const fileName = asString(raw.file_name) ?? asString(raw.fileName);
    const alt = asString(raw.alt);
    if (url === null && fileName === null) continue;
    out.push({
      kind: "image",
      ...(url !== null ? { url } : {}),
      ...(fileName !== null ? { fileName } : {}),
      ...(alt !== null ? { alt } : {}),
    });
  }
  return out;
}

function summarizeWidget(widget: unknown): string {
  if (!isRecord(widget)) return "交互卡片";
  const parts: string[] = [];
  const title = asString(widget.title) ?? asString(widget.heading) ?? asString(widget.label);
  const kind = asString(widget.type) ?? asString(widget.kind);
  const body = asString(widget.description) ?? asString(widget.summary) ?? asString(widget.text);
  if (title !== null) parts.push(title);
  else if (kind !== null) parts.push(`卡片(${kind})`);
  if (body !== null && body !== title) parts.push(body.slice(0, 120));
  return parts.length > 0 ? parts.join("：") : "交互卡片";
}

function summarizeWaiting(
  kind: GrokBotWaitingSignal["kind"],
  message: Record<string, unknown>,
): string {
  if (kind === "secret-request") {
    const req = isRecord(message.secretRequest) ? message.secretRequest : null;
    const label = asString(req?.name) ?? asString(req?.label) ?? asString(req?.title);
    return label ? `需要提供密钥或凭据：${label}` : "需要提供密钥或凭据";
  }
  if (kind === "auto-review-approval") {
    const approval = isRecord(message.approval) ? message.approval : null;
    const label = asString(approval?.title) ?? asString(approval?.summary) ?? asString(approval?.action);
    return label ? `等待审批确认：${label}` : "等待审批确认";
  }
  const connector = asString(message.connector) ?? asString(message.serverId);
  return connector ? `需要连接或授权外部服务：${connector}` : "需要连接或授权外部服务";
}

/** 解析单个转录 blob 中的结构化条目（含文本、图片、附件、卡片、流式状态与阻塞等待信号）。 */
export function parseGrokBotEntries(value: unknown): GrokBotRichEntry[] {
  if (!isRecord(value) || !Array.isArray(value.entries)) return [];
  const out: GrokBotRichEntry[] = [];
  for (const raw of value.entries) {
    if (!isRecord(raw)) continue;
    const entry = raw as BlobEntry;
    const kind = asString(entry.kind) ?? "unknown";
    const seq = coerceSeq(entry.seq);
    const atMs = coerceTimestampMs(entry.timestampMs);
    const isStreaming = entry.isStreaming === true;

    if (kind === "send-message" && isRecord(entry.message)) {
      const msg = entry.message;
      const type = asString(msg.type);
      const artifacts: GrokBotArtifact[] = [];
      let text: string | null = null;
      let waiting: GrokBotWaitingSignal | null = null;

      if (type === "text") {
        text = coerceEntryText(msg.content);
        artifacts.push(...parseImagesFromTextMessage(msg.images));
      } else if (type === "attachment") {
        const fileName = asString(msg.file_name);
        const url = asString(msg.url);
        const sourcePath = asString(msg.source_path);
        const alt = asString(msg.alt);
        const width = asFiniteNumber(msg.width);
        const height = asFiniteNumber(msg.height);
        artifacts.push({
          kind: "attachment",
          ...(fileName !== null ? { fileName } : {}),
          ...(url !== null ? { url } : {}),
          ...(sourcePath !== null ? { sourcePath } : {}),
          ...(alt !== null ? { alt } : {}),
          ...(width !== null ? { width } : {}),
          ...(height !== null ? { height } : {}),
        });
      } else if (type === "widget") {
        artifacts.push({ kind: "widget", summary: summarizeWidget(msg.widget) });
      } else if (
        type === "secret-request" ||
        type === "auto-review-approval" ||
        type === "connector"
      ) {
        const resolved =
          entry.respondedValue !== undefined ||
          entry.secretProvided === true ||
          entry.widgetSkipped === true;
        if (!resolved) {
          waiting = { kind: type, summary: summarizeWaiting(type, msg), seq, atMs };
        }
      }

      if (text !== null || artifacts.length > 0 || waiting !== null) {
        out.push({ seq, role: "assistant", kind, text, isStreaming, atMs, artifacts, waiting });
      }
      continue;
    }

    if (kind === "user-attachment") {
      const fileName = asString(entry.file_name);
      const sourcePath = asString(entry.file_path);
      const width = asFiniteNumber(entry.width);
      const height = asFiniteNumber(entry.height);
      if (fileName !== null || sourcePath !== null) {
        out.push({
          seq,
          role: "user",
          kind,
          text: null,
          isStreaming: false,
          atMs,
          artifacts: [
            {
              kind: "attachment",
              ...(fileName !== null ? { fileName } : {}),
              ...(sourcePath !== null ? { sourcePath } : {}),
              ...(width !== null ? { width } : {}),
              ...(height !== null ? { height } : {}),
            },
          ],
          waiting: null,
        });
      }
      continue;
    }

    const role = coerceRole(entry.role);
    const text = coerceEntryText(entry.content) ?? coerceEntryText(entry.richText);
    if (role !== null && (text !== null || isStreaming)) {
      out.push({ seq, role, kind, text, isStreaming, atMs, artifacts: [], waiting: null });
    }
  }
  return out;
}

interface IndexedBlob {
  name: string;
  path: string;
  key: string | null;
}

async function indexPersistenceBlobs(root: string): Promise<IndexedBlob[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".blob"))
    .map((name) => ({
      name,
      path: join(root, name),
      key: decodeGrokBotBlobKey(name),
    }));
}

async function readBlobValue(path: string): Promise<unknown> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? (parsed.value ?? parsed) : parsed;
  } catch {
    return null;
  }
}

async function pickLatestBlob(blobs: readonly IndexedBlob[]): Promise<IndexedBlob | null> {
  if (blobs.length === 0) return null;
  if (blobs.length === 1) return blobs[0] ?? null;
  let best: IndexedBlob | null = null;
  let bestMtime = -1;
  for (const blob of blobs) {
    try {
      const mtime = (await stat(blob.path)).mtimeMs;
      if (mtime >= bestMtime) {
        bestMtime = mtime;
        best = blob;
      }
    } catch {
      continue;
    }
  }
  return best ?? blobs[0] ?? null;
}

function accountPrefixOf(key: string | null, suffix: string): string | null {
  if (key === null || !key.endsWith(suffix)) return null;
  return key.slice(0, key.length - suffix.length);
}

/** 读取本机 Grok Bot 当前选中的专岗/Agent ID。 */
export async function readGrokBotSelectedAgentId(homeDir?: string): Promise<string | null> {
  const root = grokBotPersistenceRoot(homeDir);
  if (root === null) return null;
  const indexed = await indexPersistenceBlobs(root);
  const candidates = indexed.filter((item) => item.key?.endsWith(".selection.last-agent"));
  const chosen = await pickLatestBlob(candidates);
  if (chosen === null) return null;
  const value = await readBlobValue(chosen.path);
  return isRecord(value) ? asString(value.agentId) : null;
}

/** 读取本机 Grok Bot 的全部专岗名单、侧栏分组与当前选中专岗。 */
export async function readGrokBotRoster(homeDir?: string): Promise<GrokBotRosterSnapshot | null> {
  const root = grokBotPersistenceRoot(homeDir);
  if (root === null) return null;
  const indexed = await indexPersistenceBlobs(root);
  if (indexed.length === 0) return null;

  const rosterBlob = await pickLatestBlob(
    indexed.filter((item) => item.key?.endsWith(".roster.last-roster")),
  );
  if (rosterBlob === null) return null;
  const prefix = accountPrefixOf(rosterBlob.key, ".roster.last-roster");

  const sameAccount = (suffix: string): IndexedBlob[] =>
    indexed.filter((item) =>
      prefix !== null ? item.key === `${prefix}${suffix}` : Boolean(item.key?.endsWith(suffix)),
    );

  const [rosterVal, sectionsBlob, selectedBlob] = await Promise.all([
    readBlobValue(rosterBlob.path),
    pickLatestBlob(sameAccount(".sidebar.last-sections")),
    pickLatestBlob(sameAccount(".selection.last-agent")),
  ]);
  const [sectionsVal, selectedVal] = await Promise.all([
    sectionsBlob ? readBlobValue(sectionsBlob.path) : Promise.resolve(null),
    selectedBlob ? readBlobValue(selectedBlob.path) : Promise.resolve(null),
  ]);

  const sections: GrokBotSection[] = [];
  const sectionByAgent = new Map<string, { id: string; name: string }>();
  if (isRecord(sectionsVal) && Array.isArray(sectionsVal.sections)) {
    for (const raw of sectionsVal.sections) {
      if (!isRecord(raw)) continue;
      const id = asString(raw.id);
      const name = asString(raw.name) ?? id;
      if (id === null || name === null) continue;
      const agentIds = Array.isArray(raw.agentIds)
        ? raw.agentIds.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : [];
      sections.push({ id, name, agentIds });
      for (const agentId of agentIds) {
        if (!sectionByAgent.has(agentId)) sectionByAgent.set(agentId, { id, name });
      }
    }
  }

  const agents: GrokBotAgent[] = [];
  if (isRecord(rosterVal) && Array.isArray(rosterVal.rows)) {
    for (const raw of rosterVal.rows) {
      if (!isRecord(raw)) continue;
      const id = asString(raw.id);
      if (id === null) continue;
      const name = asString(raw.name) ?? asString(raw.title) ?? id;
      const title = asString(raw.title) ?? name;
      const description = asString(raw.description) ?? "";
      const sec = sectionByAgent.get(id) ?? null;
      agents.push({
        id,
        name,
        title,
        description,
        createdAtMs: coerceTimestampMs(raw.createdAt),
        updatedAtMs: coerceTimestampMs(raw.updatedAt),
        hasUnread: raw.hasUnread === true,
        lastMessageId: asString(raw.lastMessageId),
        newestEntryId: asString(raw.newestEntryId),
        sectionId: sec?.id ?? null,
        sectionName: sec?.name ?? null,
      });
    }
  }
  agents.sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0));

  const selectedAgentId = isRecord(selectedVal) ? asString(selectedVal.agentId) : null;
  return { agents, sections, selectedAgentId, persistenceRoot: root };
}

/** 按精确 ID、name 或 title 解析专岗；未命中或重名返回明确结果，绝不模糊猜测。 */
export function resolveGrokBotAgent(
  query: string,
  roster: GrokBotRosterSnapshot,
): { ok: true; agent: GrokBotAgent } | { ok: false; reason: string } {
  const needle = query.trim();
  if (needle === "") return { ok: false, reason: "专岗标识不能为空" };
  const byId = roster.agents.find((agent) => agent.id === needle);
  if (byId) return { ok: true, agent: byId };
  const lower = needle.toLowerCase();
  const matches = roster.agents.filter(
    (agent) => agent.name.toLowerCase() === lower || agent.title.toLowerCase() === lower,
  );
  if (matches.length === 1 && matches[0]) return { ok: true, agent: matches[0] };
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `有 ${matches.length} 个专岗同名「${needle}」，请改传具体 agentId：${matches.map((a) => a.id).join("、")}`,
    };
  }
  return { ok: false, reason: `未找到名为「${needle}」的 Grok Bot 专岗，请先调用 grok_bot_agents 查看列表` };
}

/** 按 agentId O(1) 定位并读取该专岗的完整结构化转录副本。 */
export async function readGrokBotReplica(
  agentId: string,
  homeDir?: string,
): Promise<GrokBotReplicaSnapshot | null> {
  const root = grokBotPersistenceRoot(homeDir);
  if (root === null) return null;
  const indexed = await indexPersistenceBlobs(root);
  const suffix = `.transcript.replicas.${agentId}`;
  const matched = indexed.filter(
    (item) => item.key?.endsWith(suffix) || item.name === `${agentId}.blob`,
  );
  const target = await pickLatestBlob(matched);
  if (target === null) return null;
  const value = await readBlobValue(target.path);
  if (value === null) return null;
  const entries = parseGrokBotEntries(value);
  let maxSeq = 0;
  for (const entry of entries) {
    if (entry.seq !== null && entry.seq > maxSeq) maxSeq = entry.seq;
  }
  const streaming = entries.some((entry) => entry.isStreaming);
  const stamps = entries.map((entry) => entry.atMs).filter((ms): ms is number => ms !== null);
  let mtimeMs = 0;
  try {
    mtimeMs = (await stat(target.path)).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  const updatedAtMs = stamps.length > 0 ? Math.max(...stamps, mtimeMs) : mtimeMs;
  return { agentId, path: target.path, entries, maxSeq, streaming, updatedAtMs };
}
