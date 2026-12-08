import { describe, expect, it } from "bun:test";

import { createGoogleOAuthClient } from "../../src/auth/google-oauth.js";
import { createSystemProxy, parseSystemProxy } from "../../src/auth/system-proxy.js";

const enabled = `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
}`;

describe("system proxy", () => {
  it("reads the HTTPS proxy only when it is enabled", () => {
    expect(parseSystemProxy(enabled)).toBe("http://127.0.0.1:1082");
    expect(parseSystemProxy(enabled.replace("HTTPSEnable : 1", "HTTPSEnable : 0"))).toBeUndefined();
    expect(parseSystemProxy("<dictionary> {\n}")).toBeUndefined();
  });

  it("stays out of the way off macOS, with proxy env vars, or when reading fails", async () => {
    const read = async () => enabled;
    expect(await createSystemProxy({ env: {}, platform: "darwin", read })()).toBe("http://127.0.0.1:1082");
    expect(await createSystemProxy({ env: {}, platform: "linux", read })()).toBeUndefined();
    expect(await createSystemProxy({ env: { https_proxy: "http://x:1" }, platform: "darwin", read })()).toBeUndefined();
    const broken = async (): Promise<string> => { throw new Error("no scutil"); };
    expect(await createSystemProxy({ env: {}, platform: "darwin", read: broken })()).toBeUndefined();
  });

  it("re-reads after the cache expires so turning the proxy off takes effect", async () => {
    let time = 0;
    let output = enabled;
    const proxy = createSystemProxy({ env: {}, platform: "darwin", read: async () => output, now: () => time });
    expect(await proxy()).toBe("http://127.0.0.1:1082");
    output = "";
    time = 5_000;
    expect(await proxy()).toBe("http://127.0.0.1:1082");
    time = 10_000;
    expect(await proxy()).toBeUndefined();
  });

  it("sends the Google client's token exchange through the proxy", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        seen.push(request.url);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      },
    });
    try {
      const client = createGoogleOAuthClient("id", "secret", "http://127.0.0.1", async () => `http://127.0.0.1:${server.port}`);
      // 把目标换成 http，假代理才能直接读到请求，而不是 CONNECT 隧道。
      client.transporter.interceptors.request.add({
        resolved: async (config) => {
          config.url = new URL("http://oauth2.example.invalid/token");
          return config;
        },
      });
      await expect(client.getToken({ code: "c", codeVerifier: "v" })).rejects.toThrow();
      expect(seen.map((url) => new URL(url).href)).toEqual(["http://oauth2.example.invalid/token"]);
    } finally {
      server.stop(true);
    }
  });
});
