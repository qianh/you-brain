import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultSharedConfig, type SharedConfig } from "@you-brain/protocol";

import { createAlmaModels } from "../../src/harness/alma-models.js";
import {
  parseAgyModelsOutput,
  parseCursorModelsOutput,
  parseGrokModelsOutput,
  parseOpenCodeModelsOutput,
} from "../../src/llm/model-discovery.js";
import { UnifiedModelRegistry } from "../../src/llm/registry.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeAlmaDb(dataDir: string, owner: string): void {
  const hashed = createHash("sha256").update(owner).digest("hex");
  const dir = join(dataDir, "missions", "alma", hashed);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "chat_threads.db"));
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT, type TEXT, api_format TEXT, base_url TEXT,
      api_key TEXT, enabled INTEGER, models TEXT, acp_command TEXT, acp_args TEXT, acp_env TEXT
    );
    CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT);
  `);
  const insert = db.prepare(
    `INSERT INTO providers (id, name, type, api_format, base_url, api_key, enabled, models, acp_command, acp_args, acp_env)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    "magpie",
    "Magpie",
    "custom",
    "openai-chat",
    "http://127.0.0.1:3425/v1",
    "",
    1,
    JSON.stringify(["cursor/auto", "zhipu/glm-5.3-flash"]),
    null,
    null,
    null,
  );
  insert.run(
    "zai-coding-plan",
    "Z.AI Coding Plan",
    "zai-coding-plan",
    null,
    "https://api.z.ai/api/coding/paas/v4",
    "enc:sealed-by-alma-safe-storage",
    1,
    JSON.stringify(["glm-5.3-flash", "glm-5.4"]),
    null,
    null,
    null,
  );
  insert.run(
    "antigravity-acp",
    "Antigravity CLI (ACP)",
    "acp",
    null,
    null,
    null,
    1,
    JSON.stringify(["gemini-4-neon"]),
    "agy",
    JSON.stringify(["acp"]),
    null,
  );
  insert.run(
    "openai",
    "OpenAI",
    "openai",
    null,
    "https://api.openai.com/v1",
    null,
    0,
    "[]",
    null,
    null,
    null,
  );
  db.prepare(`INSERT INTO app_settings (id, settings_data) VALUES ('default', ?)`).run(
    JSON.stringify({
      chat: { defaultModel: "antigravity-acp:gemini-4-neon", coderAgentProviderId: "antigravity-acp" },
      visionModel: { enabled: false },
    }),
  );
  db.close();
}

