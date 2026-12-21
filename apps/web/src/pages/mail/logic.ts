import type { MailAccountView, MailAddress, MailSummary } from "@you-brain/core/mail/types.js";

import { readQuery } from "../../lib/route.js";

/** 地址里记着看的是哪个邮箱、哪个文件夹、哪封信；都不带就是全部收件箱。 */
export interface MailPlace {
  accountId: string | null;
  folder: string | null;
  id: number | null;
}

export function parseMailPlace(href: string): MailPlace {
  const accountId = readQuery(href, "account");
  const id = Number(readQuery(href, "id"));
  return {
    accountId,
    folder: accountId === null ? null : readQuery(href, "folder"),
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
  };
}

export function mailHref(place: Partial<MailPlace>): string {
  const params = new URLSearchParams();
  if (place.accountId) params.set("account", place.accountId);
  if (place.accountId && place.folder) params.set("folder", place.folder);
  if (place.id) params.set("id", String(place.id));
  const query = params.toString();
  return query === "" ? "/mail" : `/mail?${query}`;
}

/**
 * 「未读」「星标」筛选下，打开邮件会让它不再符合条件；刷新列表时先留住正在看的这封，免得它从眼前消失。
 */
export function keepOpened(next: readonly MailSummary[], previous: readonly MailSummary[], openedId: number | null): MailSummary[] {
  if (openedId === null || next.some((item) => item.id === openedId)) return [...next];
  const opened = previous.find((item) => item.id === openedId);
  if (!opened) return [...next];
  const at = next.findIndex((item) => Date.parse(item.date) < Date.parse(opened.date));
  return at < 0 ? [...next, opened] : [...next.slice(0, at), opened, ...next.slice(at)];
}

/** 收起的邮箱，存成 id 数组；存坏了就当没收起过。 */
export function parseCollapsed(stored: string | null): string[] {
  try {
    const value: unknown = JSON.parse(stored ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function addressName(address: MailAddress | null): string {
  return address?.name || address?.address || "";
}

export function addressLine(addresses: readonly MailAddress[]): string {
  return addresses.map((item) => (item.name && item.name !== item.address ? `${item.name} <${item.address}>` : item.address)).join("、");
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 需要用户处理的邮箱：登录失败排在连不上前面。 */
export function troubledAccount(accounts: readonly MailAccountView[], accountId: string | null): MailAccountView | null {
  const shown = accountId === null ? accounts : accounts.filter((item) => item.id === accountId);
  return shown.find((item) => item.state === "auth") ?? shown.find((item) => item.state === "error") ?? null;
}

/**
 * 放进沙箱 iframe 的完整文档。daemon 已经清洗过，这里再用 CSP 兜底：不许脚本、表单和外部请求；
 * 用户点了「显示图片」才放行网络图片。CSP 必须在邮件内容之前。
 */
export function mailDocument(html: string, images: boolean): string {
  const policy = `default-src 'none'; img-src data:${images ? " https: http:" : ""}; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'`;
  return [
    "<!doctype html>",
    `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    '<meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light">',
    "<style>html{background:Canvas;color:CanvasText}body{margin:16px 20px;font:14px/1.6 -apple-system,BlinkMacSystemFont,\"PingFang SC\",\"Microsoft YaHei\",sans-serif;overflow-wrap:break-word}img{max-width:100%;height:auto}pre{white-space:pre-wrap}</style>",
    html,
  ].join("");
}
