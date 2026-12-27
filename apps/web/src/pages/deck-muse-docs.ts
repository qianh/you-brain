import type { DeckMuseSessionResponse } from "@you-brain/core/http/types.js";

export type MuseMessageItem = DeckMuseSessionResponse["messages"][number];
export type MusePresentationItem = NonNullable<MuseMessageItem["presentations"]>[number];
export type MuseFileCardItem = Extract<MusePresentationItem, { kind: "file" }>;
export type MuseBrowserCardItem = Extract<MusePresentationItem, { kind: "browser_task" }>;
export type MuseCitationItem = NonNullable<MuseMessageItem["citations"]>[number];

export interface MuseFoldedDocument {
  /** Stable identifier bound to the source message id. */
  id: string;
  title: string;
  format: "md" | "html";
  badge: string;
  content: string;
  /** Compact snippet rendered inside the miniature paper sheet preview. */
  previewText: string;
  /** Optional short intro kept outside a fenced HTML block. */
  leadText?: string | undefined;
  byteLen: number;
  charCount: number;
  path?: string | undefined;
}

export interface MuseDisplayMessage {
  message: MuseMessageItem;
  foldedDoc?: MuseFoldedDocument | undefined;
  /** Deduplicated citations merged from message and any absorbed companion item. */
  citations?: readonly MuseCitationItem[] | undefined;
}

const FOLD_MIN_CHARS = 1_000;
const FOLD_ALT_MIN_CHARS = 700;
const FOLD_ALT_MIN_LINES = 20;
const PAIR_WINDOW_MS = 5 * 60_000;
const PAIR_MIN_BYTES = 500;
const PAIR_MIN_RATIO = 0.78;
const PAIR_MAX_RATIO = 1.28;
const PREVIEW_MAX_LINES = 14;
const PREVIEW_MAX_CHARS = 720;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function displayFilePath(path: string | undefined): string {
  if (!path) return "";
  return path.replace(/^sandbox:\/\/workspace\//u, "").replace(/^sandbox:\/\//u, "");
}

export function fileBadgeLabel(card: MuseFileCardItem): string {
  const path = card.path ?? "";
  const dot = path.lastIndexOf(".");
  if (dot > path.lastIndexOf("/") && dot >= 0) {
    const ext = path.slice(dot + 1).trim().toUpperCase();
    if (ext && ext.length <= 5) return ext;
  }
  const mime = (card.mime ?? "").toLowerCase();
  if (mime.includes("markdown")) return "MD";
  if (mime.includes("pdf")) return "PDF";
  if (mime.includes("json")) return "JSON";
  if (mime.includes("csv")) return "CSV";
  if (mime.includes("html")) return "HTML";
  if (mime.startsWith("image/")) return "IMG";
  if (mime.startsWith("text/")) return "TXT";
  return "FILE";
}

function companionDocumentKind(card: MuseFileCardItem): "md" | "html" | null {
  if (card.missing) return null;
  const badge = fileBadgeLabel(card);
  const mime = (card.mime ?? "").toLowerCase();
  if (badge === "HTML" || badge === "HTM" || mime === "text/html") return "html";
  if (
    badge === "MD" ||
    badge === "TXT" ||
    mime === "text/markdown" ||
    mime === "text/x-markdown" ||
    mime === "text/plain"
  ) {
    return "md";
  }
  return null;
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/^#{1,6}\s+/u, "")
    .replace(/^[-*+]\s+/u, "")
    .replace(/^>\s+/u, "")
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/__(.+?)__/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .trim();
}

function extractMarkdownTitle(text: string, fallbackLabel?: string): string {
  if (fallbackLabel?.trim()) return fallbackLabel.trim();
  const heading = text.match(/^\s*#{1,3}\s+(.+)$/mu);
  if (heading?.[1]) {
    const clean = stripInlineMarkdown(heading[1]);
    if (clean) return clean.slice(0, 60);
  }
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-=_*]{3,}$/u.test(line));
  const first = lines[0];
  if (first) {
    const clean = stripInlineMarkdown(first);
    if (clean.length > 0 && clean.length <= 48 && !/[。！？!?；;：:.,]$/u.test(clean)) {
      return clean;
    }
    if (clean.length > 0) {
      return clean.length > 30 ? `${clean.slice(0, 30)}…` : clean;
    }
  }
  return "Markdown 文档";
}

