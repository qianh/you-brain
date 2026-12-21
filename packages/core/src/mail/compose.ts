import { isUtf8 } from "node:buffer";

import MailComposer from "nodemailer/lib/mail-composer";

import { cleanMailHtml, htmlToText } from "./html.js";
import type { MailBodyRow, MailMessageRow } from "./store.js";
import type { MailAddress, MailDraftSource } from "./types.js";

export interface OutgoingFile {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface Outgoing {
  from: MailAddress;
  to: readonly MailAddress[];
  cc: readonly MailAddress[];
  bcc: readonly MailAddress[];
  subject: string;
  /** 用户写的部分，来自编辑区。 */
  html: string;
  /** 已经拼好的引用，见 `quoteHtml`。 */
  quote: string;
  messageId: string;
  /** 回复时原邮件的 Message-ID，和它自己的 References。 */
  inReplyTo?: { messageId: string; references: readonly string[] } | undefined;
  files: readonly OutgoingFile[];
  date: Date;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]!);

const people = (list: readonly MailAddress[]): string =>
  list.map((item) => (item.name && item.name !== item.address ? `${item.name} <${item.address}>` : item.address)).join("；");

/** 原邮件拼成引用。正文已经清洗过；整页的外壳要去掉，才能嵌进新邮件里。 */
export function quoteHtml(source: MailMessageRow, body: MailBodyRow, kind: MailDraftSource["kind"]): string {
  const time = new Date(source.dateMs).toLocaleString("zh-CN", { dateStyle: "long", timeStyle: "short" });
  const lines = [
    source.from ? `发件人：${people([source.from])}` : "",
    `发送时间：${time}`,
    source.to.length > 0 ? `收件人：${people(source.to)}` : "",
    source.cc.length > 0 ? `抄送：${people(source.cc)}` : "",
    `主题：${source.subject || "（无主题）"}`,
  ].filter((line) => line !== "");
  const shell = new HTMLRewriter().on("html, head, body", {
    element(element) {
      element.removeAndKeepContent();
    },
  });
  // 回复时去掉原邮件的样式表，否则会改到上面新写的内容；转发要保持原样，就留着。
  if (kind === "reply") {
    shell.on("style", {
      element(element) {
        element.remove();
      },
    });
  }
  const content =
    body.html === null
      ? `<div style="white-space:pre-wrap">${escapeHtml(body.text)}</div>`
      : shell.transform(body.html.replace(/<!doctype[^>]*>/giu, ""));
  return [
    '<div style="margin-top:24px;padding-top:12px;border-top:1px solid #d0d7de">',
    `<div style="margin-bottom:12px;color:#57606a;font-size:13px">${lines.map(escapeHtml).join("<br>")}</div>`,
    content,
    body.truncated ? '<div style="margin-top:12px;color:#57606a">（原邮件过长，后面的内容没有包含）</div>' : "",
    "</div>",
  ].join("");
}

/** 不少邮箱不显示 data: 图片，换成随信附带的内嵌图片。 */
function embedImages(html: string): { html: string; images: Array<OutgoingFile & { cid: string }> } {
  const images: Array<OutgoingFile & { cid: string }> = [];
  const known = new Map<string, string>();
  const replaced = new HTMLRewriter()
    .on("img", {
      element(element) {
        const source = element.getAttribute("src") ?? "";
        const match = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/iu.exec(source);
        if (!match) return;
        let cid = known.get(source);
        if (cid === undefined) {
          cid = `image${images.length + 1}.${crypto.randomUUID()}@u-brain`;
          known.set(source, cid);
          const contentType = match[1]!.toLowerCase();
          const extension = contentType.slice("image/".length).replace("jpeg", "jpg").replace(/\+.*$/u, "");
          images.push({ cid, contentType, filename: `image${images.length + 1}.${extension}`, content: Buffer.from(match[2]!, "base64") });
        }
        element.setAttribute("src", `cid:${cid}`);
      },
    })
    .transform(html);
  return { html: replaced, images };
}

/** 文本附件会被标成 UTF-8；是别的编码（例如 GBK）就当普通文件发，内容不变，免得对方看到乱码。 */
function fileType(file: OutgoingFile): string {
  if (!/^text\//iu.test(file.contentType)) return file.contentType;
  return isUtf8(file.content) ? `${file.contentType.split(";")[0]!}; charset=utf-8` : "application/octet-stream";
}

/** 组装整封邮件。`keepBcc` 只用于自己留存的草稿和已发送副本，发出去的那份不能带密送人。 */
export async function buildMessage(input: Outgoing, options: { keepBcc: boolean }): Promise<Buffer> {
  const written = cleanMailHtml(input.html).html;
  const full = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.6">${written}</div>${input.quote}`;
  const { html, images } = embedImages(full);
  const node = new MailComposer({
    from: input.from,
    to: [...input.to],
    cc: [...input.cc],
    bcc: [...input.bcc],
    subject: input.subject,
    date: input.date,
    messageId: input.messageId,
    ...(input.inReplyTo
      ? {
          inReplyTo: input.inReplyTo.messageId,
          references: [...input.inReplyTo.references.filter((id) => id !== input.inReplyTo?.messageId), input.inReplyTo.messageId],
        }
      : {}),
    text: htmlToText(full),
    html,
    attachments: [
      ...images.map((item) => ({ ...item, contentDisposition: "inline" })),
      ...input.files.map((item) => ({
        filename: item.filename,
        content: item.content,
        contentType: fileType(item),
      })),
    ],
    // 内容全在内存里，不许按路径或网址去读别的东西。
    disableFileAccess: true,
    disableUrlAccess: true,
  }).compile();
  node.keepBcc = options.keepBcc;
  return node.build();
}
