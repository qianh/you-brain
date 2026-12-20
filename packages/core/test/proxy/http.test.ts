import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import type { HttpDeps } from "../../src/http/deps.js";
import { startDaemonHttp } from "../../src/http/server.js";
import { ProxyService } from "../../src/proxy/service.js";

describe("proxy HTTP routes", () => {
  test("requires auth, validates input, and serves status/overview/rules/subscriptions CRUD", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yb-proxy-http-"));
    const proxy = new ProxyService({
      dataDir: dir,
      legacyDir: join(dir, "no-legacy"),
      fetchFn: async () =>
        new Response("trojan://pw1@198.51.100.77:443?sni=ex.com#Node-1\n", { status: 200 }),
    });
    const server = await startDaemonHttp({
      dataDir: dir,
      deps: { proxy } as unknown as HttpDeps,
    });

    const req = (path: string, method = "GET", body?: unknown, token = server.token) =>
      fetch(server.baseUrl + path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    try {
      // Auth check
      expect((await req("/api/proxy/status", "GET", undefined, "bad-token")).status).toBe(401);
      // Method & input validation
      expect((await req("/api/proxy/status", "POST")).status).toBe(405);
      expect((await req("/api/proxy/mode", "POST", { mode: "invalid" })).status).toBe(400);
      expect((await req("/api/proxy/rules", "POST", { kind: "ip_cidr", value: "", outbound: "direct" })).status).toBe(400);

      // Status & overview
      const stRes = await req("/api/proxy/status");
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as { mode: string; subscriptionCount: number };
      expect(st.subscriptionCount).toBe(0);

      // Add & sync subscription
      const addSubRes = await req("/api/proxy/subscriptions", "POST", {
        url: "https://sub.example.com/s",
        name: "TestSub",
      });
      expect(addSubRes.status).toBe(200);
      const ov1 = (await addSubRes.json()) as { subscriptions: Array<{ id: string; name: string }> };
      expect(ov1.subscriptions.length).toBe(1);
      const subId = ov1.subscriptions[0]!.id;

      const syncRes = await req("/api/proxy/subscriptions/sync", "POST", {});
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { okSubs: number; totalNodes: number };
      expect(syncJson.okSubs).toBe(1);
      expect(syncJson.totalNodes).toBe(1);

      // Add & remove rule
      const addRuleRes = await req("/api/proxy/rules", "POST", {
        kind: "ip_cidr",
        value: "203.0.113.88/32",
        outbound: "direct",
        note: "test-direct",
      });
      expect(addRuleRes.status).toBe(200);
      const ov2 = (await addRuleRes.json()) as { rules: Array<{ id: string; value: string }> };
      expect(ov2.rules.length).toBe(1);

      const delRuleRes = await req(`/api/proxy/rules/${encodeURIComponent(ov2.rules[0]!.id)}`, "DELETE");
      expect(delRuleRes.status).toBe(200);
      const ov3 = (await delRuleRes.json()) as { rules: unknown[] };
      expect(ov3.rules.length).toBe(0);

      // Delete subscription
      const delSubRes = await req(`/api/proxy/subscriptions/${encodeURIComponent(subId)}`, "DELETE");
      expect(delSubRes.status).toBe(200);
    } finally {
      await proxy.close();
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