function extractHtmlTitle(html: string, fallbackLabel?: string): string {
  if (fallbackLabel?.trim()) return fallbackLabel.trim();
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
  if (titleMatch?.[1]) {
    const clean = titleMatch[1].replace(/\s+/gu, " ").trim();
    if (clean) return clean.slice(0, 60);
  }
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/iu);
  if (h1Match?.[1]) {
    const clean = h1Match[1].replace(/<[^>]+>/gu, "").replace(/\s+/gu, " ").trim();
    if (clean) return clean.slice(0, 60);
  }
  return "HTML 文档";
}

function buildMarkdownPreview(text: string): string {
  const lines = text.split(/\r?\n/u);
  const picked: string[] = [];
  let charTotal = 0;
  for (const line of lines) {
    const remaining = PREVIEW_MAX_CHARS - charTotal;
    if (remaining <= 0) break;
    if (line.length > remaining) {
      picked.push(line.slice(0, remaining));
      break;
    }
    picked.push(line);
    charTotal += line.length + 1;
    if (picked.length >= PREVIEW_MAX_LINES) break;
  }
  return picked.join("\n").trim();
}

function buildHtmlPreview(html: string): string {
  const withoutHead = html
    .replace(/<script[\s\S]*?<\/script>/giu, "")
    .replace(/<style[\s\S]*?<\/style>/giu, "")
    .replace(/<head[\s\S]*?<\/head>/giu, "");
  const plain = withoutHead
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>/giu, "\n")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (plain.length >= 20) {
    return buildMarkdownPreview(plain);
  }
  return buildMarkdownPreview(html);
}

function detectHtmlDocument(
  text: string,
  linkedCard?: MuseFileCardItem,
): { content: string; leadText?: string | undefined } | null {
  const trimmed = text.trim();
  const cardIsHtml = linkedCard !== undefined && companionDocumentKind(linkedCard) === "html";

  if (/^(?:<!doctype\s+html|<html[\s>])/iu.test(trimmed)) {
    return { content: trimmed };
  }

  const fenceMatches = [...text.matchAll(/```html[ \t]*\r?\n([\s\S]*?)```/giu)];
  if (fenceMatches.length === 1) {
    const match = fenceMatches[0]!;
    const body = (match[1] ?? "").trim();
    const looksComplete =
      cardIsHtml ||
      /<!doctype\s+html|<html[\s>]|<body[\s>]|<style[\s>]/iu.test(body) ||
      body.length >= 400;
    if (looksComplete) {
      const start = match.index ?? 0;
      const before = text.slice(0, start).trim();
      const after = text.slice(start + match[0].length).trim();
      const lead = [before, after].filter(Boolean).join("\n\n").trim();
      // Only separate HTML when surrounding commentary is concise; longer prose stays
      // intact as a full Markdown document so no commentary is ever hidden.
      if (lead.length <= 500) {
        return {
          content: body,
          ...(lead ? { leadText: lead } : {}),
        };
      }
    }
  }

  if (cardIsHtml && trimmed.length >= 80) {
    return { content: trimmed };
  }
  return null;
}

/**
 * Wraps untrusted HTML for sandboxed iframe preview with a strict CSP blocking all
 * network fetches, scripts, forms, and external resources.
 */
export function buildSandboxedHtmlPreview(html: string): string {
  const cspMeta =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; font-src data:; form-action \'none\'; base-uri \'none\'">' +
    '<meta name="referrer" content="no-referrer">';
  if (/<head[\s>]/iu.test(html)) {
    return html.replace(/<head(\s[^>]*)?>/iu, (tag) => `${tag}${cspMeta}`);
  }
  const withoutDoctype = html.replace(/^\s*<!doctype\s+[^>]*>/iu, "");
  return `<!doctype html><head><meta charset="utf-8">${cspMeta}</head>${withoutDoctype}`;
}

/**
 * Decides whether a completed assistant message should be folded into an interactive
 * Markdown/HTML document card that opens in the right-side split reader.
 */
