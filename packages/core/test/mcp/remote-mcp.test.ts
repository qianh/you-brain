import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";

import { GrokBotTaskManager } from "../../src/deck/grok-bot-tasks.js";
import { RemoteOAuthService } from "../../src/mcp/remote-oauth.js";
import { startRemoteMcpServer } from "../../src/mcp/remote-server.js";
import { RemoteTaskQueue } from "../../src/mcp/remote-tasks.js";
import { RemoteWebhookDispatcher, validateWebhookUrl } from "../../src/mcp/remote-webhook.js";
import type { McpServices } from "../../src/mcp/server.js";

function stubServices(): McpServices {
  return {
    searchSessions: async () => ({
      query: "",
      indexStatus: "fresh",
      searchMode: "keyword",
      results: [],
      warnings: [],
    }),
    getSession: async ({ source, conversationId }) => ({
      source,
      conversationId,
      content: "原文",
      updatedAt: "2026-12-16T00:00:00.000Z",
    }),
    getPortrait: async ({ variant }) => ({
      variant: variant ?? "full",
      portrait: "测试数字分身口径",
      warnings: [],
    }),
    hubStatus: async () => ({ ok: true }),
    uploadSessions: async () => ({ dryRun: true, scanned: 0, uploaded: 0, skipped: 0, errors: [], warnings: [] }),
    getToday: async () => ({ date: "2026-12-16", sessions: [], reminders: [] }) as never,
    getTopics: async () => ({ topics: [] }) as never,
    getTopic: async () => ({ topic: { id: "t1", name: "测试话题" }, conclusions: [], todos: [], sessions: [] }) as never,
    updateTopic: async () => ({ ok: true }) as never,
    getReminders: async () => ({ reminders: [] }) as never,
    addPortraitCorrection: async () => ({ ok: true }) as never,
    getPortraitCorrections: async () => ({ corrections: [] }),
    notionSearch: async () => ({ pages: [], syncedAt: null }) as never,
    notionPage: async () => null as never,
    searchMemory: async () => [],
  };
}

