/** 邮箱助手对外的数据形状；网页也用这份，不能引入 node 依赖。 */

export type MailProviderId =
  | "gmail"
  | "qq"
  | "netease"
  | "netease-qiye"
  | "tencent-qiye"
  | "aliyun-qiye"
  | "custom";

export type MailAccountState = "ok" | "syncing" | "auth" | "error" | "new";

/** `special` 是归一后的用途；普通文件夹为 null。 */
export type MailFolderRole = "inbox" | "sent" | "drafts" | "junk" | "trash" | "archive" | "all" | "flagged";

export interface MailFolderView {
  path: string;
  name: string;
  /** 层级深度，从 0 开始。 */
  depth: number;
  role: MailFolderRole | null;
  selectable: boolean;
  total: number;
  unread: number;
}

export interface MailAccountView {
  id: string;
  email: string;
  label: string;
  provider: MailProviderId;
  host: string;
  port: number;
  user: string;
  smtpHost: string;
  smtpPort: number;
  /** 收件人看到的发件人名字；空着就只显示邮箱地址。 */
  senderName: string;
  state: MailAccountState;
  error: string | null;
  lastSyncAt: string | null;
  /** 收件箱未读数。 */
  unread: number;
  folders: MailFolderView[];
}

export interface MailOverview {
  accounts: MailAccountView[];
}

export interface MailAddress {
  name: string;
  address: string;
}

export interface MailSummary {
  id: number;
  accountId: string;
  folder: string;
  subject: string;
  from: MailAddress | null;
  to: MailAddress[];
  /** ISO 时间。 */
  date: string;
  snippet: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
}

export interface MailListView {
  messages: MailSummary[];
  /** 本地还有更早的：带上它取下一页。 */
  cursor: string | null;
  /** 本地到头了，但服务器上还有更早的。 */
  olderOnServer: boolean;
}

export interface MailAttachmentView {
  part: string;
  filename: string;
  contentType: string;
  /** 估算的字节数（IMAP 只给编码后的大小）。 */
  size: number;
}

export interface MailDetail extends MailSummary {
  cc: MailAddress[];
  replyTo: MailAddress[];
  /** 已清洗的 HTML；只有纯文本时为 null。仍须放进无脚本的沙箱 iframe。 */
  html: string | null;
  text: string;
  /** HTML 里有远程图片；默认不加载，避免向发件人泄露已读和 IP。 */
  remoteImages: boolean;
  /** 正文过大，只取了前面一部分。 */
  truncated: boolean;
  attachments: MailAttachmentView[];
}

export interface MailSearchView {
  messages: MailSummary[];
  /** 服务器搜索时没成功的邮箱。 */
  failed: Array<{ accountId: string; message: string }>;
}

export interface MailSaveResult {
  path: string;
  filename: string;
}

export type MailNoticeCategory = "ad" | "notice" | "work" | "personal" | "security" | "other" | "unjudged";

/** 新邮件提醒，形状同 `GET /api/deck/notices`，桌面壳用同一套去重。 */
export interface MailNotice {
  seq: number;
  kind: "mail";
  accountId: string;
  status: "open" | "closed";
  title: string;
  body: string;
  at: string;
  /** 经筛选推送的重要邮件带以下字段；普通提示（如已发送存库失败）不带 mailId，不拉起置顶弹框。 */
  mailId?: number;
  accountLabel?: string;
  sender?: string;
  subject?: string;
  category?: MailNoticeCategory;
  summary?: string;
  unjudged?: boolean;
}

export interface MailNotices {
  epoch: string;
  latest: number;
  notices: MailNotice[];
}

export interface MailAccountInput {
  email: string;
  /** 授权码或客户端专用密码。 */
  password: string;
  label?: string | undefined;
  provider?: MailProviderId | undefined;
  host?: string | undefined;
  port?: number | undefined;
  user?: string | undefined;
  smtpHost?: string | undefined;
  smtpPort?: number | undefined;
  senderName?: string | undefined;
}

export interface MailAccountPatch {
  id: string;
  label?: string | undefined;
  password?: string | undefined;
  host?: string | undefined;
  port?: number | undefined;
  user?: string | undefined;
  /** 空字符串：改回按收信服务器推算。 */
  smtpHost?: string | undefined;
  /** `null`：改回默认端口。 */
  smtpPort?: number | null | undefined;
  senderName?: string | undefined;
}

export interface MailListQuery {
  /** 省略时是所有邮箱的收件箱合并视图。 */
  accountId?: string | undefined;
  folder?: string | undefined;
  filter?: "unread" | "flagged" | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface MailFolderTarget {
  accountId?: string | undefined;
  folder?: string | undefined;
}

export interface MailFlagInput {
  ids: number[];
  seen?: boolean | undefined;
  flagged?: boolean | undefined;
}

/** 回复或转发的是哪封信。 */
export interface MailDraftSource {
  id: number;
  kind: "reply" | "forward";
}

/** 从已有邮件里带过来的附件：转发时的原附件，或草稿里已存的附件。 */
export interface MailFileRef {
  id: number;
  part: string;
}

export interface MailComposeInput {
  /** 每封信一个；重复提交同一个只发一次。 */
  sendId: string;
  accountId: string;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  html: string;
  source: MailDraftSource | null;
  /** 在末尾附上原邮件，由 daemon 拼接，不经过编辑区。 */
  quote: boolean;
  /** 从哪封草稿继续写的；发出或另存后删掉旧的。 */
  draftId: number | null;
  keep: MailFileRef[];
}

/** 这次新选的附件。 */
export interface MailUpload {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface MailSendResult {
  /** 被服务器拒收的收件地址；其余的已经发出。 */
  rejected: string[];
}

export interface MailDraftSaved {
  /** 新草稿在本地的编号；服务器没让我们找到它时为 null。 */
  draftId: number | null;
}

export interface MailDraftView extends Omit<MailComposeInput, "sendId" | "keep" | "draftId"> {
  draftId: number;
  attachments: Array<MailAttachmentView & { id: number }>;
}

/** 一封信（正文、内嵌图片和附件）合计的上限；Gmail 编码后限 35 MB，折回来约 25 MB。 */
export const MAIL_SEND_MAX_BYTES = 25 * 1024 * 1024;
