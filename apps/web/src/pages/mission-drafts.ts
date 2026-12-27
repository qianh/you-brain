// Alma e41fc31d, desktop-native/internal/app/hdc_composer.go and hdc_cite.go.
// MIT © 2025-2026 yetone, see packages/core/src/harness/LICENSE.alma.
import { useSyncExternalStore } from "react";
import type { MissionAttachment } from "@you-brain/core/http/types.js";
import type { BrowserDaemon } from "../api/client.js";
import { useDaemon } from "../daemon-context.js";

export const maxFiles = 6;
const chunkSize = 131072;
type Transfer = Pick<BrowserDaemon, "missionUpload" | "missionDownload">;
type Pending = { attachment: MissionAttachment; source: File; offset: number; error?: string };
interface Draft {
  text: string;
  citations: string[];
  files: Pending[];
  warning: string;
}

export function attachmentMeta(source: File): MissionAttachment {
  if (!source.size) throw Error("不能发送空文件");
  const name = source.name.replace(/[\x00-\x1f\x7f/\\]/g, "_").trim() || "file";
  if (name.length > 255) throw Error("文件名不能超过 255 字");
  const mime = source.type.toLowerCase() || "application/octet-stream";
  const video = mime.startsWith("video/");
  if (source.size > (video ? 200_000_000 : 30_000_000)) throw Error(video ? "视频不能超过 200 MB" : "文件不能超过 30 MB");
  return { id: crypto.randomUUID(), name, size: source.size, mime };
}

function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function downloadAttachment(client: Pick<Transfer, "missionDownload">, task: string, file: MissionAttachment, signal: AbortSignal) {
  const parts: ArrayBuffer[] = [];
  let start = 0;
  while (start < file.size) {
    signal.throwIfAborted();
    const result = await client.missionDownload(task, file.id, start);
    signal.throwIfAborted();
    const bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
    if (!bytes.length || result.offset !== start + bytes.length || result.offset > file.size || result.complete !== (result.offset === file.size)) {
      throw Error("附件接收不完整，请重试");
    }
    parts.push(bytes.buffer);
    start = result.offset;
  }
  return new File(parts, file.name, { type: file.mime });
}

export function quotedMessage({ text, citations }: Pick<Draft, "text" | "citations">) {
  return [...citations.map(x => x.split("\n").map(line => "> " + line).join("\n")), text.trim()].filter(Boolean).join("\n\n");
}

function restore(key: string): string {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}

// Keep file objects in the window only, as in Alma. Uploads belong to the
// source pane even when the user switches chats before a response arrives.
export function missionDraft(client: Pick<Transfer, "missionUpload">, key: string) {
  const listeners = new Set<() => void>();
  let value: Draft = { text: restore(key), citations: [], files: [], warning: "" };
  const patch = (update: Partial<Draft>) => {
    value = { ...value, ...update };
    if (update.text !== undefined) {
      try { if (update.text) localStorage.setItem(key, update.text); else localStorage.removeItem(key); } catch { /* Private browsing. */ }
    }
    for (const fn of listeners) fn();
  };
  const upload = async (entry: Pending) => {
    const { attachment, source } = entry;
    const has = () => value.files.some(f => f.attachment.id === attachment.id);
    const update = (next: Pending) => {
      if (has()) patch({ files: value.files.map(f => f.attachment.id === attachment.id ? next : f) });
    };
    let offset = 0, percent = 0;
    try {
      while (offset < source.size && has()) {
        const end = Math.min(offset + chunkSize, source.size);
        const bytes = new Uint8Array(await source.slice(offset, end).arrayBuffer());
        if (!has()) break;
        const result = await client.missionUpload({ ...attachment, offset, data: encode(bytes) });
        if (result.offset !== end || result.complete !== (end === source.size)) throw Error("上传未完成，接收进度不一致");
        offset = end;
        const done = Math.floor(100 * offset / source.size);
        if (done > percent || end === source.size) { percent = done; update({ ...entry, offset }); }
      }
    } catch (e) { update({ ...entry, offset, error: String(e) }); }
  };
  function add(sources: File[], replace?: string) {
    const files = [...value.files];
    const queued: Pending[] = [];
    const warnings: string[] = [];
    for (const source of sources) {
      const index = replace ? files.findIndex(f => f.attachment.id === replace) : files.length;
      if (index < 0) return;
      if (index >= maxFiles) { warnings.push("一条消息最多 6 个附件"); break; }
      try {
        const item = { attachment: attachmentMeta(source), source, offset: 0 };
        queued.push(item);
        files[index] = item;
      } catch (e) { warnings.push(source.name + " · " + String(e)); }
    }
    patch({ files, warning: warnings.join("\n") });
    queued.forEach(item => void upload(item));
  }
  return {
    read: () => value,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    write: (text: string) => patch({ text }),
    clear: () => patch({ text: "", citations: [], files: [], warning: "" }),
    add, remove: (id: string) => patch({ files: value.files.filter(f => f.attachment.id !== id), warning: "" }),
    warn: (warning: string) => patch({ warning }),
    cite: (text: string) => { if (text.trim() && !value.citations.includes(text.trim())) patch({ citations: [...value.citations, text.trim()] }); },
    dropQuote: (index: number) => patch({ citations: value.citations.filter((_, i) => index !== i) }),
  };
}

const drafts = new WeakMap<BrowserDaemon, Map<string, ReturnType<typeof missionDraft>>>();
export function useMissionEditor(pane: string) {
  const { client, status } = useDaemon();
  const key = "you-brain.missions.draft:" + JSON.stringify([status?.deviceId, status?.drive?.accountEmail, pane]);
  let cache = drafts.get(client);
  if (!cache) drafts.set(client, cache = new Map());
  let store = cache.get(key);
  if (!store) cache.set(key, store = missionDraft(client, key));
  const draft = useSyncExternalStore(store.subscribe, store.read, store.read);
  const message = quotedMessage(draft);
  const attachments = draft.files.map(item => item.attachment);
  const ready = draft.files.every(f => !f.error && f.offset === f.attachment.size);
  return { ...store, ...draft, message, ready, attachments, filled: !!(message || attachments.length) };
}
export type Editor = ReturnType<typeof useMissionEditor>;
