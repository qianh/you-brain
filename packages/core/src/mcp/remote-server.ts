import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { TopicStatusSchema } from "@you-brain/protocol";
import { z } from "zod";

import { SessionSourceSchema } from "../domain/session.js";
import { ReferenceKindSchema } from "../http/types.js";
import { RemoteOAuthService, type RemoteMcpScope, type VerifiedAccessToken } from "./remote-oauth.js";
import { RemoteTaskQueue, type RemoteWorkerArtifact } from "./remote-tasks.js";
import { createToolHandlers, type McpServices } from "./server.js";

const DEFAULT_REMOTE_MCP_PORT = 8788;

const ArtifactInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["video", "image", "file", "link", "markdown"]),
  url: z.string().trim().url().max(2_000).optional(),
  drive_file_id: z.string().trim().min(1).max(200).optional(),
  mime_type: z.string().trim().min(1).max(120).optional(),
});

export interface StartRemoteMcpOptions {
  dataDir: string;
  /** 公网 HTTPS 地址，如 https://mcp.example.com（末尾无斜杠）。 */
  publicOrigin: string;
  /** 仅监听回环端口，由本机 Caddy / cloudflared 反代暴露 HTTPS。默认 8788。 */
  port?: number;
  /** 是否允许颁发 brain:write 权限；默认 false。 */
  allowWrite?: boolean;
  /** 是否允许颁发 brain:sessions（原始会话全文）权限；默认 false。 */
  allowSessions?: boolean;
  /** 额外放行的 OAuth redirect_uri 主机名白名单。 */
  allowedRedirectHosts?: string[];
  services: McpServices;
  tasks: RemoteTaskQueue;
  oauth?: RemoteOAuthService;
}

export interface RemoteMcpServerHandle {
  port: number;
  hostname: "127.0.0.1";
  baseUrl: string;
  publicOrigin: string;
  oauth: RemoteOAuthService;
  tasks: RemoteTaskQueue;
  stop(): void;
}

function mcpSuccess(data: unknown, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: data as Record<string, unknown>,
  };
}

function mcpError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * 按本次 OAuth 令牌授予的 scopes 动态构造受限 McpServer。
 * 严格隔离高危本机控制工具（绝不暴露 dispatch_to_device / grok_bot_dispatch / upload_sessions / update_topic）。
 */
