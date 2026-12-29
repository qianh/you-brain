import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeyPair, signTunnelTranscript, type CmdFrame } from "@you-brain/protocol";

import { PeerPins, TunnelClient, TunnelHost, type TunnelHostOptions } from "../../src/dispatch/tunnel.js";
import { MailError } from "../../src/mail/errors.js";
import { handlePhoneMail, phoneMailLink, phoneReplyHtml, type PhoneMailPort } from "../../src/mail/phone.js";
import type { MailComposeInput, MailDetail, MailFlagInput } from "../../src/mail/types.js";

const ACCOUNT = "3f1c2a4e-8b7d-4c6a-9e5f-1a2b3c4d5e6f";
const SEND_ID = "0b6f4c1e-2d3a-4f5b-8c7d-9e0f1a2b3c4d";

function detail(id: number): MailDetail {
  return {
    id,
    accountId: ACCOUNT,
    folder: "INBOX",
    subject: "报价确认",
    from: { name: "张三", address: "zhang@example.com" },
    to: [{ name: "", address: "me@example.com" }],
    date: "2026-12-24T01:00:00.000Z",
    snippet: "请确认",
    seen: false,
    flagged: false,
    answered: false,
    hasAttachments: false,
    cc: [],
    replyTo: [],
    html: null,
    text: "请确认报价",
    remoteImages: false,
    truncated: false,
    attachments: [],
  };
}

class FakeMail {
  sent: MailComposeInput[] = [];
  flags: MailFlagInput[] = [];
  port: PhoneMailPort = {
    overview: () => ({ accounts: [] }),
    messages: (query) => ({ messages: [], cursor: query.cursor ?? null, olderOnServer: false }),
    message: async (id) => {
      if (id === 404) throw new MailError("NOT_FOUND", "邮件不存在，可能已被删除或移走");
      return detail(id);
    },
    search: async (q) => ({ messages: [{ ...detail(1), subject: q }], failed: [] }),
    setFlags: async (input) => void this.flags.push(input),
    sync: async () => ({ accounts: [] }),
    send: async (input) => {
      this.sent.push(input);
      return { rejected: [] };
    },
  };
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("手机看邮箱的接口", () => {
  it("列表、读信、搜索、标记都转给邮箱服务", async () => {
    const mail = new FakeMail();
    const list = await handlePhoneMail(mail.port, "GET", `/mailbox/messages?accountId=${ACCOUNT}&cursor=c1&limit=20`, new Uint8Array());
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ messages: [], cursor: "c1", olderOnServer: false });
    expect(((await (await handlePhoneMail(mail.port, "GET", "/mailbox/message?id=7", new Uint8Array())).json()) as MailDetail).id).toBe(7);
    const found = (await (await handlePhoneMail(mail.port, "GET", "/mailbox/search?q=%E6%8A%A5%E4%BB%B7", new Uint8Array())).json()) as {
      messages: MailDetail[];
    };
    expect(found.messages[0]?.subject).toBe("报价");
    expect((await handlePhoneMail(mail.port, "POST", "/mailbox/flags", encode({ ids: [7], seen: true }))).status).toBe(200);
    expect(mail.flags).toEqual([{ ids: [7], seen: true }]);
  });

  it("回复用原邮件的邮箱发出，正文转成 HTML 并引用原文，不带附件", async () => {
    const mail = new FakeMail();
    const response = await handlePhoneMail(
      mail.port,
      "POST",
      "/mailbox/reply",
      encode({ sendId: SEND_ID, id: 7, to: [{ name: "张三", address: "zhang@example.com" }], cc: [], subject: "Re: 报价确认", text: "好的\n\n<b>周五</b>前给你" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rejected: [] });
    expect(mail.sent).toEqual([
      {
        sendId: SEND_ID,
        accountId: ACCOUNT,
        to: [{ name: "张三", address: "zhang@example.com" }],
        cc: [],
        bcc: [],
        subject: "Re: 报价确认",
        html: "<div>好的</div><div><br></div><div>&lt;b&gt;周五&lt;/b&gt;前给你</div>",
        source: { id: 7, kind: "reply" },
        quote: true,
        draftId: null,
        keep: [],
      },
    ]);
  });

  it("不开放的接口、错的方法和不合法的输入都拒绝", async () => {
    const mail = new FakeMail();
    const call = (method: string, path: string, body: unknown = undefined) =>
      handlePhoneMail(mail.port, method, path, body === undefined ? new Uint8Array() : encode(body));
    expect((await call("POST", "/mailbox/accounts", { email: "a@b.cn", password: "x" })).status).toBe(404);
    expect((await call("GET", "/mailbox/send")).status).toBe(404);
    expect((await call("POST", "/mailbox/messages")).status).toBe(405);
    expect((await call("GET", "/mailbox/reply")).status).toBe(405);
    expect((await call("GET", "/mailbox/message?id=abc")).status).toBe(400);
    expect((await call("POST", "/mailbox/reply", { sendId: SEND_ID, id: 7, to: [], cc: [], subject: "", text: "" })).status).toBe(400);
    expect((await call("POST", "/mailbox/reply", { sendId: SEND_ID, id: 7, to: [{ name: "", address: "x@y.cn" }], cc: [], subject: "", text: "", keep: [] })).status).toBe(400);
    const missing = await call("POST", "/mailbox/reply", { sendId: SEND_ID, id: 404, to: [{ name: "", address: "x@y.cn" }], cc: [], subject: "", text: "hi" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "NOT_FOUND", message: "邮件不存在，可能已被删除或移走" } });
    expect(mail.sent).toEqual([]);
  });

