import type { MailAccountView, MailComposeInput, MailDetail, MailFolderView, MailSummary } from "@you-brain/core/mail/types.js";

/** 仅供界面验收的合成邮件；不连接任何邮箱。 */

const HOUR = 3_600_000;
const ago = (hours: number): string => new Date(Date.now() - hours * HOUR).toISOString();

const folder = (path: string, role: MailFolderView["role"], unread = 0): MailFolderView => ({ path, name: path, depth: 0, role, selectable: true, total: 20, unread });
const account = (id: string, email: string, label: string, provider: MailAccountView["provider"], unread: number): MailAccountView => ({
  id, email, label, provider, host: "imap.example.com", port: 993, user: email, smtpHost: "smtp.example.com", smtpPort: 465, senderName: "", state: "ok", error: null, lastSyncAt: ago(0), unread,
  folders: [folder("INBOX", "inbox", unread), folder("Sent", "sent"), folder("Drafts", "drafts"), folder("Junk", "junk"), folder("Trash", "trash"), folder("项目往来", null, 2)],
});

const WORK = "55555555-5555-4555-8555-555555555551";
const HOME = "55555555-5555-4555-8555-555555555552";
let accounts: MailAccountView[] = [account(WORK, "demo@company.example", "工作邮箱", "tencent-qiye", 2), account(HOME, "demo@163.example", "个人邮箱", "netease", 1)];
accounts[1] = { ...accounts[1]!, state: "auth", error: "登录失败。网易邮箱要用授权码：网页版邮箱「设置 → POP3/SMTP/IMAP」里开启 IMAP 并生成授权码" };

const subjects = ["[演示] 第四季度报价单，请查收", "[演示] 周会纪要与待办", "[演示] 发布检查完成", "[演示] 您的账单已出", "[演示] 关于合同条款的一个非常长的主题，用来检查列表里标题过长时是不是会正常截断", ""];
const messages: MailDetail[] = Array.from({ length: 80 }, (_, index) => ({
  id: index + 1,
  accountId: index % 3 === 2 ? HOME : WORK,
  folder: "INBOX",
  subject: subjects[index % subjects.length] ?? "",
  from: { name: ["张三", "Release Bot", "李四"][index % 3] ?? "", address: `sender${index % 3}@example.com` },
  to: [{ name: "演示", address: "demo@company.example" }],
  cc: index % 4 === 0 ? [{ name: "", address: "team@example.com" }] : [],
  replyTo: [],
  date: ago(index * 7),
  snippet: "您好，附件是更新后的报价，有问题随时回复。",
  seen: index > 2,
  flagged: index === 4,
  answered: false,
  hasAttachments: index % 3 === 0,
  html: index % 2 === 0
    ? '<html><body><p>您好，</p><p>附件是更新后的<b>报价</b>，合计 <span style="color:#c00">¥12,800</span>。</p><table border="1" cellpadding="8" style="border-collapse:collapse"><tr><th>项目</th><th>数量</th></tr><tr><td>服务</td><td>3</td></tr></table><p><a href="https://example.com" target="_blank" rel="noopener noreferrer">查看详情</a></p><img src="https://example.com/pixel.png" alt="图"></body></html>'
    : null,
  text: "您好，\n\n附件是更新后的报价，有问题随时回复。\n\n张三",
  remoteImages: index % 2 === 0,
  truncated: false,
  attachments: index % 3 === 0 ? [{ part: "2", filename: "第四季度报价单.pdf", contentType: "application/pdf", size: 284_000 }] : [],
}));

