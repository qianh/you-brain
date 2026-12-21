import type { MailAccountView, MailAddress, MailDetail, MailDraftSource, MailDraftView, MailFileRef } from "@you-brain/core/mail/types.js";

/** 写信窗口里的一个附件：这次新选的带 `file`，从原邮件或草稿带来的带 `ref`。 */
export interface ComposeFile {
  key: string;
  name: string;
  size: number;
  file?: File;
  ref?: MailFileRef;
}

export interface Compose {
  accountId: string;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  html: string;
  source: MailDraftSource | null;
  quote: boolean;
  draftId: number | null;
  files: ComposeFile[];
}

export type ReplyKind = "reply" | "replyAll" | "forward";

export function blankCompose(accountId: string): Compose {
  return { accountId, to: [], cc: [], bcc: [], subject: "", html: "", source: null, quote: false, draftId: null, files: [] };
}

/** 和 daemon 的校验一致，提前标出写错的地址。 */
export function validAddress(address: string): boolean {
  return /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/u.test(address);
}

/** 认得 `张三 <a@x.cn>, b@x.cn；c@x.cn` 这类写法，粘贴一串也行。看不准的原样留下，由界面标红，不替用户猜。 */
export function parseAddresses(text: string): MailAddress[] {
  // 一段要么以 <地址> 结尾（后面没有分隔符也算下一个人），要么到分隔符为止。
  const parts = text.match(/(?:"[^"]*"|[^,;，；、\n"<>])*<[^<>]*>|(?:"[^"]*"|[^,;，；、\n"])+/gu) ?? [];
  return parts.flatMap((part): MailAddress[] => {
    const trimmed = part.trim();
    if (trimmed === "") return [];
    const named = /^([^<]*)<\s*([^<>]*?)\s*>$/su.exec(trimmed);
    if (named) {
      const name = named[1]!.trim().replace(/^["']|["']$/gu, "").trim();
      const address = named[2]!;
      if (!name.includes("@")) return [{ name, address }];
      // 名字里另有一个地址，可能是漏了分隔符，也可能是冒充。
      return [{ name: "", address: name.toLowerCase() === address.toLowerCase() ? address : trimmed }];
    }
    const words = trimmed.split(/\s+/u);
    return words.every((word) => word.includes("@")) ? words.map((address) => ({ name: "", address })) : [{ name: "", address: trimmed }];
  });
}

/** 标签上显示什么。名字里带着地址时只显示真实地址，免得看成发给了别人。 */
export function recipientLabel(item: MailAddress): string {
  return item.name !== "" && !item.name.includes("@") ? item.name : item.address;
}

export function mergeAddresses(current: readonly MailAddress[], added: readonly MailAddress[]): MailAddress[] {
  const seen = new Set<string>();
  return [...current, ...added].filter((item) => {
    const key = item.address.toLowerCase();
    if (key === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function without(list: readonly MailAddress[], excluded: ReadonlySet<string>): MailAddress[] {
  return list.filter((item) => !excluded.has(item.address.toLowerCase()));
}

/** 回复谁：对方指定了回复地址就用它；回复自己发出的信，是接着写给原来的收件人。 */
function replyTargets(detail: MailDetail, own: ReadonlySet<string>): { to: MailAddress[]; mine: boolean } {
  const mine = detail.from !== null && own.has(detail.from.address.toLowerCase());
  if (mine) return { to: detail.to, mine };
  return { to: detail.replyTo.length > 0 ? detail.replyTo : detail.from ? [detail.from] : [], mine };
}

/** 除了直接回复的人，还有没有别人；没有就不用显示「回复全部」。 */
export function hasOthers(detail: MailDetail, accounts: readonly MailAccountView[]): boolean {
  const own = new Set(accounts.map((item) => item.email.toLowerCase()));
  const { to } = replyTargets(detail, own);
  const known = new Set([...own, ...to.map((item) => item.address.toLowerCase())]);
  return without([...detail.to, ...detail.cc], known).length > 0;
}

export function replyCompose(detail: MailDetail, kind: ReplyKind, accounts: readonly MailAccountView[], prefix: { reply: string; forward: string }): Compose {
  const base = blankCompose(detail.accountId);
  if (kind === "forward") {
    return {
      ...base,
      subject: withPrefix(detail.subject, prefix.forward, /^\s*(?:fwd?|转发)\s*[:：]/iu),
      source: { id: detail.id, kind: "forward" },
      quote: true,
      files: detail.attachments.map((item) => ({ key: `${detail.id}:${item.part}`, name: item.filename, size: item.size, ref: { id: detail.id, part: item.part } })),
    };
  }
  const own = new Set(accounts.map((item) => item.email.toLowerCase()));
  const target = replyTargets(detail, own);
  let to = target.to;
  let cc: MailAddress[] = [];
  if (kind === "replyAll") {
    to = mergeAddresses(target.to, target.mine ? [] : without(detail.to, own));
    const known = new Set([...own, ...to.map((item) => item.address.toLowerCase())]);
    cc = mergeAddresses([], without(detail.cc, known));
  }
  return {
    ...base,
    to: mergeAddresses([], to),
    cc,
    subject: withPrefix(detail.subject, prefix.reply, /^\s*(?:re|回复|答复)\s*[:：]/iu),
    source: { id: detail.id, kind: "reply" },
    quote: true,
  };
}

/** 已经有「回复：」的不再叠加。 */
function withPrefix(subject: string, prefix: string, known: RegExp): string {
  return known.test(subject) ? subject : `${prefix}${subject}`;
}

export function draftCompose(view: MailDraftView): Compose {
  const { attachments, ...rest } = view;
  return { ...rest, files: attachments.map((item) => ({ key: `${item.id}:${item.part}`, name: item.filename, size: item.size, ref: { id: item.id, part: item.part } })) };
}

/** 提交给 daemon 的表单。 */
export function composeForm(compose: Compose, html: string, sendId: string): FormData {
  const { files, ...rest } = compose;
  const form = new FormData();
  form.set("mail", JSON.stringify({ ...rest, html, sendId, keep: files.flatMap((item) => (item.ref ? [item.ref] : [])) }));
  for (const item of files) if (item.file) form.append("files", item.file, item.name);
  return form;
}

const UNSENT_MAX = 4_500_000;

/** 写到一半的一封信。 */
export interface Unfinished {
  compose: Compose;
  /** 认这个写信窗口，内容改了也不变。 */
  id: string;
  sendId: string;
  /** 点过发送但没等到明确结果：可能已经发出去了。 */
  sending: boolean;
  /** 没能存下来的附件和图片个数。 */
  lost: number;
}

/** 交给 daemon 保管的文字。新选的附件存不了，只记下少了几个；图片太大时也去掉。还是太大就返回 `null`。 */
export function packUnsent(item: Omit<Unfinished, "lost">): string | null {
  const { compose, ...rest } = item;
  const files = compose.files.filter((file) => file.ref);
  const lost = compose.files.length - files.length;
  const pack = (html: string, pictures: number): string => JSON.stringify({ ...rest, lost: lost + pictures, compose: { ...compose, html, files } });
  const full = pack(compose.html, 0);
  if (full.length <= UNSENT_MAX) return full;
  let pictures = 0;
  const text = compose.html.replace(/<img\b[^>]*>/giu, () => {
    pictures += 1;
    return "";
  });
  const small = pack(text, pictures);
  return small.length <= UNSENT_MAX ? small : null;
}

/** 读不懂（版本不同、存坏了）就当没有。 */
export function unpackUnsent(text: string | null): Unfinished | null {
  try {
    const value = JSON.parse(text ?? "null") as Partial<Unfinished> | null;
    const compose = value?.compose;
    if (!value || !compose || typeof value.id !== "string" || typeof value.sendId !== "string") return null;
    if (typeof compose.html !== "string" || typeof compose.subject !== "string" || ![compose.to, compose.cc, compose.bcc, compose.files].every(Array.isArray)) return null;
    return { compose: { ...blankCompose(""), ...compose }, id: value.id, sendId: value.sendId, sending: value.sending === true, lost: value.lost ?? 0 };
  } catch {
    return null;
  }
}
