import { describe, expect, test } from "bun:test";

import type { MailAccountView, MailSummary } from "@you-brain/core/mail/types.js";

import { addressLine, fileSize, keepOpened, mailDocument, mailHref, parseCollapsed, parseMailPlace, troubledAccount } from "../../src/pages/mail/logic.js";

const mail = (id: number, hour: number): MailSummary => ({ id, date: new Date(Date.UTC(2026, 0, 1, hour)).toISOString() }) as MailSummary;
const ids = (items: MailSummary[]): number[] => items.map((item) => item.id);

describe("mail address", () => {
  test("round-trips folders with separators and Chinese names", () => {
    const place = { accountId: "a-1", folder: "其他文件夹/项目 & 合同", id: 42 };
    expect(parseMailPlace(mailHref(place))).toEqual(place);
    expect(mailHref({})).toBe("/mail");
  });

  test("ignores a folder without an account and a bad id", () => {
    expect(parseMailPlace("/mail?folder=Sent&id=-3")).toEqual({ accountId: null, folder: null, id: null });
  });
});

describe("keepOpened", () => {
  test("puts the open message back in date order when the filter drops it", () => {
    expect(ids(keepOpened([mail(4, 4), mail(2, 2)], [mail(4, 4), mail(3, 3), mail(2, 2)], 3))).toEqual([4, 3, 2]);
    expect(ids(keepOpened([mail(4, 4)], [mail(4, 4), mail(1, 1)], 1))).toEqual([4, 1]);
  });

  test("does not duplicate or invent messages", () => {
    expect(ids(keepOpened([mail(3, 3)], [mail(3, 3)], 3))).toEqual([3]);
    expect(ids(keepOpened([mail(3, 3)], [], 9))).toEqual([3]);
    expect(ids(keepOpened([mail(3, 3)], [mail(1, 1)], null))).toEqual([3]);
  });
});

describe("mailDocument", () => {
  test("puts the policy before any mail content and blocks remote images by default", () => {
    const html = mailDocument("<style>@import url(https://t.example)</style><p>您好</p>", false);
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("t.example"));
    expect(html).toContain("default-src 'none'; img-src data:; ");
    expect(html).not.toMatch(/script-src|allow-scripts/u);
  });

  test("loosens only images when asked", () => {
    const html = mailDocument("<p></p>", true);
    expect(html).toContain("default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'");
  });
});

test("a login problem is reported before a network problem", () => {
  const accounts = [{ id: "a", state: "error" }, { id: "b", state: "auth" }, { id: "c", state: "ok" }] as MailAccountView[];
  expect(troubledAccount(accounts, null)?.id).toBe("b");
  expect(troubledAccount(accounts, "a")?.id).toBe("a");
  expect(troubledAccount(accounts, "c")).toBeNull();
});

test("a damaged collapsed preference expands everything", () => {
  expect(parseCollapsed('["a","b",3]')).toEqual(["a", "b"]);
  for (const stored of [null, "", "{", '{"a":1}']) expect(parseCollapsed(stored)).toEqual([]);
});

test("formats addresses and sizes", () => {
  expect(addressLine([{ name: "张三", address: "z@x.cn" }, { name: "", address: "a@x.cn" }])).toBe("张三 <z@x.cn>、a@x.cn");
  expect([fileSize(12), fileSize(359_343), fileSize(3_500_000)]).toEqual(["12 B", "351 KB", "3.3 MB"]);
});