let unsent: string | null = null;
/** 把写的信放进「已发送」或草稿箱，不会真的发出。 */
async function store(request: Request, folderPath: string): Promise<{ id: number; input: MailComposeInput }> {
  const form = await request.formData();
  const input = JSON.parse(String(form.get("mail"))) as MailComposeInput;
  const files = form.getAll("files").filter((item): item is File => item instanceof File);
  const old = messages.findIndex((item) => item.id === input.draftId && item.folder === "Drafts");
  if (old >= 0) messages.splice(old, 1);
  const id = Math.max(...messages.map((item) => item.id)) + 1;
  messages.unshift({
    id, accountId: input.accountId, folder: folderPath, subject: input.subject, from: { name: "演示", address: "demo@company.example" }, to: input.to, cc: input.cc, replyTo: [],
    date: new Date().toISOString(), snippet: "", seen: true, flagged: false, answered: false, hasAttachments: files.length > 0, html: input.html, text: "", remoteImages: false, truncated: false,
    attachments: files.map((item, index) => ({ part: String(index + 2), filename: item.name, contentType: item.type, size: item.size })),
  });
  return { id, input };
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const summary = ({ html: _html, text: _text, cc: _cc, replyTo: _reply, attachments: _files, remoteImages: _images, truncated: _cut, ...rest }: MailDetail): MailSummary => rest;

export function isMailPath(path: string): boolean {
  return /^\/api\/(?:actions\/mail-|mail(?:\/|$))/u.test(path);
}

export async function mockMail(request: Request, url: URL, empty: boolean): Promise<Response> {
  if (empty) accounts = [];
  const path = url.pathname;
  const accountId = url.searchParams.get("accountId");
  const shown = messages.filter((item) => accounts.some((row) => row.id === item.accountId) && (accountId === null || item.accountId === accountId));
  if (path === "/api/mail" || path === "/api/actions/mail-sync") return json({ accounts });
  if (path === "/api/mail/messages") {
    const filter = url.searchParams.get("filter");
    const folderPath = url.searchParams.get("folder") ?? "INBOX";
    const all = shown.filter((item) => item.folder === folderPath && (filter === "unread" ? !item.seen : filter !== "flagged" || item.flagged));
    const start = Number(url.searchParams.get("cursor") ?? 0);
    const end = start + Number(url.searchParams.get("limit") ?? 50);
    return json({ messages: all.slice(start, end).map(summary), cursor: end < all.length ? String(end) : null, olderOnServer: false });
  }
  if (path === "/api/mail/message") {
    const found = messages.find((item) => item.id === Number(url.searchParams.get("id")));
    return found ? json(found) : json({ error: { code: "NOT_FOUND", message: "邮件不存在，可能已被删除或移走" } }, 404);
  }
  if (path === "/api/mail/search") {
    const needle = url.searchParams.get("q") ?? "";
    return json({ messages: shown.filter((item) => `${item.subject}${item.text}`.includes(needle)).map(summary), failed: [] });
  }
  if (path === "/api/actions/mail-send") {
    const { input } = await store(request, "Sent");
    if (input.to.some((item) => item.address.startsWith("fail@"))) return json({ error: { code: "MAIL_REJECTED", message: "服务器拒绝了这封邮件：550 mailbox unavailable" } }, 422);
    return json({ rejected: [] });
  }
  if (path === "/api/actions/mail-draft") return json({ draftId: (await store(request, "Drafts")).id });
  if (path === "/api/mail/draft") {
    const found = messages.find((item) => item.id === Number(url.searchParams.get("id")));
    if (!found) return json({ error: { code: "NOT_FOUND", message: "邮件不存在，可能已被删除或移走" } }, 404);
    return json({ draftId: found.id, accountId: found.accountId, to: found.to, cc: found.cc, bcc: [], subject: found.subject, html: found.html ?? "", source: null, quote: false, attachments: found.attachments.map((item) => ({ ...item, id: found.id })) });
  }
  if (path === "/api/mail/contacts") {
    const needle = (url.searchParams.get("q") ?? "").toLowerCase();
    const known = new Map(messages.flatMap((item) => (item.from ? [[item.from.address, item.from] as const] : [])));
    return json({ contacts: [...known.values()].filter((item) => `${item.name}${item.address}`.toLowerCase().includes(needle)) });
  }
  if (path === "/api/mail/unsent") {
    if (request.method === "PUT") {
      unsent = ((await request.json()) as { draft: string | null }).draft;
      return json({ ok: true });
    }
    return json({ draft: unsent });
  }
  if (path === "/api/mail/notices") return json({ epoch: "mock", latest: 0, notices: [] });
  if (path === "/api/mail/notices/dismiss") return json({ ok: true });
  if (path === "/api/actions/mail-flag") {
    const body = (await request.json()) as { ids: number[]; seen?: boolean; flagged?: boolean };
    for (const item of messages) {
      if (!body.ids.includes(item.id)) continue;
      if (body.seen !== undefined) item.seen = body.seen;
      if (body.flagged !== undefined) item.flagged = body.flagged;
    }
    return json({ ok: true });
  }
  if (path === "/api/actions/mail-read-all") {
    const body = (await request.json()) as { accountId?: string };
    const unread = messages.filter((item) => !item.seen && (body.accountId === undefined || item.accountId === body.accountId));
    for (const item of unread) item.seen = true;
    accounts = accounts.map((item) => (body.accountId === undefined || item.id === body.accountId ? { ...item, unread: 0, folders: item.folders.map((folder) => (folder.role === "inbox" ? { ...folder, unread: 0 } : folder)) } : item));
    return json({ count: unread.length });
  }
  if (path === "/api/actions/mail-save-attachment") return json({ path: "/demo/Downloads/第四季度报价单.pdf", filename: "第四季度报价单.pdf" });
  if (path === "/api/actions/mail-older") return json({ ok: true });
  if (path === "/api/mail/accounts") {
    const body = (await request.json()) as { id?: string; email?: string; password?: string; label?: string };
    if (request.method === "DELETE") {
      accounts = accounts.filter((item) => item.id !== body.id);
      return json({ ok: true });
    }
    if (body.password === "wrong") return json({ error: { code: "MAIL_AUTH", message: "登录失败。请检查授权码" } }, 422);
    if (request.method === "PUT") {
      accounts = accounts.map((item) => (item.id === body.id ? { ...item, label: body.label ?? item.label, state: "ok", error: null } : item));
      return json(accounts.find((item) => item.id === body.id));
    }
    const added = account(crypto.randomUUID(), body.email ?? "", body.label ?? body.email ?? "", "custom", 0);
    accounts = [...accounts, added];
    return json(added);
  }
  return json({ error: { code: "NOT_FOUND", message: "没有这个接口" } }, 404);
}
