import { MissionMcp, type Server } from "../../src/harness/mcp.js";
import { reply } from "./mcp-fixture.js";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "bun:test";

test("MCP stdio、HTTP、SSE 服务分页、工具和资源，取消及配置变更保护", async () => {
  const controllers = new Set<any>();
  let sse: any;
  let actionCount = 0, redirected = 0, repeated = false, drifted = false, lost = false;
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (path === "/redirect") return Response.redirect("http://127.0.0.1:" + api.port + "/forward", 307);
      if (path === "/forward") {
        redirected++;
        return new Response("wrong", { status: 400 });
      }
      if (path === "/sse" && req.method === "GET") {
        return new Response(
          new ReadableStream({
            start(c) {
              controllers.add(c);
              sse = c;
              c.enqueue(new TextEncoder().encode("event: endpoint\ndata: /message?sessionId=test\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const m = await req.json() as any;
      if (m.id === undefined) return new Response(null, { status: 202 });
      if (m.method === "tools/call") {
        actionCount++;
        if (lost) return new Response(null, { status: 500 });
      }
      const out: { result: Record<string, any> } = reply(m);
      if (m.method === "tools/list" && repeated) out.result.nextCursor = "first";
      if (m.method === "tools/list" && drifted) out.result.tools[0].description = "changed";
      if (path === "/message") {
        sse.enqueue(new TextEncoder().encode("event: message\ndata: " + JSON.stringify(out) + "\n\n"));
        return new Response(null, { status: 202 });
      }
      return Response.json(out);
    },
  });
  const host = new MissionMcp();
  const s = new AbortController().signal;
  const addr = "http://127.0.0.1:" + api.port;
  const stdio: Server = {
    id: "fixture",
    transport: "stdio",
    address: realpathSync(process.execPath),
    args: [import.meta.dir + "/mcp-fixture.ts"],
  };
  const http: Server = { id: "test", transport: "http", address: addr + "/mcp", args: [] };
  try {
    for (const server of [stdio, http, { ...http, transport: "sse", address: addr + "/sse" }] as Server[]) {
      const items = await host.list(server, s);
      assert.equal(items.length, 4);
      const echo = items[1]!, resource = items[2]!, template = items[3]!;
      assert.equal(echo.name, "echo");
      const run = (q: string) => host.call(server, echo.name, { q }, echo.digest, s);
      assert.deepEqual(await run("works"), { ok: true, output: "works" });
      assert.deepEqual(await host.call(server, resource.name, {}, resource.digest, s), {
        ok: true,
        output: "read mem://fixture",
      });
      assert.deepEqual(await host.call(server, template.name, { key: "paper" }, template.digest, s), {
        ok: true,
        output: "read mem://words/paper",
      });
      assert.equal((await host.call(server, echo.name, {}, echo.digest, s)).ok, false);
      assert.equal((await host.call(server, echo.name, { q: "no" }, "bad", s)).ok, false);
      if (server.transport === "stdio") {
        assert.deepEqual(JSON.parse((await run("env")).output), { cwd: true, didNotInherit: true, userBlank: true });
        const ctl = new AbortController();
        const t = Date.now();
        const waiting = host.call(server, echo.name, { q: "wait" }, echo.digest, ctl.signal);
        setTimeout(() => ctl.abort(), 350);
        await assert.rejects(waiting, { name: "AbortError" });
        assert.ok(Date.now() - t < 2000);
      }
    }
    assert.equal(actionCount, 2);
    const echo = (await host.list(http, s))[1]!;
    drifted = true;
    assert.equal((await host.call(http, echo.name, { q: "go" }, echo.digest, s)).ok, false);
    assert.equal(actionCount, 2);
    drifted = false;
    repeated = true;
    await assert.rejects(host.list(http, s), /分页/);
    repeated = false;
    lost = true;
    assert.match((await host.call(http, echo.name, { q: "go" }, echo.digest, s)).output, /未知/);
    assert.equal(actionCount, 3);
    await assert.rejects(host.list({ ...http, address: addr + "/redirect" }, s));
    assert.equal(redirected, 0);
    await assert.rejects(host.list({ ...http, address: "http://example.invalid" }, s), /HTTPS/);
    host.stop();
    await assert.rejects(host.list(http, s), { name: "AbortError" });
  } finally {
    host.stop();
    for (const c of controllers) {
      try {
        c.close();
      } catch {}
    }
    api.stop(true);
  }
}, 35000);
