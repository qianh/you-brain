import type {
  DeckMuseBrowserCard,
  DeckMuseCitation,
  DeckMuseFileCard,
  DeckMusePresentation,
} from "../types.js";
import { cleanControlChars } from "./turn.js";

const TERMINAL_BROWSER_STATUSES = new Set([
  "completed",
  "complete",
  "done",
  "finished",
  "stopped",
  "stop",
  "superseded",
  "failed",
  "errored",
  "error",
  "cancelled",
  "canceled",
  "aborted",
  "closed",
  "idle",
]);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asSingleLine = (value: unknown, maxLen = 512): string | undefined => {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanControlChars(value)
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
};

function safeHttpUrl(value: unknown): string | undefined {
  const raw = asSingleLine(value, 2048);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

function basenameFromPath(path: string): string {
  const stripped = path.replace(/^sandbox:\/\//u, "").replace(/\/+$/u, "");
  const name = stripped.split("/").at(-1) ?? stripped;
  return name.trim();
}

/**
 * Returns true when a presentation card represents an in-progress browser task
 * that has not yet reached a terminal state.
 */
export function isActiveBrowserPresentation(card: DeckMusePresentation): boolean {
  if (card.kind !== "browser_task") return false;
  const status = card.status?.trim().toLowerCase();
  if (!status) return false;
  return !TERMINAL_BROWSER_STATUSES.has(status);
}

/**
 * Parses a Muse `delta.presentation` payload into a compact, display-safe card.
 * Returns null for unrecognized or empty presentation kinds.
 */
export function parsePresentation(
  payload: Record<string, unknown>,
  fallbackId?: string,
): DeckMusePresentation | null {
  const kind = asSingleLine(payload.kind, 64);
  const id = asSingleLine(payload.id, 256) ?? asSingleLine(fallbackId, 256);
  if (!kind || !id) return null;
  const data = asRecord(payload.data);

  if (kind === "file") {
    const file = asRecord(data?.file);
    if (!file) return null;
    const path = asSingleLine(file.path, 1024);
    const label =
      asSingleLine(file.label, 256) ??
      asSingleLine(payload.display_text, 256) ??
      (path ? asSingleLine(basenameFromPath(path), 256) : undefined);
    if (!label) return null;
    const mime = asSingleLine(file.mime, 128);
    const byteLen =
      typeof file.byte_len === "number" && Number.isFinite(file.byte_len) && file.byte_len >= 0
        ? Math.round(file.byte_len)
        : undefined;
    const missing = typeof file.missing === "boolean" ? file.missing : undefined;
    const card: DeckMuseFileCard = {
      kind: "file",
      id,
      label,
      ...(path ? { path } : {}),
      ...(mime ? { mime } : {}),
      ...(byteLen !== undefined ? { byteLen } : {}),
      ...(missing !== undefined ? { missing } : {}),
    };
    return card;
  }

  if (kind === "browser_task") {
    const site = asRecord(data?.current_site) ?? asRecord(data?.latest_tab);
    const title = asSingleLine(data?.title, 256) ?? "浏览器";
    const status = asSingleLine(data?.status, 64);
    const displayStatus =
      asSingleLine(data?.display_status, 128) ?? asSingleLine(payload.display_text, 128);
    const url = safeHttpUrl(site?.url);
    // When a clickable URL is present, always derive the displayed domain from
    // the URL hostname so external metadata cannot spoof the link destination.
    const domain = url ? hostnameOf(url) : asSingleLine(site?.domain, 255);
    const pageTitle = asSingleLine(site?.page_title, 256);
    const stepCount =
      typeof data?.step_count === "number" && Number.isFinite(data.step_count) && data.step_count >= 0
        ? Math.round(data.step_count)
        : undefined;
    const card: DeckMuseBrowserCard = {
      kind: "browser_task",
      id,
      title,
      ...(status ? { status } : {}),
      ...(displayStatus ? { displayStatus } : {}),
      ...(domain ? { domain } : {}),
      ...(pageTitle ? { pageTitle } : {}),
      ...(url ? { url } : {}),
      ...(stepCount !== undefined ? { stepCount } : {}),
    };
    return card;
  }

  return null;
}

/**
 * Extracts clickable HTTP(S) citations from Muse message `resources[]`.
 * Deduplicates by URI, drops non-HTTP schemes, and always derives display domain
 * from the actual URI hostname.
 */
export function parseCitations(resources: unknown): DeckMuseCitation[] {
  if (!Array.isArray(resources) || resources.length === 0) return [];
  const seen = new Set<string>();
  const out: DeckMuseCitation[] = [];
  for (const raw of resources) {
    const item = asRecord(raw);
    if (!item || item.kind !== "citation") continue;
    const uri = safeHttpUrl(item.uri);
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    const domain = hostnameOf(uri);
    const label = asSingleLine(item.label, 256) ?? domain ?? uri;
    out.push({
      label,
      uri,
      ...(domain ? { domain } : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Validates and re-sanitizes persisted presentation cards loaded from disk.
 */
export function sanitizePresentations(raw: unknown): DeckMusePresentation[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: DeckMusePresentation[] = [];
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item) continue;
    const kind = asSingleLine(item.kind, 64);
    const id = asSingleLine(item.id, 256);
    if (!kind || !id) continue;
    if (kind === "file") {
      const label = asSingleLine(item.label, 256);
      if (!label) continue;
      const path = asSingleLine(item.path, 1024);
      const mime = asSingleLine(item.mime, 128);
      const byteLen =
        typeof item.byteLen === "number" && Number.isFinite(item.byteLen) && item.byteLen >= 0
          ? Math.round(item.byteLen)
          : undefined;
      const missing = typeof item.missing === "boolean" ? item.missing : undefined;
      out.push({
        kind: "file",
        id,
        label,
        ...(path ? { path } : {}),
        ...(mime ? { mime } : {}),
        ...(byteLen !== undefined ? { byteLen } : {}),
        ...(missing !== undefined ? { missing } : {}),
      });
    } else if (kind === "browser_task") {
      const title = asSingleLine(item.title, 256);
      if (!title) continue;
      const status = asSingleLine(item.status, 64);
      const displayStatus = asSingleLine(item.displayStatus, 128);
      const url = safeHttpUrl(item.url);
      const domain = url ? hostnameOf(url) : asSingleLine(item.domain, 255);
      const pageTitle = asSingleLine(item.pageTitle, 256);
      const stepCount =
        typeof item.stepCount === "number" && Number.isFinite(item.stepCount) && item.stepCount >= 0
          ? Math.round(item.stepCount)
          : undefined;
      out.push({
        kind: "browser_task",
        id,
        title,
        ...(status ? { status } : {}),
        ...(displayStatus ? { displayStatus } : {}),
        ...(domain ? { domain } : {}),
        ...(pageTitle ? { pageTitle } : {}),
        ...(url ? { url } : {}),
        ...(stepCount !== undefined ? { stepCount } : {}),
      });
    }
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Validates and re-sanitizes persisted citations loaded from disk.
 */
export function sanitizeCitations(raw: unknown): DeckMuseCitation[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const out: DeckMuseCitation[] = [];
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item) continue;
    const uri = safeHttpUrl(item.uri);
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    const domain = hostnameOf(uri);
    const label = asSingleLine(item.label, 256) ?? domain ?? uri;
    out.push({
      label,
      uri,
      ...(domain ? { domain } : {}),
    });
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}