  it("推送链接和正文转换", () => {
    expect(phoneMailLink(42)).toBe("ubrain://mail/42");
    expect(phoneReplyHtml("a\r\nb & \"c\"")).toBe("<div>a</div><div>b &amp; &quot;c&quot;</div>");
  });
});

describe("隧道 device 通道里的邮箱请求", () => {
  const PHONE = "android-1";
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ub-phone-mail-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function pair(phoneMail?: TunnelHostOptions["phoneMail"], view = true, phoneCommunity?: TunnelHostOptions["phoneCommunity"]) {
    const key = generateKeyPair();
    let client!: TunnelClient;
    const host = new TunnelHost({
      deviceId: "vps",
      authorize: async () => ({ ok: true, sender: { deviceId: PHONE, name: "手机", publicKey: "k" } }),
      signTranscript: async (text) => signTunnelTranscript(key.privateKey, text),
      localUrl: async () => "http://127.0.0.1:1/",
      pairCredential: async () => null,
      ...(phoneMail ? { phoneMail } : {}),
      ...(phoneCommunity ? { phoneCommunity } : {}),
      permits: async () => ({ view, browse: !view }),
      send: async (_to, sid, frame) => void queueMicrotask(() => client.onFrame("vps", sid, frame)),
    });
    client = new TunnelClient({
      deviceId: PHONE,
      dispatch: async (to, kind, args) =>
        host.open({ t: "cmd", cmdId: "c", from: PHONE, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
      send: async (_to, sid, frame) => void queueMicrotask(() => host.onFrame(PHONE, sid, frame)),
      peerKey: () => key.publicKey,
      pins: new PeerPins(dir),
    });
    return { host, client, session: await client.session("vps") };
  }

  for (const view of [true, false]) {
    it(view ? "社区与邮箱分开路由" : "关闭远程查看后拒绝社区请求", async () => {
      const { host, client, session } = await pair(undefined, view, async (sender, method, path, body) =>
        Response.json({ from: sender.deviceId, method, path, query: JSON.parse(Buffer.from(body).toString()) }));
      try {
        const query = { view: "latest", unread: false };
        const request = session.fetch("/community/page", { method: "POST", headers: [], body: encode(query), target: "device" });
        if (view) expect(await (await request).json()).toEqual({ from: PHONE, method: "POST", path: "/community/page", query });
        else await expect(request).rejects.toThrow();
      } finally {
        client.closeAll();
        host.closeAll();
      }
    });
  }

  it("带请求体的 POST 原样交给 phoneMail，并带上发送方", async () => {
    const seen: Array<{ from: string; method: string; path: string; body: string }> = [];
    const { host, client, session } = await pair(async (sender, method, path, body) => {
      seen.push({ from: sender.deviceId, method, path, body: Buffer.from(body).toString("utf8") });
      return Response.json({ ok: true });
    });
    try {
      const response = await session.fetch("/mailbox/flags", { method: "POST", headers: [], body: encode({ ids: [1], seen: true }), target: "device" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect((await session.fetch("/mailbox/overview", { method: "GET", headers: [], target: "device" })).status).toBe(200);
      expect(seen).toEqual([
        { from: PHONE, method: "POST", path: "/mailbox/flags", body: '{"ids":[1],"seen":true}' },
        { from: PHONE, method: "GET", path: "/mailbox/overview", body: "" },
      ]);
      await expect(session.fetch("/mailbox/overview", { method: "DELETE", headers: [], target: "device" })).rejects.toThrow();
    } finally {
      client.closeAll();
      host.closeAll();
    }
  });

  it("会话没放行远程查看时，请求体还没收就拒绝", async () => {
    let called = false;
    const { host, client, session } = await pair(async () => {
      called = true;
      return Response.json({ ok: true });
    }, false);
    try {
      await expect(session.fetch("/mailbox/flags", { method: "POST", headers: [], body: encode({ ids: [1], seen: true }), target: "device" })).rejects.toThrow();
      expect(called).toBe(false);
    } finally {
      client.closeAll();
      host.closeAll();
    }
  });

  it("对端没提供 phoneMail 时拒绝", async () => {
    const { host, client, session } = await pair();
    try {
      await expect(session.fetch("/mailbox/overview", { method: "GET", headers: [], target: "device" })).rejects.toThrow();
    } finally {
      client.closeAll();
      host.closeAll();
    }
  });
});
