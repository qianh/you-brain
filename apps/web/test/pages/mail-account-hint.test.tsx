import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { mailProvider } from "@you-brain/core/mail/providers.js";

import { en, zh } from "../../src/i18n/messages.js";
import { linkedHint } from "../../src/pages/mail/account-dialog.js";

const gmailUrl = mailProvider("gmail").passwordUrl;

test("Gmail 提示里的应用专用密码地址显示成新窗口打开的链接，中英文都是", () => {
  for (const hint of [zh.mailHint_gmail, en.mailHint_gmail]) {
    const html = renderToStaticMarkup(<>{linkedHint(hint, gmailUrl)}</>);
    expect(html).toContain('<a class="mail-field-link" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer noopener">myaccount.google.com/apppasswords</a>');
    expect(html.replace(/<[^>]+>/g, "")).toBe(hint);
  }
});

test("没有地址或提示里找不到地址时原样显示文字", () => {
  const qq = mailProvider("qq").passwordHint;
  expect(linkedHint(qq, mailProvider("qq").passwordUrl)).toBe(qq);
  expect(linkedHint("去设置里生成", gmailUrl)).toBe("去设置里生成");
});
