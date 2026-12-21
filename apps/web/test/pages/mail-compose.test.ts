import { describe, expect, test } from "bun:test";

import type { MailAccountView, MailDetail } from "@you-brain/core/mail/types.js";

import { blankCompose, composeForm, hasOthers, mergeAddresses, packUnsent, parseAddresses, recipientLabel, replyCompose, unpackUnsent, validAddress } from "../../src/pages/mail/compose-logic.js";

const at = (address: string, name = "") => ({ name, address });
const accounts = [{ id: "a", email: "me@163.com" }, { id: "b", email: "Work@corp.cn" }] as MailAccountView[];
const prefix = { reply: "回复：", forward: "转发：" };
const mail = (more: Partial<MailDetail> = {}): MailDetail => ({
  id: 7, accountId: "a", folder: "INBOX", subject: "报价", from: at("zhang@x.cn", "张三"), to: [at("ME@163.com"), at("li@x.cn")], cc: [at("work@corp.cn"), at("wang@x.cn"), at("zhang@x.cn")],
  replyTo: [], date: "2026-12-21T00:00:00Z", snippet: "", seen: true, flagged: false, answered: false, hasAttachments: true, html: null, text: "", remoteImages: false, truncated: false,
  attachments: [{ part: "2", filename: "a.pdf", contentType: "application/pdf", size: 9 }], ...more,
});

describe("parseAddresses", () => {
  test("reads the usual ways of writing a list", () => {
    expect(parseAddresses('张三 <a@x.cn>, b@x.cn；"Li, Si" <c@x.cn>\nd@x.cn、e@x.cn，')).toEqual([at("a@x.cn", "张三"), at("b@x.cn"), at("c@x.cn", "Li, Si"), at("d@x.cn"), at("e@x.cn")]);
    expect(parseAddresses("a@x.cn b@x.cn")).toEqual([at("a@x.cn"), at("b@x.cn")]);
    expect(parseAddresses(" ,; ")).toEqual([]);
  });

  test("never drops or disguises a recipient when separators are missing", () => {
    expect(parseAddresses("Alice <a@x.cn> Bob <b@x.cn>")).toEqual([at("a@x.cn", "Alice"), at("b@x.cn", "Bob")]);
    expect(parseAddresses("a@x.cn <A@x.cn>")).toEqual([at("A@x.cn")]);
    for (const text of ["a@x.cn <b@x.cn>", "a@x.cn 李四 <b@x.cn>"]) {
      const [only, ...rest] = parseAddresses(text);
      expect(rest).toEqual([]);
      expect(validAddress(only!.address)).toBe(false);
    }
    expect(recipientLabel(at("b@x.cn", "a@x.cn"))).toBe("b@x.cn");
    expect(recipientLabel(at("b@x.cn", "李四"))).toBe("李四");
  });

  test("keeps broken input visible instead of dropping it", () => {
    expect(parseAddresses("张三")).toEqual([at("张三")]);
    expect(parseAddresses("张三 <a@x.cn")).toHaveLength(1);
    expect(validAddress("张三")).toBe(false);
    expect(validAddress("a@x")).toBe(false);
    expect(validAddress("a.b+c@mail.x.cn")).toBe(true);
  });

  test("merging ignores repeats in any letter case", () => {
    expect(mergeAddresses([at("a@x.cn")], [at("A@X.cn"), at("b@x.cn")])).toEqual([at("a@x.cn"), at("b@x.cn")]);
  });
});

