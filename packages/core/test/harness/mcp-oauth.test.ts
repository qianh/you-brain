import { expect, test } from "bun:test";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { MemoryKeychain } from "../../src/auth/secret-store.js";
import { McpOAuth } from "../../src/harness/mcp-oauth.js";
import { ServerSchema } from "../../src/harness/types.js";

function fixture(beforeSave?: () => Promise<void>) {
  const credentials = new MemoryKeychain();
  let now = Date.now(), owner = "first", requests = 0, login = 0, wrong = false;
  const issuer = "https://login.example.invalid";
  const resource = "https://demo.invalid/mcp";
  const server = ServerSchema.parse({ id: "local", transport: "http", address: resource, args: [], oauth: { issuer } });
  const fetchFixture: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (init?.redirect !== "error" || init?.credentials !== "omit") throw Error("unguarded request");
    if (url.origin === new URL(resource).origin && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource, authorization_servers: [issuer] });
    }
    if (url.origin !== issuer) throw Error("not authorized");
    if (url.pathname.startsWith("/.well-known/")) return Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", registration_endpoint: issuer + "/register",
      response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.pathname === "/register") {
      const body = JSON.parse(String(init?.body));
      return Response.json({ ...body, client_id: "demo" }, { status: 201 });
    }
    if (url.pathname !== "/token") throw Error("not found");
    const body = new URLSearchParams(String(init?.body));
    if (body.get("grant_type") === "authorization_code" && !body.get("code_verifier")) throw Error("missing verifier");
    requests++;
    return Response.json({ access_token: crypto.randomUUID(), token_type: "Bearer", expires_in: 60, refresh_token: crypto.randomUUID() });
  };
  const openUrl = async (raw: string) => {
    const url = new URL(raw);
    login++;
    const cb = new URL(url.searchParams.get("redirect_uri")!);
    if (cb.hostname !== "127.0.0.1") throw Error("Unexpected host");
    const valid = url.origin === issuer && url.pathname === "/authorize" && url.searchParams.get("code_challenge_method") === "S256";
    cb.searchParams.set("state", valid && !wrong ? url.searchParams.get("state")! : "mismatch");
    cb.searchParams.set("code", crypto.randomUUID());
    const r = await fetch(cb, { headers: { connection: "close" } });
    await r.text();
  };
  const auth = new McpOAuth(key => {
    const entry = credentials.store("test", key);
    return { get: () => entry.get(), delete: () => entry.delete(),
      set: async value => { await beforeSave?.(); await entry.set(value); } };
  }, () => owner, { openUrl, fetch: fetchFixture, now: () => now });
  return { auth, server, advance() { now += 55000; }, change() { owner = "second"; }, wrong() { wrong = true; },
    counts: () => [requests, login] };
}

test("OAuth 实际本机回调和模拟服务，动态注册、刷新合并、重新登录、账号隔离和退出", async () => {
  const h = fixture();
  const s = AbortSignal.timeout(8000);
  try {
    await expect(h.auth.token("first", h.server, s)).rejects.toThrow("登录");
    await h.auth.login("first", h.server, s);
    const first = await h.auth.token("first", h.server, s);
    expect(!!first?.bearer).toBe(true);
    h.advance();
    const [second, duplicate] = await Promise.all([h.auth.token("first", h.server, s), h.auth.token("first", h.server, s)]);
    expect(first?.binding === second?.binding && first?.bearer !== second?.bearer && duplicate?.bearer === second?.bearer).toBe(true);
    expect(h.counts()).toEqual([2, 1]);
    await h.auth.login("first", h.server, s);
    expect((await h.auth.token("first", h.server, s))?.binding === first?.binding).toBe(false);
    await h.auth.logout("first", h.server);
    await expect(h.auth.token("first", h.server, s)).rejects.toThrow("登录");
    h.change();
    await expect(h.auth.token("first", h.server, s)).rejects.toThrow("登录");
    await expect(h.auth.token("second", h.server, s)).rejects.toThrow("登录");
  } finally { h.auth.stop(); }
}, 10000);
test("退出使持有凭据的调用失效，等到在途刷新写入结束后再删除", async () => {
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let block = false;
  const h = fixture(async () => { if (block) { writing.resolve(); await release.promise; } });
  const s = AbortSignal.timeout(8000);
  try {
    await h.auth.login("first", h.server, s);
    const access = h.auth.access("first", h.server, s);
    h.advance();
    block = true;
    const refresh = h.auth.token("first", h.server, s).then(() => true, () => false);
    await writing.promise;
    const loggedOut = h.auth.logout("first", h.server);
    expect(access.aborted).toBe(true);
    release.resolve();
    await loggedOut;
    expect(await refresh).toBe(false);
    await expect(h.auth.token("first", h.server, s)).rejects.toThrow("登录");
  } finally { release.resolve(); h.auth.stop(); }
}, 10000);

test("OAuth 不使用未批准的登录来源，错误状态码不换取凭据", async () => {
  const h = fixture();
  const s = AbortSignal.timeout(8000);
  try {
    const denied = { ...h.server, oauth: {} };
    await expect(h.auth.login("first", denied, s)).rejects.toThrow("未完成");
    expect(h.counts()).toEqual([0, 0]);
    h.wrong();
    await expect(h.auth.login("first", h.server, s)).rejects.toThrow("未完成");
    expect(h.counts()).toEqual([0, 1]);
    await expect(h.auth.token("first", h.server, s)).rejects.toThrow("登录");
  } finally { h.auth.stop(); }
}, 10000);
