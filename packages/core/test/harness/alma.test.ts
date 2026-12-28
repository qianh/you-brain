import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeyPair, signTunnelTranscript, type CmdFrame } from "@you-brain/protocol";

import { PeerPins, TunnelClient, TunnelHost, type TunnelHostOptions } from "../../src/dispatch/tunnel.js";
import { createAlmaModels } from "../../src/harness/alma-models.js";
import type { MissionPorts } from "../../src/harness/types.js";

describe("Alma 手机通道", () => {
  const PHONE = "android-1";
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ub-phone-alma-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function pair(phoneAlma?: TunnelHostOptions["phoneAlma"], view = true) {
    const key = generateKeyPair();
    let client!: TunnelClient;
    const host = new TunnelHost({
      deviceId: "vps",
      authorize: async () => ({ ok: true, sender: { deviceId: PHONE, name: "手机", publicKey: "k" } }),
      signTranscript: async (text) => signTunnelTranscript(key.privateKey, text),
      localUrl: async () => "http://127.0.0.1:1/",
      pairCredential: async () => null,
      ...(phoneAlma ? { phoneAlma } : {}),
      permits: async () => ({ view, browse: !view }),
      send: async (_to, sid, frame) => void queueMicrotask(() => client.onFrame("vps", sid, frame)),
    });
    client = new TunnelClient({
      deviceId: PHONE,
      dispatch: async (to, kind, args) =>
        host.open({ t: "cmd", cmdId: "c", from: PHONE, to, cmd: { kind, args }, ts: 0, nonce: "n", sig: "s" } as CmdFrame),
      send: async (_to, sid, frame) => void queueMicrotask(() => host.onFrame(PHONE, sid, frame)),
      peerKey: () => key.publicKey,
      pins: new PeerPins(join(dir,crypto.randomUUID())),
    });
    return { host, client, session: await client.session("vps") };
  }

  it("隔离 HTTP、WebSocket，撤回授权后拒绝后续操作并断开活动终端", async () => {
    const server = Bun.serve({
      hostname:"127.0.0.1",port:0,
      async fetch(req,srv) {
        if (srv.upgrade(req)) return;
        return Response.json({path:new URL(req.url).pathname, method:req.method, text:await req.text(),
          auth:req.headers.has("authorization"), key:req.headers.get("x-alma-idempotency-key")});
      },
      websocket:{message(ws,msg){ws.send(msg);}},
    });
    let allowed = true;
    const {host,client,session} = await pair(async sender => {
      expect(sender.deviceId).toBe(PHONE);
      return {origin:server.url.origin,authorized:() => allowed};
    });
    try {
      const r = await session.fetch("/api/check", {target:"alma",method:"PUT",
        headers:[["authorization","discard"],["x-alma-idempotency-key","once"]],
        body:new TextEncoder().encode("test")});
      expect(await r.json()).toEqual({path:"/api/check",method:"PUT",text:"test",auth:false,key:"once"});
      for (const path of ["/other","/api/../other","//other","/ws/%2e%2e/other"]) {
        await expect(session.fetch(path,{target:"alma",method:"GET",headers:[]})).rejects.toThrow();
      }
      const sock = session.socket("/ws/herdr", [], "alma");
      const closed = new Promise<void>(resolve => sock.addEventListener("close", () => resolve()));
      const value = await new Promise<string>((resolve,reject) => {
        sock.addEventListener("message", (e:{data:string}) => resolve(e.data));
        sock.addEventListener("open", () => sock.send("terminal"));
        sock.addEventListener("error", () => reject(Error("socket error")));
      });
      expect(value).toBe("terminal");
      allowed = false;
      sock.send("must not arrive");
      await closed;
      await expect(session.fetch("/api/check",{target:"alma",method:"GET",headers:[]})).rejects.toThrow();
    } finally { client.closeAll(); host.closeAll(); await server.stop(true); }
  });
  it("拒绝已下线的终端目标，不能回落到 T3 或 Alma", async () => {
    const { host, client, session } = await pair();
    try {
      // An older client can still send this wire value.
      const target = "tty7" as never;
      await expect(session.fetch("/api/deck/tty7/sessions", { target, method: "GET", headers: [] }))
        .rejects.toThrow("不支持的隧道目标");
      const socket = session.socket("/api/deck/tty7/terminal", [], target);
      const result = await new Promise<string>((resolve) => {
        socket.addEventListener("open", () => resolve("opened"));
        socket.addEventListener("error", () => resolve("rejected"));
        socket.addEventListener("close", () => resolve("rejected"));
      });
      expect(result).toBe("rejected");
    } finally {
      client.closeAll();
      host.closeAll();
    }
  });

  it("拒绝无远程查看许可、非回环地址及缺失的 Alma 路由", async () => {
    for (const fixture of [
      await pair(), await pair(async () => ({origin:"http://127.0.0.1:2",authorized:()=>true}),false),
      await pair(async () => ({origin:"https://example.invalid",authorized:()=>true})),
    ]) {
      try { await expect(fixture.session.fetch("/api/check",{target:"alma",method:"GET",headers:[]})).rejects.toThrow(); }
      finally { fixture.client.closeAll(); fixture.host.closeAll(); }
    }
  });
});

it("Alma 模型桥保留设备选择、图片与流式文本，不向禁用模型发请求", async () => {
  let enabled = true;
  let owner = true;
  let registered: {baseURL:string;apiKey:string;models:string[];type:string} | undefined;
  const fake = Bun.serve({hostname:"127.0.0.1",port:0, async fetch(req) {
    if (req.method === "POST") registered = await req.json() as typeof registered;
    return Response.json([]);
  }});
  const bridge = createAlmaModels({
    providers:()=>[{id:"cli",name:"Demo",provider:"codex-cli",models:["m","secret-model"],hidden:["secret-model"],enabled}],
    backend:async (model,choice) => {
      expect(model).toBe("m"); expect(choice?.profile).toBe("cli");
      return {complete:async input => {expect(input.images?.length).toBe(1);return "demo";}};
    },
  } as MissionPorts, () => owner)!;
  try {
    await bridge.sync(fake.url.origin);
    expect(registered?.type).toBe("custom");
    expect(registered?.models).toEqual(["m"]);
    const call = (auth:boolean) => fetch(registered!.baseURL+"/chat/completions",{
      method:"POST",headers:auth ? {authorization:"Bearer "+registered!.apiKey} : {},
      body:JSON.stringify({model:"m",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,AQ=="}}]}],stream:true}),
    });
    expect((await call(false)).status).toBe(401);
    const reply=await (await call(true)).text();
    expect(reply).toContain("demo");
    expect(reply).toContain("[DONE]");
    enabled=false;
    expect((await call(true)).status).toBe(404);
    owner=false;
    expect((await call(true)).status).toBe(401);
  } finally { bridge.stop(); await fake.stop(true); }
});