describe("replyCompose", () => {
  test("replies to the sender, or to the address they asked for", () => {
    expect(replyCompose(mail(), "reply", accounts, prefix)).toMatchObject({ accountId: "a", to: [at("zhang@x.cn", "张三")], cc: [], subject: "回复：报价", source: { id: 7, kind: "reply" }, quote: true, files: [] });
    expect(replyCompose(mail({ replyTo: [at("desk@x.cn")] }), "reply", accounts, prefix).to).toEqual([at("desk@x.cn")]);
  });

  test("reply all leaves out my own mailboxes and repeats", () => {
    const all = replyCompose(mail(), "replyAll", accounts, prefix);
    expect(all.to.map((item) => item.address)).toEqual(["zhang@x.cn", "li@x.cn"]);
    expect(all.cc.map((item) => item.address)).toEqual(["wang@x.cn"]);
  });

  test("replying to my own message continues with its recipients", () => {
    const sent = mail({ from: at("me@163.com"), to: [at("li@x.cn")], cc: [at("wang@x.cn")] });
    expect(replyCompose(sent, "reply", accounts, prefix).to).toEqual([at("li@x.cn")]);
    expect(replyCompose(sent, "replyAll", accounts, prefix)).toMatchObject({ to: [at("li@x.cn")], cc: [at("wang@x.cn")] });
  });

  test("a forward starts without recipients and takes the attachments along", () => {
    expect(replyCompose(mail(), "forward", accounts, prefix)).toMatchObject({ to: [], subject: "转发：报价", source: { id: 7, kind: "forward" }, files: [{ name: "a.pdf", ref: { id: 7, part: "2" } }] });
  });

  test("prefixes do not pile up", () => {
    for (const subject of ["Re: 报价", "回复：报价", "RE：报价", "答复: 报价"]) expect(replyCompose(mail({ subject }), "reply", accounts, prefix).subject).toBe(subject);
    expect(replyCompose(mail({ subject: "Fw: 报价" }), "forward", accounts, prefix).subject).toBe("Fw: 报价");
    expect(replyCompose(mail({ subject: "Re: 报价" }), "forward", accounts, prefix).subject).toBe("转发：Re: 报价");
  });

  test("reply all is offered only when someone else is involved", () => {
    expect(hasOthers(mail(), accounts)).toBe(true);
    expect(hasOthers(mail({ to: [at("me@163.com")], cc: [at("work@corp.cn")] }), accounts)).toBe(false);
  });
});

test("the form separates new files from ones already on the server", () => {
  const file = new File(["x"], "新.txt");
  const form = composeForm({ ...blankCompose("a"), files: [{ key: "1", name: "新.txt", size: 1, file }, { key: "2", name: "a.pdf", size: 9, ref: { id: 7, part: "2" } }] }, "<b>x</b>", "id-1");
  expect(JSON.parse(String(form.get("mail")))).toMatchObject({ sendId: "id-1", html: "<b>x</b>", keep: [{ id: 7, part: "2" }] });
  expect(JSON.parse(String(form.get("mail")))).not.toHaveProperty("files");
  expect(form.getAll("files")).toHaveLength(1);
});

describe("unfinished mail", () => {
  const unfinished = (compose: ReturnType<typeof blankCompose>) => ({ compose, id: "w1", sendId: "s1", sending: true });

  test("comes back with everything but newly picked files", () => {
    const compose = { ...blankCompose("b"), subject: "写到一半", html: "<b>x</b>", to: [at("li@x.cn")], files: [{ key: "1", name: "新.txt", size: 1, file: new File(["x"], "新.txt") }, { key: "2", name: "a.pdf", size: 9, ref: { id: 7, part: "2" } }] };
    expect(unpackUnsent(packUnsent(unfinished(compose)))).toMatchObject({ id: "w1", sendId: "s1", sending: true, lost: 1, compose: { accountId: "b", subject: "写到一半", html: "<b>x</b>", files: [{ name: "a.pdf" }] } });
  });

  test("large pictures are left out and counted, and text too large to keep is refused", () => {
    const packed = packUnsent(unfinished({ ...blankCompose("a"), html: `正文<img src="data:image/png;base64,${"A".repeat(5_000_000)}">` }))!;
    expect(packed.length).toBeLessThan(1000);
    expect(unpackUnsent(packed)).toMatchObject({ lost: 1, compose: { html: "正文" } });
    expect(packUnsent(unfinished({ ...blankCompose("a"), html: "长".repeat(5_000_000) }))).toBeNull();
  });

  test("unreadable data does not break the page", () => {
    for (const text of [null, "", "{", "[]", "null", '{"html":"x"}', '{"compose":{}}']) expect(unpackUnsent(text)).toBeNull();
  });
});
