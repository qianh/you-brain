import type { MailProviderId } from "./types.js";

/** 各家邮箱的收信服务器。网页添加邮箱时也用它预填，不能引入 node 依赖。 */
export interface MailProvider {
  id: MailProviderId;
  host: string;
  port: number;
  /** 按邮箱域名认出这一家；企业邮箱用自己的域名，只能手选。 */
  domains: readonly string[];
  /** 境外服务：有代理就优先走代理。 */
  abroad?: boolean;
  /** 登录失败时告诉用户去哪拿授权码。 */
  passwordHint: string;
  /** 生成授权码的页面；提示里出现这个地址（不带 https://）时，添加邮箱页把它显示成链接。 */
  passwordUrl?: string;
}

const NETEASE_HOSTS: Record<string, string> = {
  "163.com": "imap.163.com",
  "126.com": "imap.126.com",
  "yeah.net": "imap.yeah.net",
  "188.com": "imap.188.com",
  "vip.163.com": "imap.vip.163.com",
  "vip.126.com": "imap.vip.126.com",
};

export const MAIL_PROVIDERS: readonly MailProvider[] = [
  {
    id: "netease",
    host: "imap.163.com",
    port: 993,
    domains: Object.keys(NETEASE_HOSTS),
    passwordHint: "网易邮箱要用授权码：网页版邮箱「设置 → POP3/SMTP/IMAP」里开启 IMAP 并生成授权码",
  },
  {
    id: "gmail",
    host: "imap.gmail.com",
    port: 993,
    domains: ["gmail.com", "googlemail.com"],
    abroad: true,
    passwordHint: "Gmail 要用应用专用密码：Google 账号先开启两步验证，再到 myaccount.google.com/apppasswords 生成",
    passwordUrl: "https://myaccount.google.com/apppasswords",
  },
  {
    id: "qq",
    host: "imap.qq.com",
    port: 993,
    domains: ["qq.com", "foxmail.com", "vip.qq.com"],
    passwordHint: "QQ 邮箱要用授权码：网页版邮箱「设置 → 账号」里开启 IMAP 服务并生成授权码",
  },
  {
    id: "tencent-qiye",
    host: "imap.exmail.qq.com",
    port: 993,
    domains: [],
    passwordHint: "腾讯企业邮箱：在「设置 → 客户端设置」开启 IMAP；开了安全登录时要用客户端专用密码",
  },
  {
    id: "aliyun-qiye",
    host: "imap.qiye.aliyun.com",
    port: 993,
    domains: [],
    passwordHint: "阿里企业邮箱：开了三方客户端安全密码时，要用安全密码而不是登录密码",
  },
  {
    id: "netease-qiye",
    host: "imap.qiye.163.com",
    port: 993,
    domains: [],
    passwordHint: "网易企业邮箱：在「设置 → 客户端设置」开启 IMAP，并使用客户端授权密码",
  },
  {
    id: "custom",
    host: "",
    port: 993,
    domains: [],
    passwordHint: "请确认邮箱已开启 IMAP；不少邮箱要用授权码或客户端专用密码，而不是登录密码",
  },
];

export function mailProvider(id: MailProviderId): MailProvider {
  return MAIL_PROVIDERS.find((item) => item.id === id) ?? MAIL_PROVIDERS[MAIL_PROVIDERS.length - 1]!;
}

export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();
}

/**
 * 发信服务器：各家都是把收信地址开头的 `imap.` 换成 `smtp.`（网易企业邮箱海外是 `imaphz.`）。
 * 只换子域名，不能把 `imap-x.com` 猜成 `smtp-x.com`：那是别人的域名，授权码会发过去。
 */
export function defaultSmtpHost(imapHost: string): string {
  return imapHost.replace(/^imap(?=(?:hz)?\.[^.]+\.)/u, "smtp");
}

export const SMTP_PORT = 465;

/** 按域名认出服务商；认不出（多半是企业邮箱）返回 null，让用户自己选。 */
export function detectMailProvider(email: string): MailProviderId | null {
  if (!email.includes("@")) return null;
  const domain = emailDomain(email);
  return MAIL_PROVIDERS.find((item) => item.domains.includes(domain))?.id ?? null;
}

/** 这家服务商下这个地址该连哪台服务器（网易各域名不同）。 */
export function mailHost(id: MailProviderId, email: string): string {
  if (id === "netease") return NETEASE_HOSTS[emailDomain(email)] ?? mailProvider(id).host;
  return mailProvider(id).host;
}
