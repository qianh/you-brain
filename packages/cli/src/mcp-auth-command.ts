import { homedir } from "node:os";

import type { Command } from "commander";
import { loadLocalConfig } from "@you-brain/core";
import {
  DEFAULT_REMOTE_MCP_SCOPES,
  RemoteOAuthService,
  type RemoteMcpScope,
} from "@you-brain/core/mcp";

import { fail, supportedPlatform } from "./env.js";

async function openOAuth() {
  const loaded = await loadLocalConfig({
    platform: supportedPlatform(),
    homeDir: homedir(),
    env: process.env,
  });
  const cfg = loaded.config.remoteMcp;
  const publicOrigin =
    process.env.YOU_BRAIN_REMOTE_MCP_ORIGIN?.trim() ||
    cfg?.publicOrigin?.trim() ||
    "";
  const allowWrite =
    process.env.YOU_BRAIN_REMOTE_MCP_ALLOW_WRITE === "1" ||
    process.env.YOU_BRAIN_REMOTE_MCP_ALLOW_WRITE === "true" ||
    cfg?.allowWrite === true;
  const allowSessions =
    process.env.YOU_BRAIN_REMOTE_MCP_ALLOW_SESSIONS === "1" ||
    process.env.YOU_BRAIN_REMOTE_MCP_ALLOW_SESSIONS === "true" ||
    cfg?.allowSessions === true;
  const oauth = new RemoteOAuthService({
    dataDir: loaded.paths.dataDir,
    publicOrigin: publicOrigin || "https://mcp.example.com",
    allowWrite,
    allowSessions,
    ...(cfg?.allowedRedirectHosts ? { allowedRedirectHosts: cfg.allowedRedirectHosts } : {}),
  });
  return { oauth, publicOrigin, allowWrite, allowSessions };
}

export const GROK_BOT_WATCHDOG_PROMPT = [
  "调用 u-brain MCP 的 ubrain_task_list（status=\"queued\", limit=5）。",
  "如果返回空列表，直接回复「无待办」并立刻结束，不要执行额外搜索或推理。",
  "如果有待办任务：按优先级调用 ubrain_task_claim 认领第一条，按任务说明（需要背景时自行查 get_portrait / memory_search / search_notion）完成执行；",
  "如遇需要确认或审批的事项，调用 ubrain_task_progress（needs_input=true, question=\"...\"）；",
  "完成后调用 ubrain_task_complete 提交简洁总结、完整 Markdown 结果和产物链接。",
].join("\n");

export function registerMcpAuthCommand(program: Command): void {
  const cmd = program
    .command("mcp-auth")
    .description("管理 VPS Remote MCP 的 OAuth 2.1 审批码与客户端授权");

  cmd
    .command("code")
    .description("生成 5 分钟有效的一次性审批码，供 Grok Bot Connector 授权页确认使用")
    .option("--allow-sessions", "同时允许该次授权包含 brain:sessions（读取原始会话与 Notion 原文）", false)
    .option("--allow-write", "同时允许该次授权包含 brain:write（写入记忆）权限", false)
    .option("--ttl <seconds>", "有效期（秒，默认 300，范围 30~1800）", "300")
    .action(async (opts: { allowSessions?: boolean; allowWrite?: boolean; ttl?: string }) => {
      try {
        const { oauth, publicOrigin, allowWrite, allowSessions } = await openOAuth();
        const ttlSec = Number(opts.ttl ?? "300");
        const ttlMs = Number.isFinite(ttlSec) ? ttlSec * 1000 : 300_000;
        const scopes: RemoteMcpScope[] = [...DEFAULT_REMOTE_MCP_SCOPES];
        if (opts.allowSessions && allowSessions) scopes.push("brain:sessions");
        if (opts.allowWrite && allowWrite) scopes.push("brain:write");
        const created = await oauth.createApprovalCode({ scopes, ttlMs });
        console.log(`一次性审批码：${created.code}`);
        console.log(`授予权限：${created.scopes.join(", ")}`);
        console.log(`过期时间：${created.expiresAt}`);
        if (opts.allowSessions && !allowSessions) {
          console.log("提示：当前配置未开启 allow_sessions，已移除 brain:sessions。");
        }
        if (opts.allowWrite && !allowWrite) {
          console.log("提示：当前配置未开启 allow_write，已移除 brain:write。");
        }
        if (publicOrigin) {
          console.log(`\nGrok Bot → Settings → Connectors → 添加自定义 Remote MCP：`);
          console.log(`  URL: ${publicOrigin}/mcp`);
        } else {
          console.log("\n提示：尚未配置 remote_mcp.public_origin（或 YOU_BRAIN_REMOTE_MCP_ORIGIN），请在 config.toml 中配置公网 HTTPS 地址。");
        }
      } catch (error) {
        fail(error);
      }
    });

  cmd
    .command("list")
    .description("查看已授权的 Remote MCP 客户端与令牌状态")
    .action(async () => {
      try {
        const { oauth } = await openOAuth();
        const grants = await oauth.listGrants();
        if (grants.length === 0) {
          console.log("当前没有任何 Remote MCP 授权记录。");
          return;
        }
        for (const item of grants) {
          const state = item.active ? "有效" : item.revokedAt ? `已吊销(${item.revokedAt})` : "已过期";
          console.log(
            `${item.id}  [${state}]  ${item.clientName} (${item.clientId})  scopes=${item.scopes.join(",")}  created=${item.createdAt}`,
          );
        }
      } catch (error) {
        fail(error);
      }
    });

  cmd
    .command("revoke <target>")
    .description("吊销指定授权 ID、clientId 或全部（传 all）")
    .action(async (target: string) => {
      try {
        const { oauth } = await openOAuth();
        const count = await oauth.revokeGrant(target);
        console.log(count > 0 ? `已吊销 ${count} 条授权。` : `未找到可吊销的活跃授权：${target}`);
      } catch (error) {
        fail(error);
      }
    });

  cmd
    .command("prompt")
    .description("打印用于 Grok Bot 控制面定时任务的离线兜底巡检提示词")
    .action(() => {
      console.log(GROK_BOT_WATCHDOG_PROMPT);
    });
}