export function extractFoldableDocument(
  message: MuseMessageItem,
  linkedCard?: MuseFileCardItem,
): MuseFoldedDocument | null {
  if (message.role !== "assistant" || !message.done) return null;
  const text = message.text.trim();
  if (!text) return null;

  const html = detectHtmlDocument(text, linkedCard);
  if (html) {
    const byteLen = linkedCard?.byteLen ?? utf8ByteLength(html.content);
    return {
      id: message.id,
      title: extractHtmlTitle(html.content, linkedCard?.label),
      format: "html",
      badge: "HTML",
      content: html.content,
      previewText: buildHtmlPreview(html.content),
      ...(html.leadText ? { leadText: html.leadText } : {}),
      byteLen,
      charCount: html.content.length,
      ...(linkedCard?.path ? { path: linkedCard.path } : {}),
    };
  }

  const nonEmptyLines = text.split(/\r?\n/u).filter((l) => l.trim().length > 0).length;
  const shouldFold =
    linkedCard !== undefined ||
    text.length >= FOLD_MIN_CHARS ||
    (text.length >= FOLD_ALT_MIN_CHARS && nonEmptyLines >= FOLD_ALT_MIN_LINES);
  if (!shouldFold) return null;

  const cardBadge = linkedCard ? fileBadgeLabel(linkedCard) : "MD";
  const badge = cardBadge === "TXT" ? "TXT" : "MD";
  const byteLen = linkedCard?.byteLen ?? utf8ByteLength(text);
  return {
    id: message.id,
    title: extractMarkdownTitle(text, linkedCard?.label),
    format: "md",
    badge,
    content: text,
    previewText: buildMarkdownPreview(text),
    byteLen,
    charCount: text.length,
    ...(linkedCard?.path ? { path: linkedCard.path } : {}),
  };
}

function isMatchingCompanionFileCard(
  assistantMsg: MuseMessageItem,
  presMsg: MuseMessageItem,
): MuseFileCardItem | null {
  if (assistantMsg.role !== "assistant" || !assistantMsg.done || !assistantMsg.text.trim()) return null;
  if (presMsg.role !== "assistant" || presMsg.text.trim()) return null;
  if (!presMsg.presentations || presMsg.presentations.length !== 1) return null;
  const card = presMsg.presentations[0];
  if (!card || card.kind !== "file") return null;

  const cardKind = companionDocumentKind(card);
  if (!cardKind) return null;

  const t1 = Date.parse(assistantMsg.createdAt);
  const t2 = Date.parse(presMsg.createdAt);
  if (Number.isFinite(t1) && Number.isFinite(t2)) {
    const delta = t2 - t1;
    if (delta < -30_000 || delta > PAIR_WINDOW_MS) return null;
  }

  if (card.byteLen === undefined || card.byteLen < PAIR_MIN_BYTES) return null;
  const msgBytes = utf8ByteLength(assistantMsg.text);
  if (msgBytes < PAIR_MIN_BYTES) return null;
  const ratio = msgBytes / card.byteLen;
  if (ratio < PAIR_MIN_RATIO || ratio > PAIR_MAX_RATIO) return null;

  const msgIsHtml = detectHtmlDocument(assistantMsg.text) !== null;
  if (cardKind === "html" && !msgIsHtml) return null;
  if (cardKind === "md" && msgIsHtml) return null;

  return card;
}

function mergeCitations(
  first?: readonly MuseCitationItem[],
  second?: readonly MuseCitationItem[],
): readonly MuseCitationItem[] | undefined {
  if (!first?.length && !second?.length) return undefined;
  const seen = new Set<string>();
  const out: MuseCitationItem[] = [];
  for (const list of [first, second]) {
    if (!list) continue;
    for (const item of list) {
      if (seen.has(item.uri)) continue;
      seen.add(item.uri);
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Builds the chat display list: pairs long assistant replies with an immediately
 * following matching file presentation card (avoiding duplicate wall-of-text + empty card),
 * and marks long Markdown/HTML replies for folded paper-card presentation.
 */
export function buildMuseDisplayItems(messages: readonly MuseMessageItem[]): MuseDisplayMessage[] {
  const items: MuseDisplayMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const next = messages[i + 1];
    const pairedCard = next ? isMatchingCompanionFileCard(msg, next) : null;
    if (pairedCard && next) {
      const foldedDoc = extractFoldableDocument(msg, pairedCard) ?? undefined;
      const citations = mergeCitations(msg.citations, next.citations);
      items.push({
        message: msg,
        ...(foldedDoc ? { foldedDoc } : {}),
        ...(citations ? { citations } : {}),
      });
      i++; // Absorb redundant companion presentation row into the folded document card.
      continue;
    }
    const foldedDoc = extractFoldableDocument(msg) ?? undefined;
    const citations = mergeCitations(msg.citations);
    items.push({
      message: msg,
      ...(foldedDoc ? { foldedDoc } : {}),
      ...(citations ? { citations } : {}),
    });
  }
  return items;
}

export function sanitizeDownloadFilename(title: string, ext: "md" | "html"): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
    .replace(/[\\/:*?"<>|]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 80);
  const base = cleaned || (ext === "html" ? "muse-document" : "muse-note");
  const suffix = `.${ext}`;
  return base.toLowerCase().endsWith(suffix) ? base : `${base}${suffix}`;
}
