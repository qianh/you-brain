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