export function createScopedRemoteMcpServer(options: {
  services: McpServices;
  tasks: RemoteTaskQueue;
  token: VerifiedAccessToken;
}): McpServer {
  const { services, tasks, token } = options;
  const scopes = new Set<RemoteMcpScope>(token.scopes);
  const server = new McpServer({ name: "you-brain-remote", version: "0.1.0" });
  const handlers = createToolHandlers(services);
  const source = SessionSourceSchema;

  if (scopes.has("brain:read")) {
    server.registerTool(
      "get_portrait",
      {
        description:
          "读取用户的数字分身。variant 默认 full，也可以是 coding 或 projects；传 variant=\"projects\" 时建议传 project=\"<项目名>\" 按需读取单项目口径",
        inputSchema: {
          variant: z.string().min(1).optional(),
          project: z.string().min(1).max(120).optional(),
          full_projects: z.boolean().optional(),
        },
      },
      handlers.get_portrait,
    );
    server.registerTool(
      "memory_search",
      {
        description:
          "在 U-Brain 提炼出的记忆里检索：话题下拍板的结论、记忆条目、待办和话题概要。查过往决定与背景时优先使用",
        inputSchema: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(50).optional(),
          kinds: z.array(z.enum(["conclusion", "memory", "todo", "topic"])).optional(),
          include_history: z.boolean().optional(),
        },
      },
      handlers.memory_search,
    );
    server.registerTool(
      "get_today",
      { description: "读取今日会话与提炼摘要", inputSchema: {} },
      handlers.get_today,
    );
    server.registerTool(
      "get_topics",
      {
        description: "读取话题册列表（默认 active 活跃话题）",
        inputSchema: {
          zone: z.enum(["active", "history", "all"]).optional(),
          status: TopicStatusSchema.optional(),
          limit: z.number().int().min(1).max(200).optional(),
        },
      },
      handlers.get_topics,
    );
    server.registerTool(
      "get_topic",
      {
        description: "读取指定话题的概要、近期结论、开放待办与话题页口径",
        inputSchema: {
          topic_id: z.string().min(1),
          conclusion_limit: z.number().int().min(1).max(200).optional(),
          todo_limit: z.number().int().min(1).max(200).optional(),
          include_closed_todos: z.boolean().optional(),
          session_limit: z.number().int().min(1).max(100).optional(),
          include_superseded: z.boolean().optional(),
        },
      },
      handlers.get_topic,
    );
    server.registerTool(
      "search_sessions",
      {
        description: "按关键词搜索历史 AI 会话摘要",
        inputSchema: {
          query: z.string().min(1),
          from: z.string().optional(),
          to: z.string().optional(),
          sources: z.array(z.string()).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      handlers.search_sessions,
    );
    server.registerTool(
      "search_notion",
      {
        description: "在已同步的 Notion 知识库中搜索页面标题与摘要",
        inputSchema: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      handlers.search_notion,
    );
    server.registerTool(
      "search_references",
      {
        description: "列出或搜索 U-Brain 的可引用对象候选（会话、话题、Notion 知识库）",
        inputSchema: {
          query: z.string().optional(),
          kinds: z.array(ReferenceKindSchema).optional(),
          limit: z.number().int().min(1).max(30).optional(),
        },
      },
      handlers.search_references,
    );
    server.registerTool(
      "hub_status",
      { description: "读取 U-Brain 运行状态摘要", inputSchema: {} },
      handlers.hub_status,
    );
  }

  // 原始全文读取（会话原文 / Notion 页面全文 / 引用正文）单独归属 brain:sessions，默认不授予。
  if (scopes.has("brain:sessions")) {
    server.registerTool(
      "get_session",
      {
        description: "按来源与会话 ID 读取完整原始会话内容",
        inputSchema: { source, conversation_id: z.string().min(1) },
      },
      handlers.get_session,
    );
    server.registerTool(
      "get_notion_page",
      {
        description: "读取指定 Notion 知识库页面的 Markdown 正文",
        inputSchema: { page_id: z.string().min(1) },
      },
      handlers.get_notion_page,
    );
    server.registerTool(
      "get_reference",
      {
        description: "按 URI 或关键词读取完整 U-Brain 引用正文",
        inputSchema: {
          uri: z.string().min(1).optional(),
          query: z.string().min(1).optional(),
          kind: ReferenceKindSchema.optional(),
        },
      },
      handlers.get_reference,
    );
  }

  if (scopes.has("brain:write")) {
    server.registerTool(
      "memory_remember",
      {
        description: "将一条经用户确认的长期事实或决定写入 U-Brain 记忆（不记密钥或临时网页输出）",
        inputSchema: {
          text: z.string().min(1).max(1_000),
          kind: z.enum(["decision", "fact", "preference", "lesson", "event", "reference"]).optional(),
          scope_type: z.enum(["global", "project", "topic", "person", "system"]).optional(),
          scope_id: z.string().min(1).optional(),
          quote: z.string().min(1).max(500).optional(),
          explicit: z.boolean().optional(),
        },
      },
      handlers.memory_remember,
    );
  }

  if (scopes.has("tasks:worker")) {
    server.registerTool(
      "ubrain_task_list",
      {
        description:
          "轻量查看 U-Brain 派发给 Grok Bot 的任务队列（默认只返回 queued 待领任务）。适合控制面定时任务低成本巡检：若返回空列表则立即结束",
        inputSchema: {
          agent_hint: z.string().trim().min(1).max(160).optional(),
          status: z.enum(["queued", "running", "waiting", "done", "failed", "pending"]).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
      },
      async (input) => {
        const list = await tasks.list({
          ...(input.agent_hint ? { agentHint: input.agent_hint } : {}),
          status: input.status ?? "queued",
          limit: input.limit ?? 20,
        });
        const summary = list.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          agentHint: t.agentHint ?? null,
          followupCount: t.followups.length,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        }));
        const text =
          summary.length === 0
            ? "当前没有待处理的 U-Brain 任务。"
            : summary
                .map((t) => `- ${t.id} [${t.priority}/${t.status}] ${t.title}${t.agentHint ? `（专岗：${t.agentHint}）` : ""}`)
                .join("\n");
        return mcpSuccess({ tasks: summary }, text);
      },
    );

    server.registerTool(
      "ubrain_task_claim",
      {
        description:
          "认领一条 U-Brain 派发的任务（可传指定 task_id，或传 agent_hint 自动领取最高优先级待办），返回完整任务说明、参考上下文与历史追问",
        inputSchema: {
          task_id: z.string().trim().min(1).max(120).optional(),
          agent_hint: z.string().trim().min(1).max(160).optional(),
          lease_minutes: z.number().int().min(1).max(180).optional(),
        },
      },
      async (input) => {
        try {
          const claimed = await tasks.claim({
            ...(input.task_id ? { taskId: input.task_id } : {}),
            ...(input.agent_hint ? { agentHint: input.agent_hint } : {}),
            workerId: token.clientId,
            ...(input.lease_minutes !== undefined ? { leaseMinutes: input.lease_minutes } : {}),
          });
          if (!claimed) {
            return mcpSuccess({ task: null }, "没有可认领的 U-Brain 任务。");
          }
          const parts = [
            `已认领任务 ${claimed.id}：${claimed.title}`,
            `状态：${claimed.status} | 优先级：${claimed.priority}`,
            "",
            "【完整任务说明】",
            claimed.instructions,
          ];
          if (claimed.contextBundle) {
            parts.push("", "【预展开的参考上下文】", claimed.contextBundle);
          }
          if (claimed.followups.length > 0) {
            parts.push(
              "",
              "【用户后续追问 / 确认】",
              ...claimed.followups.map((f, i) => `${i + 1}. (${f.at}) ${f.message}`),
            );
          }
          return mcpSuccess({ task: claimed }, parts.join("\n"));
        } catch (error) {
          return mcpError(error instanceof Error ? error.message : "认领任务失败");
        }
      },
    );

    server.registerTool(
      "ubrain_task_progress",
      {
        description:
          "上报 U-Brain 任务的阶段进度并续期租约；如果需要用户确认、补充信息或审批，传 needs_input=true 与 question，U-Brain 会在用户桌面弹出置顶提醒框",
        inputSchema: {
          task_id: z.string().trim().min(1).max(120),
          stage: z.string().trim().min(1).max(120).optional(),
          summary: z.string().trim().min(1).max(2_000),
          needs_input: z.boolean().optional(),
          question: z.string().trim().min(1).max(1_000).optional(),
          lease_minutes: z.number().int().min(1).max(180).optional(),
        },
      },
      async (input) => {
        try {
          const updated = await tasks.progress({
            taskId: input.task_id,
            workerId: token.clientId,
            ...(input.stage ? { stage: input.stage } : {}),
            summary: input.summary,
            ...(input.needs_input !== undefined ? { needsInput: input.needs_input } : {}),
            ...(input.question ? { question: input.question } : {}),
            ...(input.lease_minutes !== undefined ? { leaseMinutes: input.lease_minutes } : {}),
          });
          return mcpSuccess(
            { task: updated },
            updated.status === "waiting"
              ? `已将任务 ${updated.id} 置为等待用户确认，并触发桌面提醒。`
              : `已更新任务 ${updated.id} 进度（${updated.stage ?? updated.status}）。`,
          );
        } catch (error) {
          return mcpError(error instanceof Error ? error.message : "更新任务进度失败");
        }
      },
    );

    server.registerTool(
      "ubrain_task_complete",
      {
        description:
          "提交 U-Brain 任务的最终结论、完整 Markdown 报告与富媒体产物（视频/图片/文件/链接），U-Brain 会立即通知用户并归档结果",
        inputSchema: {
          task_id: z.string().trim().min(1).max(120),
          status: z.enum(["done", "failed"]).default("done"),
          summary: z.string().trim().min(1).max(1_000),
          result_markdown: z.string().max(120_000).optional(),
          artifacts: z.array(ArtifactInputSchema).max(20).optional(),
        },
      },
      async (input) => {
        try {
          const artifacts: RemoteWorkerArtifact[] | undefined = input.artifacts?.map((a) => ({
            name: a.name,
            kind: a.kind,
            ...(a.url ? { url: a.url } : {}),
            ...(a.drive_file_id ? { driveFileId: a.drive_file_id } : {}),
            ...(a.mime_type ? { mimeType: a.mime_type } : {}),
          }));
          const done = await tasks.complete({
            taskId: input.task_id,
            workerId: token.clientId,
            status: input.status,
            summary: input.summary,
            ...(input.result_markdown !== undefined ? { resultMarkdown: input.result_markdown } : {}),
            ...(artifacts ? { artifacts } : {}),
          });
          return mcpSuccess({ task: done }, `任务 ${done.id} 已提交为 ${done.status}，U-Brain 已收到结果。`);
        } catch (error) {
          return mcpError(error instanceof Error ? error.message : "提交任务结果失败");
        }
      },
    );
  }

  return server;
}

