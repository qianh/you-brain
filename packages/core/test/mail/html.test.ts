import { describe, expect, test } from "bun:test";

import { cleanMailHtml, htmlToText, snippetOf } from "../../src/mail/html.js";
import { detectMailProvider, mailHost } from "../../src/mail/providers.js";
import { toMailError } from "../../src/mail/errors.js";

describe("cleanMailHtml", () => {
  test.each([
    ["<script>alert(1)</script>"],
    ["<SCRIPT src=//evil.example/x.js></SCRIPT>"],
    ['<img src=x onerror="alert(1)">'],
    ["<svg/onload=alert(1)>"],
    ['<iframe src="https://evil.example"></iframe>'],
    ['<object data="x.swf"></object><embed src="x.swf">'],
    ['<meta http-equiv="refresh" content="0;url=https://evil.example">'],
    ['<base href="https://evil.example/">'],
    ['<link rel="stylesheet" href="https://evil.example/x.css">'],
    ['<a href="java\nscript:alert(1)">x</a>'],
    ['<a href=" &#106;avascript:alert(1)">x</a>'],
    ['<a href="data:text/html,<script>alert(1)</script>">x</a>'],
    ['<form action="https://evil.example"><input name="password"><button>登录</button></form>'],
  ])("%s loses its active content", (source) => {
    const { html } = cleanMailHtml(`<p>正文</p>${source}`);
    expect(html).toContain("<p>正文</p>");
    expect(html).not.toMatch(/<(?:script|svg|iframe|object|embed|meta|base|link|form|input|button)\b/iu);
    expect(html).not.toMatch(/\son\w+\s*=|srcdoc|evil\.example/iu);
    expect(html).not.toMatch(/href=/iu);
  });

  test("keeps ordinary links and opens them outside", () => {
    expect(cleanMailHtml('<a href="https://ok.example/a?b=1" target="_top">好</a>').html).toBe(
      '<a href="https://ok.example/a?b=1" target="_blank" rel="noopener noreferrer">好</a>',
    );
  });

  test("reports remote images from tags and styles", () => {
    expect(cleanMailHtml('<img src="https://t.example/p.gif">').remoteImages).toBe(true);
    expect(cleanMailHtml('<div style="background:url(https://t.example/p.gif)">x</div>').remoteImages).toBe(true);
    expect(cleanMailHtml('<img src="data:image/png;base64,AA==">').remoteImages).toBe(false);
  });

  test("swaps cid images for the embedded data", () => {
    const { html, remoteImages } = cleanMailHtml('<img src="cid:a%40b"><img src="cid:none">', new Map([["a@b", "data:image/png;base64,AA=="]]));
    expect(html).toBe('<img src="data:image/png;base64,AA=="><img>');
    expect(remoteImages).toBe(false);
  });
});

test("htmlToText drops scripts and styles when the text is Chinese", () => {
  // Bun 1.3 的正则缺陷只在含中文的字符串上出现，这条要一直留着。
  expect(htmlToText("<style>p{color:red}</style><script>alert(1)</script><p>您好&nbsp;&amp;</p><p>再见&#33;</p>")).toBe("您好 &\n再见!");
});

test("snippetOf removes invisible preheader padding", () => {
  expect(snippetOf("您好\u200b\u034f \n\n 报价")).toBe("您好 报价");
});

test("snippetOf drops conditional comments, including ones cut short", () => {
  expect(snippetOf("账号数据 <!--[if !mso]><!--> 内容 <!--[if mso]>x<![endif]-->")).toBe("账号数据 内容");
  expect(snippetOf("账号数据 <!--[if !m")).toBe("账号数据");
});

describe("providers", () => {
  test("detects by domain and leaves company domains to the user", () => {
    expect(detectMailProvider("a@126.com")).toBe("netease");
    expect(detectMailProvider("a@FOXMAIL.com")).toBe("qq");
    expect(detectMailProvider("a@gmail.com")).toBe("gmail");
    expect(detectMailProvider("a@company.cn")).toBeNull();
    expect(detectMailProvider("a")).toBeNull();
    expect(mailHost("netease", "a@126.com")).toBe("imap.126.com");
    expect(mailHost("custom", "a@company.cn")).toBe("");
  });
});

test("server errors become advice the user can act on", () => {
  const auth = toMailError(Object.assign(new Error("x"), { authenticationFailed: true }), "qq", "imap.qq.com");
  expect(auth).toMatchObject({ code: "MAIL_AUTH", status: 422 });
  expect(auth.message).toContain("授权码");
  expect(toMailError(Object.assign(new Error("x"), { code: "ENOTFOUND" }), "custom", "nope.example")).toMatchObject({ code: "MAIL_UNREACHABLE", status: 502 });
  expect(toMailError(auth, "qq", "imap.qq.com")).toBe(auth);
});
