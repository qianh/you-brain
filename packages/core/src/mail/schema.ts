import { z } from "zod";

const provider = z.enum(["gmail", "qq", "netease", "netease-qiye", "tencent-qiye", "aliyun-qiye", "custom"]);
const host = z.string().trim().max(253).regex(/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/iu, "服务器地址不正确");
const port = z.number().int().min(1).max(65_535);
const label = z.string().trim().max(60);
const user = z.string().trim().max(320);
const password = z.string().min(1, "请填写授权码或密码").max(1_024);
const accountId = z.string().uuid();
const folder = z.string().min(1).max(1_000);

export const MailAccountAddSchema = z
  .object({
    email: z.string().trim().min(3).max(320),
    password,
    label: label.optional(),
    provider: provider.optional(),
    host: host.optional(),
    port: port.optional(),
    user: user.optional(),
    smtpHost: host.optional(),
    smtpPort: port.optional(),
    senderName: label.optional(),
  })
  .strict();

export const MailAccountUpdateSchema = z
  .object({
    id: accountId,
    label: label.optional(),
    password: password.optional(),
    host: host.optional(),
    port: port.optional(),
    user: user.optional(),
    smtpHost: z.union([z.literal(""), host]).optional(),
    smtpPort: port.nullable().optional(),
    senderName: label.optional(),
  })
  .strict();

export const MailAccountRemoveSchema = z.object({ id: accountId }).strict();
export const MailTargetSchema = z.object({ accountId: accountId.optional(), folder: folder.optional() }).strict();

export const MailFlagSchema = z
  .object({
    ids: z.array(z.number().int().positive()).min(1).max(200),
    seen: z.boolean().optional(),
    flagged: z.boolean().optional(),
  })
  .strict();

export const MailAttachmentSaveSchema = z
  .object({ id: z.number().int().positive(), part: z.string().regex(/^\d+(?:\.\d+)*$/u) })
  .strict();

export const MailListQuerySchema = z
  .object({
    accountId: accountId.optional(),
    folder: folder.optional(),
    filter: z.enum(["unread", "flagged"]).optional(),
    cursor: z.string().max(60).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

export const MailSearchQuerySchema = z
  .object({
    q: z.string().trim().min(1, "缺少搜索词").max(200),
    accountId: accountId.optional(),
    folder: folder.optional(),
    remote: z.enum(["1"]).optional(),
  })
  .strict();

const messageId = z.number().int().positive();
const partId = z.string().regex(/^\d+(?:\.\d+)*$/u);
const address = z
  .object({
    name: z.string().trim().max(200),
    address: z.string().trim().max(320).regex(/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/u, "收件人地址不正确"),
  })
  .strict();
const addresses = z.array(address).max(200, "收件人太多");

export const MailComposeSchema = z
  .object({
    sendId: z.string().uuid(),
    accountId,
    to: addresses,
    cc: addresses,
    bcc: addresses,
    subject: z.string().max(998, "主题太长").transform((value) => value.replace(/[\r\n]+/gu, " ").trim()),
    html: z.string(),
    source: z.object({ id: messageId, kind: z.enum(["reply", "forward"]) }).strict().nullable(),
    quote: z.boolean(),
    draftId: messageId.nullable(),
    keep: z.array(z.object({ id: messageId, part: partId }).strict()).max(100),
  })
  .strict();

export const MailContactsQuerySchema = z.object({ q: z.string().trim().min(1).max(100) }).strict();
/** 网页自己的格式，daemon 只负责保管。 */
export const MailUnsentSchema = z.object({ draft: z.string().max(5_000_000).nullable() }).strict();
export const MailNoticeDismissSchema = z
  .object({ seq: z.number().int().positive(), mailId: z.number().int().positive().optional() })
  .strict();