async function rpc(baseUrl: string, token: string, payload: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(payload),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe("P2 VPS Remote MCP (OAuth 2.1 + Streamable HTTP + Task Queue)", () => {
  it("completes full OAuth 2.1 PKCE S256 flow, enforces redirect allowlist & scope isolation, and runs task lifecycle over /mcp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "remote-mcp-"));
    let clock = Date.parse("2026-12-16T06:00:00.000Z");
    const oauth = new RemoteOAuthService({
      dataDir: dir,
      publicOrigin: "https://mcp.example.com",
      allowWrite: false,
      now: () => clock,
    });
    const tasks = new RemoteTaskQueue({ dataDir: dir, now: () => clock });
    const server = startRemoteMcpServer({
      dataDir: dir,
      publicOrigin: "https://mcp.example.com",
      port: 0,
      services: stubServices(),
      tasks,
      oauth,
    });

    try {
      // 1. Discovery metadata & 401 WWW-Authenticate
      const prm = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource`).then((r) => r.json()) as Record<string, unknown>;
      expect(prm.resource).toBe("https://mcp.example.com/mcp");
      expect(prm.scopes_supported).toEqual(["brain:read", "tasks:worker"]);

      const unauth = await fetch(`${server.baseUrl}/mcp`, { method: "POST" });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain(
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      );

      // 2. Dynamic registration enforces exact redirect_uri allowlist (blocks arbitrary subdomains & non-callback cursor paths)
      for (const badUri of [
        "https://evil.grok.com/cb",
        "https://www.cursor.com/other",
        "https://evil.cursor.com/agents/mcp/oauth/callback",
        "https://cursor.com.evil.com/agents/mcp/oauth/callback",
      ]) {
        const badReg = await fetch(`${server.baseUrl}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "Evil", redirect_uris: [badUri] }),
        });
        expect(badReg.status).toBe(400);
      }

      const goodReg = await fetch(`${server.baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Grok Bot",
          redirect_uris: ["https://grok.com/oauth/cb", "https://www.cursor.com/agents/mcp/oauth/callback"],
        }),
      });
      expect(goodReg.status).toBe(201);
      const client = (await goodReg.json()) as { client_id: string };

      // 3. Approval code + PKCE S256 consent flow (using Cursor exact callback URI + 200 meta-refresh bridge)
      const cursorCallback = "https://www.cursor.com/agents/mcp/oauth/callback";
      const verifier = "pkce_verifier_secret_value_0123456789abcdefghijklmnopqrstuvwxyz";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const authParams = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: cursorCallback,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "brain:read tasks:worker brain:write", // brain:write must be stripped when allowWrite=false
        state: "st-42",
      });
      const consentRes = await fetch(`${server.baseUrl}/oauth/authorize?${authParams.toString()}`);
      expect(consentRes.status).toBe(200);
      // 授权表单页保留最严 form-action 'self' 防注入
      const csp = consentRes.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("form-action 'self'");
      const html = await consentRes.text();
      expect(html).toContain(cursorCallback);
      const csrfMatch = /name="csrf" value="([a-f0-9]+)"/.exec(html);
      expect(csrfMatch).not.toBeNull();
      const csrf = csrfMatch![1]!;

      const approval = await oauth.createApprovalCode();
      const form = new URLSearchParams({
        csrf,
        client_id: client.client_id,
        redirect_uri: cursorCallback,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "brain:read tasks:worker brain:write",
        state: "st-42",
        decision: "approve",
        approval_code: approval.code,
      });
      const approved = await fetch(`${server.baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        redirect: "manual",
      });
      expect(approved.status).toBe(200);
      const bridgeCsp = approved.headers.get("content-security-policy") ?? "";
      expect(bridgeCsp).not.toContain("form-action");
      const bridgeHtml = await approved.text();
      const refreshMatch = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(bridgeHtml);
      expect(refreshMatch).not.toBeNull();
      const location = new URL(refreshMatch![1]!.replaceAll("&amp;", "&"));
      expect(`${location.origin}${location.pathname}`).toBe(cursorCallback);
      expect(location.searchParams.get("state")).toBe("st-42");
      const authCode = location.searchParams.get("code")!;
      expect(authCode.startsWith("ubac_")).toBe(true);

      // 4. Token exchange rejects bad PKCE verifier & conflicting client_id, accepts lowercase Basic client_id fallback
      const badTok = await fetch(`${server.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "wrong",
          client_id: client.client_id,
          redirect_uri: cursorCallback,
          code_verifier: verifier,
        }).toString(),
      });
      expect(badTok.status).toBe(400);

      const conflictTok = await fetch(`${server.baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${Buffer.from("other_client:").toString("base64")}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          client_id: client.client_id,
          redirect_uri: cursorCallback,
          code_verifier: verifier,
        }).toString(),
      });
      expect(conflictTok.status).toBe(400);

      const tokRes = await fetch(`${server.baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:`).toString("base64")}`,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: cursorCallback,
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokRes.status).toBe(200);
      const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string; scope: string };
      expect(tokens.scope).toBe("brain:read tasks:worker");

      // 5. List tools over Streamable HTTP and verify security allowlist
      const listed = await rpc(server.baseUrl, tokens.access_token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      expect(listed.status).toBe(200);
      const toolNames = ((listed.json.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(toolNames).toContain("get_portrait");
      expect(toolNames).toContain("ubrain_task_list");
      expect(toolNames).toContain("ubrain_task_claim");
      expect(toolNames).toContain("ubrain_task_progress");
      expect(toolNames).toContain("ubrain_task_complete");
      // 严禁暴露的高危工具或未授予 brain:sessions / brain:write 的工具
      expect(toolNames).not.toContain("dispatch_to_device");
      expect(toolNames).not.toContain("grok_bot_dispatch");
      expect(toolNames).not.toContain("upload_sessions");
      expect(toolNames).not.toContain("memory_remember");
      expect(toolNames).not.toContain("get_session");
      expect(toolNames).not.toContain("get_notion_page");
      expect(toolNames).not.toContain("get_reference");

      // 6. Execute full remote task lifecycle via /mcp
      const queued = await tasks.create({
        title: "生成宣传视频",
        instructions: "按参考口径做 30 秒产品视频",
        contextBundle: "产品定位：个人 AI 大脑",
        agentHint: "视频制作",
      });
      expect(queued.id).toBe("GB-0001");

      const claimed = await rpc(server.baseUrl, tokens.access_token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "ubrain_task_claim", arguments: { task_id: "GB-0001" } },
      });
      const claimText = ((claimed.json.result as { content: Array<{ text: string }> }).content[0]?.text ?? "");
      expect(claimText).toContain("个人 AI 大脑");

      // Report waiting -> user followup -> complete with video artifact
      await rpc(server.baseUrl, tokens.access_token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "ubrain_task_progress",
          arguments: { task_id: "GB-0001", summary: "脚本已完成", needs_input: true, question: "是否按 16:9 导出？" },
        },
      });
      expect((await tasks.get("GB-0001"))?.status).toBe("waiting");

      await tasks.followup("GB-0001", "确认 16:9 导出");
      expect((await tasks.get("GB-0001"))?.status).toBe("queued");

      // 重新认领后才允许提交终态（防旧 worker 吞掉用户追问）
      await rpc(server.baseUrl, tokens.access_token, {
        jsonrpc: "2.0",
        id: 35,
        method: "tools/call",
        params: { name: "ubrain_task_claim", arguments: { task_id: "GB-0001" } },
      });

      await rpc(server.baseUrl, tokens.access_token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "ubrain_task_complete",
          arguments: {
            task_id: "GB-0001",
            status: "done",
            summary: "16:9 成品视频已输出",
            result_markdown: "# 成品\n已完成渲染",
            artifacts: [{ name: "promo.mp4", kind: "video", url: "https://cdn.example/promo.mp4" }],
          },
        },
      });
      const finished = await tasks.get("GB-0001");
      expect(finished).toMatchObject({
        status: "done",
        summary: "16:9 成品视频已输出",
        artifacts: [{ name: "promo.mp4", kind: "video", url: "https://cdn.example/promo.mp4" }],
      });

      // 7. Refresh rotation + RFC 9700 replay detection (reusing rotated refresh_token revokes the client)
      const refreshed = await fetch(`${server.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }).toString(),
      });
      expect(refreshed.status).toBe(200);
      const nextTokens = (await refreshed.json()) as { access_token: string };

      const replay = await fetch(`${server.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
        }).toString(),
      });
      expect(replay.status).toBe(400);

      // 重放触发整客户端吊销，新 access_token 立即 401
      const afterReplay = await rpc(server.baseUrl, nextTokens.access_token, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
        params: {},
      });
      expect(afterReplay.status).toBe(401);
    } finally {
      server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reclaims expired task leases automatically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "remote-lease-"));
    let clock = 1_000_000;
    try {
      const queue = new RemoteTaskQueue({ dataDir: dir, now: () => clock });
      const created = await queue.create({ id: "GB-IDEM-1", title: "长任务", instructions: "跑分析" });
      // 相同 id 重复 create 幂等返回原任务，不重复建档
      const dup = await queue.create({ id: "GB-IDEM-1", title: "长任务", instructions: "跑分析" });
      expect(dup.id).toBe(created.id);
      expect(await queue.list({ status: "queued" })).toHaveLength(1);

      await queue.claim({ taskId: created.id, workerId: "worker-a", leaseMinutes: 5 });
      expect((await queue.get(created.id))?.status).toBe("running");
      // 其他 worker 在租约期内无法抢占或越权提交
      await expect(queue.claim({ taskId: created.id, workerId: "worker-b" })).rejects.toThrow("租约未过期");
      await expect(queue.complete({ taskId: created.id, workerId: "worker-b", status: "done", summary: "篡改" })).rejects.toThrow("归属其他 worker");

      clock += 6 * 60_000; // 租约超时
      expect((await queue.get(created.id))?.status).toBe("queued");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bridges P1 wake-up and P2 remote queue in mcp-backed mode (online wake + offline fallback + auto direct degrade)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p1-p2-bridge-"));
    const queue = new RemoteTaskQueue({ dataDir: dir });
    const wokenPrompts: string[] = [];
    const notices: Array<{ kind: string; body: string }> = [];
    let appOnline = true;

    try {
      const manager = new GrokBotTaskManager({
        dataDir: dir,
        homeDir: dir,
        resolveContextRef: async () => ({ title: "项目口径", content: "输出 1080p 中文配音" }),
        onNotice: ({ kind, body }) => notices.push({ kind, body }),
        remoteBridge: {
          create: (input) => queue.create(input),
          get: (id) => queue.get(id),
          followup: (id, msg) => queue.followup(id, msg),
        },
        deps: {
          watchDir: false,
          readRoster: async () => ({
            persistenceRoot: dir,
            selectedAgentId: "agent-video",
            sections: [],
            agents: [
              {
                id: "agent-video",
                name: "视频制作",
                title: "视频制作",
                description: "视频",
                createdAtMs: 1,
                updatedAtMs: 1,
                hasUnread: false,
                lastMessageId: null,
                newestEntryId: null,
                sectionId: null,
                sectionName: null,
              },
            ],
          }),
          dispatch: async (prompt) => {
            if (!appOnline) throw new Error("App 未运行");
            wokenPrompts.push(prompt);
            return { sentAtMs: Date.now(), switchedAgent: false };
          },
        },
      });

      // 1. 本机在线：只发极短唤醒指令，完整上下文在 VPS 队列
      const t1 = await manager.dispatch({
        agent: "视频制作",
        prompt: "制作一段很长的产品发布视频脚本和成片",
        contextRefs: ["you-brain://topic/p1"],
      });
      expect(t1.mode).toBe("mcp-backed");
      expect(t1.remoteTaskId).toBe(t1.id);
      expect(t1.status).toBe("dispatched");
      expect(wokenPrompts[0]).toBe(`请用 u-brain MCP 认领并执行任务 ${t1.id}`);
      expect((await queue.get(t1.id))?.contextBundle).toContain("输出 1080p 中文配音");

      // Grok Bot 云端通过 Remote MCP 交差，本机同步并触发置顶提醒
      await queue.claim({ taskId: t1.id, workerId: "grok-client" });
      await queue.complete({
        taskId: t1.id,
        workerId: "grok-client",
        status: "done",
        summary: "成片已渲染完毕",
        resultMarkdown: "已上传成片",
        artifacts: [{ name: "launch.mp4", kind: "video", url: "https://cdn.example/launch.mp4" }],
      });
      await manager.pollActiveTasks();
      const synced = await manager.get(t1.id);
      expect(synced?.status).toBe("done");
      expect(synced?.artifacts[0]?.fileName).toBe("launch.mp4");
      expect(notices).toHaveLength(1);

      // 2. 本机 Grok Bot 离线：不报错，留在 VPS 队列等待控制面看门狗领活
      appOnline = false;
      const t2 = await manager.dispatch({ agent: "视频制作", prompt: "离线时派发的任务" });
      expect(t2.mode).toBe("mcp-backed");
      expect(t2.status).toBe("queued");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("wakes Grok Bot via cloud Webhook on create/followup, skips local AX wake when cloud wake succeeds, and blocks SSRF URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cloud-webhook-"));
    const received: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    let failNext = false;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      received.push({ url, auth: headers.get("authorization"), body });
      if (failNext) return new Response("upstream error", { status: 502 });
      return Response.json({ ok: true });
    }) as typeof fetch;

    try {
      // 1. SSRF / scheme / IPv4-mapped IPv6 / embedded-cred rejection
      for (const bad of [
        "http://api.grok.com/webhook/1",
        "https://localhost/webhook",
        "https://127.0.0.1/webhook",
        "https://10.0.0.1/webhook",
        "https://169.254.169.254/latest",
        "https://[::ffff:127.0.0.1]/webhook",
        "https://[::ffff:169.254.169.254]/latest",
        "https://[fe90::1]/webhook",
        "https://user:pass@api.grok.com/webhook",
      ]) {
        expect(() => validateWebhookUrl(bad)).toThrow();
      }
      expect(validateWebhookUrl("https://api.x.ai/automations/webhook/abc").host).toBe("api.x.ai");

      // 2. Configure default + per-agent webhooks
      const webhooks = new RemoteWebhookDispatcher({ dataDir: dir, fetch: fakeFetch });
      await webhooks.set({
        target: "default",
        url: "https://api.x.ai/automations/webhook/default-hook",
        bearerKey: "whk_default_secret_123456",
      });
      await webhooks.set({
        target: "X探寻",
        url: "https://api.x.ai/automations/webhook/x-hook",
        bearerKey: "whk_x_secret_654321",
      });
      const listed = await webhooks.list();
      expect(listed.map((i) => i.target)).toEqual(["default", "X探寻"]);
      expect(listed[0]?.host).toBe("api.x.ai");

      const queue = new RemoteTaskQueue({ dataDir: dir, webhooks });
      const localAxCalls: string[] = [];
      const manager = new GrokBotTaskManager({
        dataDir: dir,
        homeDir: dir,
        remoteBridge: {
          create: (input) => queue.create(input),
          get: (id) => queue.get(id),
          followup: (id, msg) => queue.followup(id, msg),
        },
        deps: {
          watchDir: false,
          // 模拟无本地 Grok Bot（纯 VPS / Mac 关机）
          readRoster: async () => null,
          dispatch: async (prompt) => {
            localAxCalls.push(prompt);
            return { sentAtMs: Date.now(), switchedAgent: false };
          },
        },
      });

      // 3. Dispatch to per-agent webhook (no Mac roster needed; skips local AX)
      const t1 = await manager.dispatch({ agent: "X探寻", prompt: "扫一下今日 AI 大事件" });
      expect(t1.mode).toBe("mcp-backed");
      expect(t1.status).toBe("dispatched");
      expect(localAxCalls).toHaveLength(0);
      expect(received).toHaveLength(1);
      expect(received[0]?.url).toBe("https://api.x.ai/automations/webhook/x-hook");
      expect(received[0]?.auth).toBe("Bearer whk_x_secret_654321");
      expect(received[0]?.body.event).toBe("ubrain.task.created");
      expect(received[0]?.body.task_id).toBe(t1.id);

      // 4. Unmapped agent falls back to default webhook; followup also triggers cloud webhook
      const t2 = await manager.dispatch({ agent: "AI News", prompt: "汇总今日 AI 资讯" });
      expect(t2.status).toBe("dispatched");
      expect(received[1]?.url).toBe("https://api.x.ai/automations/webhook/default-hook");
      expect(received[1]?.auth).toBe("Bearer whk_default_secret_123456");

      await manager.followup(t2.id, "只保留前 3 条要点");
      expect(received[2]?.body.event).toBe("ubrain.task.followup");
      expect(received[2]?.body.followup).toBe("只保留前 3 条要点");

      // 4b. Followup on an actively running task does NOT fire a duplicate cloud webhook
      await queue.claim({ taskId: t2.id, workerId: "grok-client" });
      const beforeRunningFollowup = received.length;
      const t2Running = await manager.followup(t2.id, "顺便附原始链接");
      expect(t2Running.status).toBe("running");
      expect(received.length).toBe(beforeRunningFollowup);

      // 4c. After removing webhooks, followup clears stale cloudWake so task falls back to queued (not falsely dispatched)
      await queue.complete({ taskId: t2.id, workerId: "grok-client", status: "done", summary: "初版完成" });
      await webhooks.remove("all");
      const t2NoHook = await manager.followup(t2.id, "删掉 Webhook 后再次追问");
      expect(t2NoHook.status).toBe("queued");
      expect((await queue.get(t2.id))?.cloudWake).toBeUndefined();

      // 5. Cloud webhook failure does not break queueing; falls back to queued when Mac offline
      await webhooks.set({
        target: "default",
        url: "https://api.x.ai/automations/webhook/default-hook",
        bearerKey: "whk_default_secret_123456",
      });
      failNext = true;
      const t3 = await manager.dispatch({ agent: "AI News", prompt: "Webhook 偶发失败兜底测试" });
      expect(t3.status).toBe("queued");
      expect((await queue.get(t3.id))?.cloudWake?.ok).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