/** 启动 VPS Remote MCP HTTP 服务（仅监听 127.0.0.1，由反代终结 HTTPS）。 */
export function startRemoteMcpServer(options: StartRemoteMcpOptions): RemoteMcpServerHandle {
  const oauth =
    options.oauth ??
    new RemoteOAuthService({
      dataDir: options.dataDir,
      publicOrigin: options.publicOrigin,
      ...(options.allowWrite !== undefined ? { allowWrite: options.allowWrite } : {}),
      ...(options.allowSessions !== undefined ? { allowSessions: options.allowSessions } : {}),
      ...(options.allowedRedirectHosts ? { allowedRedirectHosts: options.allowedRedirectHosts } : {}),
    });

  const port = options.port ?? DEFAULT_REMOTE_MCP_PORT;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/health") {
        return Response.json({ ok: true, service: "you-brain-remote-mcp" });
      }
      if (
        path === "/.well-known/oauth-protected-resource" ||
        path === "/.well-known/oauth-protected-resource/mcp"
      ) {
        return Response.json(oauth.protectedResourceMetadata(), {
          headers: { "cache-control": "public, max-age=300" },
        });
      }
      if (path === "/.well-known/oauth-authorization-server") {
        return Response.json(oauth.authorizationServerMetadata(), {
          headers: { "cache-control": "public, max-age=300" },
        });
      }
      if (path === "/oauth/register") {
        if (request.method !== "POST") return Response.json({ error: "invalid_request" }, { status: 405 });
        const body = await request.json().catch(() => null);
        const res = await oauth.registerClient(body);
        console.info(`remote-mcp: POST /oauth/register -> ${res.status}${res.json.error ? ` (${String(res.json.error)})` : ""}`);
        return Response.json(res.json, { status: res.status });
      }
      if (path === "/oauth/authorize") {
        const res = await oauth.handleAuthorize(request);
        console.info(`remote-mcp: ${request.method} /oauth/authorize -> ${res.status}`);
        return res;
      }
      if (path === "/oauth/token") {
        const res = await oauth.handleToken(request);
        console.info(`remote-mcp: ${request.method} /oauth/token -> ${res.status}`);
        return res;
      }
      if (path === "/oauth/revoke") {
        return oauth.handleRevoke(request);
      }

      if (path === "/mcp") {
        const verified = await oauth.verifyBearer(request.headers.get("authorization"));
        if (!verified) {
          return Response.json(
            { error: "unauthorized", error_description: "需要有效的 OAuth Bearer Token" },
            {
              status: 401,
              headers: {
                "www-authenticate": `Bearer resource_metadata="${oauth.resourceMetadataUrl()}"`,
              },
            },
          );
        }
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        const mcp = createScopedRemoteMcpServer({
          services: options.services,
          tasks: options.tasks,
          token: verified,
        });
        await mcp.connect(transport);
        try {
          return await transport.handleRequest(request);
        } finally {
          await transport.close().catch(() => undefined);
          await mcp.close().catch(() => undefined);
        }
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  const boundPort = server.port ?? port;
  return {
    port: boundPort,
    hostname: "127.0.0.1",
    baseUrl: `http://127.0.0.1:${boundPort}`,
    publicOrigin: oauth.publicOrigin,
    oauth,
    tasks: options.tasks,
    stop() {
      server.stop(true);
    },
  };
}