describe("UnifiedModelRegistry", () => {
  it("首次启动自动合并 shared.json 与 Alma 现有配置，加密 Key 标记为需补填而不落盘泄露", async () => {
    const dataDir = makeTempDir("ub-models-mig-");
    const secretsFile = join(dataDir, "secrets.json");
    const owner = "owner-1";
    createFakeAlmaDb(dataDir, owner);

    const shared: SharedConfig = {
      ...createDefaultSharedConfig(),
      llm: { provider: "magpie", model: "cursor/composer-2.5", baseUrl: "" },
    };

    const registry = new UnifiedModelRegistry({
      dataDir,
      homeDir: dataDir,
      platform: "darwin",
      env: { PATH: "" },
      secrets: () => ({ file: secretsFile }),
      owner: () => owner,
      shared: () => shared,
      autoDiscover: false,
      migrateAlma: true,
    });

    const view = await registry.view();
    // Magpie deduplicated between shared.json and Alma DB, merging models.
    const magpie = view.providers.find((p) => p.preset === "magpie");
    expect(magpie).toBeDefined();
    expect(magpie?.models).toEqual(expect.arrayContaining(["cursor/composer-2.5", "cursor/auto", "zhipu/glm-5.3-flash"]));
    expect(magpie?.enabled).toBe(true);

    // Z.AI imported with needsApiKey because Alma key was sealed.
    const zai = view.providers.find((p) => p.preset === "zai-coding-plan");
    expect(zai).toBeDefined();
    expect(zai?.needsApiKey).toBe(true);
    expect(zai?.hasApiKey).toBe(false);
    expect(zai?.models).toEqual(["glm-5.3-flash", "glm-5.4"]);

    // Antigravity ACP imported intact.
    const agy = view.providers.find((p) => p.kind === "acp" && p.acpCommand === "agy");
    expect(agy).toBeDefined();
    expect(agy?.acpArgs).toEqual(["acp"]);
    expect(agy?.models).toEqual(["gemini-4-neon"]);

    // Empty disabled OpenAI stub skipped.
    expect(view.providers.some((p) => p.preset === "openai")).toBe(false);

    // Roles seeded from shared.json & Alma settings.
    expect(view.roles.background).toEqual({ providerId: magpie!.id, model: "cursor/composer-2.5" });
    expect(view.roles.chat).toEqual({ providerId: agy!.id, model: "gemini-4-neon" });
    expect(view.roles.codingAgent).toBe(agy!.id);

    // File on disk never contains any secret.
    const raw = readFileSync(registry.filePath, "utf8");
    expect(raw).not.toContain("enc:sealed-by-alma");
  });

  it("支持新增 API/ACP、角色校验、shared.json 镜像与 DSH 路由生成", async () => {
    const dataDir = makeTempDir("ub-models-crud-");
    const secretsFile = join(dataDir, "secrets.json");
    const shared: SharedConfig = createDefaultSharedConfig();

    const registry = new UnifiedModelRegistry({
      dataDir,
      homeDir: dataDir,
      platform: "darwin",
      env: { PATH: "" },
      secrets: () => ({ file: secretsFile }),
      owner: () => "local",
      shared: () => shared,
      autoDiscover: false,
      migrateAlma: false,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ id: "glm-5.3-flash" }, { id: "glm-5.4" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });

    await registry.ensureLoaded();
    const afterApi = await registry.addProvider({
      kind: "api",
      preset: "zai-coding-plan",
      name: "Z.AI",
      apiKey: "secret-zai-key",
    });
    const zai = afterApi.providers.find((p) => p.preset === "zai-coding-plan")!;
    expect(zai.hasApiKey).toBe(true);
    expect(zai.models).toEqual(["glm-5.3-flash", "glm-5.4"]);
    expect(readFileSync(registry.filePath, "utf8")).not.toContain("secret-zai-key");

    const afterAcp = await registry.addProvider({
      kind: "acp",
      acpPreset: "antigravity",
      name: "Antigravity CLI (ACP)",
      acpCommand: "agy",
      acpArgs: ["acp"],
      models: ["gemini-4-neon"],
    });
    const agy = afterAcp.providers.find((p) => p.kind === "acp")!;

    // Reject binding ACP to background role.
    await expect(
      registry.updateRoles({ background: { providerId: agy.id, model: "gemini-4-neon" } }),
    ).rejects.toThrow("ACP");

    // Bind valid roles & check shared.json mirror.
    await registry.updateRoles({
      background: { providerId: zai.id, model: "glm-5.3-flash" },
      toolThinking: "minimal",
      chat: { providerId: agy.id, model: "gemini-4-neon" },
      codingAgent: agy.id,
    });
    const mirrored = registry.mirrorToShared(shared);
    expect(mirrored.llm.provider).toBe("custom");
    expect(mirrored.llm.model).toBe("glm-5.3-flash");
    expect(mirrored.llm.baseUrl).toBe("https://api.z.ai/api/coding/paas/v4");

    // DSH routes include Z.AI with its models & real key (kept in memory for env injection).
    const dshRoutes = await registry.buildDshRoutes();
    const zaiRoute = dshRoutes.find((r) => r.id === zai.id);
    expect(zaiRoute).toBeDefined();
    expect(zaiRoute?.apiKey).toBe("secret-zai-key");
    expect(zaiRoute?.models.map((m) => m.id)).toEqual(["glm-5.3-flash", "glm-5.4"]);
  });

  it("Alma 透明反向代理隐藏真实密钥并完整透传协议、同步 ACP、停用孤儿项并写入角色设置", async () => {
    const dataDir = makeTempDir("ub-models-alma-");
    const secretsFile = join(dataDir, "secrets.json");
    const shared: SharedConfig = createDefaultSharedConfig();

    // Fake upstream OpenAI API server.
    let seenUpstreamAuth = "";
    const seenBodies: Array<Record<string, unknown>> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/models") {
          return Response.json({ object: "list", data: [{ id: "fast-model" }] });
        }
        if (path === "/v1/chat/completions") {
          seenUpstreamAuth = req.headers.get("authorization") ?? "";
          seenBodies.push((await req.json()) as Record<string, unknown>);
          return Response.json({
            id: "chatcmpl-upstream",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "pong", tool_calls: [{ id: "c1" }] }, finish_reason: "tool_calls" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Fake Alma server recording all synced providers & settings.
    const almaProviders = new Map<string, Record<string, unknown>>([
      ["orphan-old", { id: "orphan-old", name: "Orphan", enabled: true }],
    ]);
    let almaSettings: Record<string, unknown> = {};
    const fakeAlma = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/providers" && req.method === "GET") {
          return Response.json([...almaProviders.values()]);
        }
        if (url.pathname === "/api/providers" && req.method === "POST") {
          const body = (await req.json()) as Record<string, unknown>;
          almaProviders.set(String(body.id), body);
          return Response.json(body);
        }
        const putProv = /^\/api\/providers\/([^/]+)$/u.exec(url.pathname);
        if (putProv && req.method === "PUT") {
          const id = decodeURIComponent(putProv[1]!);
          const body = (await req.json()) as Record<string, unknown>;
          almaProviders.set(id, { ...(almaProviders.get(id) ?? {}), ...body });
          return Response.json(almaProviders.get(id));
        }
        const putModels = /^\/api\/providers\/([^/]+)\/models$/u.exec(url.pathname);
        if (putModels && req.method === "PUT") {
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/settings" && req.method === "GET") {
          return Response.json(almaSettings);
        }
        if (url.pathname === "/api/settings" && req.method === "PUT") {
          almaSettings = { ...almaSettings, ...((await req.json()) as Record<string, unknown>) };
          return Response.json(almaSettings);
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const registry = new UnifiedModelRegistry({
        dataDir,
        homeDir: dataDir,
        platform: "darwin",
        env: { PATH: "" },
        secrets: () => ({ file: secretsFile }),
        owner: () => "local",
        shared: () => shared,
        autoDiscover: false,
        migrateAlma: false,
      });
      await registry.ensureLoaded();
      const added = await registry.addProvider({
        kind: "api",
        preset: "custom",
        name: "My Upstream",
        baseUrl: `${upstream.url.origin}/v1`,
        apiKey: "super-real-secret-key",
        models: ["fast-model"],
      });
      const apiProv = added.providers.find((p) => p.name === "My Upstream")!;
      const addedAcp = await registry.addProvider({
        kind: "acp",
        acpPreset: "codex-acp",
        name: "Codex CLI (ACP)",
        acpCommand: "codex-acp",
        acpArgs: [],
        acpAuthMethodId: "chatgpt",
        models: ["gpt-5.4"],
      });
      const acpProv = addedAcp.providers.find((p) => p.kind === "acp")!;

      await registry.updateRoles({
        background: { providerId: apiProv.id, model: "fast-model" },
        toolThinking: "minimal",
        chat: { providerId: acpProv.id, model: "gpt-5.4" },
        codingAgent: "__claude_code__",
      });

      const bridge = createAlmaModels(
        {
          dataDir,
          owner: () => "local",
          projects: async () => [],
          modelRegistry: registry,
          backend: async () => null,
        },
        () => true,
      )!;

      try {
        await bridge.sync(fakeAlma.url.origin);

        // 1. Orphan disabled authoritatively.
        expect(almaProviders.get("orphan-old")?.enabled).toBe(false);

        // 2. API provider synced with ephemeral key (NEVER the real key!).
        const syncedApi = almaProviders.get(`ubrain-${apiProv.id}`)!;
        expect(syncedApi).toBeDefined();
        expect(syncedApi.enabled).toBe(true);
        expect(syncedApi.apiKey).not.toBe("super-real-secret-key");

        // 3. ACP provider synced natively including acpAuthMethodId.
        const syncedAcp = almaProviders.get(`ubrain-${acpProv.id}`)!;
        expect(syncedAcp).toBeDefined();
        expect(syncedAcp.type).toBe("acp");
        expect(syncedAcp.acpCommand).toBe("codex-acp");
        expect(syncedAcp.acpArgs).toEqual([]);
        expect(syncedAcp.acpAuthMethodId).toBe("chatgpt");

        // 4. Roles synced to Alma settings (including __claude_code__).
        expect((almaSettings.toolModel as Record<string, unknown>).model).toBe(`ubrain-${apiProv.id}:fast-model`);
        expect((almaSettings.toolModel as Record<string, unknown>).thinking).toBe("minimal");
        expect((almaSettings.chat as Record<string, unknown>).defaultModel).toBe(`ubrain-${acpProv.id}:gpt-5.4`);
        expect((almaSettings.chat as Record<string, unknown>).coderAgentProviderId).toBe("__claude_code__");

        // 5. Calling the proxy URL forwards full payload + injects real key transparently.
        const proxyRes = await fetch(`${syncedApi.baseURL}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${syncedApi.apiKey}`,
          },
          body: JSON.stringify({
            model: "fast-model",
            messages: [{ role: "user", content: "hi" }],
            reasoning_effort: "minimal",
            tools: [{ type: "function", function: { name: "ping" } }],
          }),
        });
        expect(proxyRes.status).toBe(200);
        const proxyJson = (await proxyRes.json()) as { id: string; choices: Array<{ message: { tool_calls?: unknown[] } }> };
        expect(proxyJson.id).toBe("chatcmpl-upstream");
        expect(proxyJson.choices[0]?.message.tool_calls).toEqual([{ id: "c1" }]);
        expect(seenUpstreamAuth).toBe("Bearer super-real-secret-key");
        expect(seenBodies[0]?.reasoning_effort).toBe("minimal");
      } finally {
        bridge.stop();
      }
    } finally {
      upstream.stop(true);
      fakeAlma.stop(true);
    }
  });

  it("正确解析 grok / opencode / agy / cursor-agent 的本机模型列表输出", () => {
    expect(
      parseGrokModelsOutput(`
You are logged in with grok.com.
Available models:
  - grok-4.7
  - grok-4.7-build-fast
  - magpie/auto/glm-5.3-flash
  - grok-4.6
`),
    ).toEqual(["grok-4.7", "grok-4.7-build-fast", "grok-4.6"]);

    expect(
      parseOpenCodeModelsOutput(`
deepseek/deepseek-flash
openai/gpt-5.4
not a model line
`),
    ).toEqual(["deepseek/deepseek-flash", "openai/gpt-5.4"]);

    expect(
      parseAgyModelsOutput(`
Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`),
    ).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"]);

    expect(
      parseCursorModelsOutput(`
Available models

auto - Auto (default)
composer-2.5 - Composer 2.5
claude-opus-5-thinking-high - Claude Opus 5 1M Thinking
`),
    ).toEqual(["auto", "composer-2.5", "claude-opus-5-thinking-high"]);
  });
});
