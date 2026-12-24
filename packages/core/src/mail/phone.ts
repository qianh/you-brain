import { z } from "zod";

import { MailError } from "./errors.js";
import { MailFlagSchema, MailListQuerySchema, MailSearchQuerySchema, MailTargetSchema } from "./schema.js";
import type { MailService } from "./service.js";

/** 手机经端到端加密隧道看邮箱的路径前缀（隧道 `device` 通道）。和电脑之间要授权码的 `/mail/` 是两回事。 */
export const PHONE_MAIL_PREFIX = "/mailbox/";

/** 邮件推送里带的链接：手机点开时向推送来源设备要这封信。 */
export function phoneMailLink(id: number): string {
  return `ubrain://mail/${id}`;
}

export type PhoneMailPort = Pick<MailService, "overview" | "messages" | "message" | "search" | "setFlags" | "sync" | "send">;

const address = z
  .object({
    name: z.string().trim().max(200),
    address: z.string().trim().max(320).regex(/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/u, "收件人地址不正确"),
  })
  .strict();

/** 手机只能回复已有的邮件：发件邮箱跟原邮件走，正文是纯文字，原邮件由 daemon 引在后面，不带附件。 */
export const PhoneMailReplySchema = z
  .object({
    sendId: z.string().uuid(),
    id: z.number().int().positive(),
    to: z.array(address).min(1, "请填写收件人").max(200, "收件人太多"),
    cc: z.array(address).max(200, "收件人太多"),
    subject: z.string().max(998, "主题太长").transform((value) => value.replace(/[\r\n]+/gu, " ").trim()),
    text: z.string().max(200_000, "正文太长"),
  })
  .strict();

const MessageQuerySchema = z.object({ id: z.coerce.number().int().positive() }).strict();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function fail(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

function readBody(body: Uint8Array): unknown {
  const text = Buffer.from(body).toString("utf8").trim();
  return text === "" ? {} : JSON.parse(text);
}

function escapeHtml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

/** 手机上写的纯文字转成信里的 HTML：一行一段，空行保留。 */
export function phoneReplyHtml(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => `<div>${line === "" ? "<br>" : escapeHtml(line)}</div>`)
    .join("");
}

/**
 * 手机看邮箱的接口：只放行列表、读信、搜索、标记、刷新和回复。
 * 加邮箱、改授权码、写新信、转发、草稿和附件都不给手机。授权由调用方（执行器）先查过。
 */
export async function handlePhoneMail(mail: PhoneMailPort, method: string, rawPath: string, body: Uint8Array): Promise<Response> {
  let url: URL;
  try {
    url = new URL(rawPath, "http://mailbox.local");
  } catch {
    return fail(400, "INVALID_INPUT", "请求路径不合法");
  }
  const route = url.pathname.startsWith(PHONE_MAIL_PREFIX) ? url.pathname.slice(PHONE_MAIL_PREFIX.length) : null;
  const query = Object.fromEntries(url.searchParams);
  const want = (expected: "GET" | "POST"): Response | null =>
    method === expected ? null : fail(405, "METHOD_NOT_ALLOWED", `只支持 ${expected}`);
  try {
    switch (route) {
      case "overview":
        return want("GET") ?? json(mail.overview());
      case "messages":
        return want("GET") ?? json(mail.messages(MailListQuerySchema.parse(query)));
      case "message":
        return want("GET") ?? json(await mail.message(MessageQuerySchema.parse(query).id));
      case "search": {
        const denied = want("GET");
        if (denied) return denied;
        const parsed = MailSearchQuerySchema.parse(query);
        return json(await mail.search(parsed.q, { accountId: parsed.accountId, folder: parsed.folder, remote: parsed.remote === "1" }));
      }
      case "flags": {
        const denied = want("POST");
        if (denied) return denied;
        await mail.setFlags(MailFlagSchema.parse(readBody(body)));
        return json({ ok: true });
      }
      case "sync": {
        const denied = want("POST");
        if (denied) return denied;
        return json(await mail.sync(MailTargetSchema.parse(readBody(body))));
      }
      case "reply": {
        const denied = want("POST");
        if (denied) return denied;
        const input = PhoneMailReplySchema.parse(readBody(body));
        const source = await mail.message(input.id);
        return json(
          await mail.send({
            sendId: input.sendId,
            accountId: source.accountId,
            to: input.to,
            cc: input.cc,
            bcc: [],
            subject: input.subject,
            html: phoneReplyHtml(input.text),
            source: { id: source.id, kind: "reply" },
            quote: true,
            draftId: null,
            keep: [],
          }),
        );
      }
      default:
        return fail(404, "NOT_FOUND", "未知的邮箱接口");
    }
  } catch (error) {
    if (error instanceof z.ZodError) return fail(400, "INVALID_INPUT", error.issues[0]?.message ?? "请求不合法");
    if (error instanceof SyntaxError) return fail(400, "INVALID_INPUT", "请求体 JSON 格式无效");
    if (error instanceof MailError) return fail(error.status, error.code, error.message);
    return fail(500, "INTERNAL_ERROR", error instanceof Error ? error.message : "邮箱操作失败");
  }
}
