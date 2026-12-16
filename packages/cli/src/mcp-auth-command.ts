import { homedir } from "node:os";

import type { Command } from "commander";
import { loadLocalConfig } from "@you-brain/core";
import {
  DEFAULT_REMOTE_MCP_SCOPES,
  RemoteOAuthService,
  RemoteWebhookDispatcher,
  type RemoteMcpScope,
} from "@you-brain/core/mcp";

import { fail, supportedPlatform } from "./env.js";

async function readStdinText(timeoutMs = 5_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      process.stdin.pause();
      reject(new Error("读取标准输入超时（5 秒），请通过管道传入或设置 GROK_BOT_WEBHOOK_KEY"));
    }, timeoutMs);
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
    });
    process.stdin.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    });
    process.stdin.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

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
  const webhooks = new RemoteWebhookDispatcher({ dataDir: loaded.paths.dataDir });
  return { oauth, webhooks, publicOrigin, allowWrite, allowSessions };
}

export const GROK_BOT_WEBHOOK_PROMPT = [
  "当收到 U-Brain 的 Webhook 触发时：",
  "1. 如果 payload 中包含 event=\"ubrain.webhook.test\"，直接回复「收到 U-Brain Webhook 测试」并立刻结束。",
  "2. 否则从 payload 提取 task_id（如无则调用 ubrain_task_list(status=\"queued\", limit=5)），调用 U-Brain MCP 的 ubrain_task_claim 认领任务。",
  "3. 若任务说明需要背景，按需调用 get_portrait / memory_search / search_notion；若需要用户确认或审批，调用 ubrain_task_progress(needs_input=true, question=\"...\")。",
  "4. 完成后调用 ubrain_task_complete 提交简洁总结、完整 Markdown 报告与产物链接。",
].join("\n");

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
    .description("打印用于 Grok Bot Webhook 自动化（纯云端秒级唤醒）或定时看门狗的提示词")
    .option("--watchdog", "改为打印定时巡检看门狗提示词（默认打印 Webhook 秒级触发提示词）", false)
    .action((opts: { watchdog?: boolean }) => {
      console.log(opts.watchdog ? GROK_BOT_WATCHDOG_PROMPT : GROK_BOT_WEBHOOK_PROMPT);
    });

  const webhook = cmd
    .command("webhook")
    .description("管理 Grok Bot 云端 Webhook 秒级唤醒（配置后完全脱离 Mac）");

  webhook
    .command("set")
    .description("配置云端 Webhook（密钥通过环境变量 GROK_BOT_WEBHOOK_KEY 或标准输入传入，不走命令行参数）")
    .requiredOption("--url <httpsUrl>", "Grok Bot 自动化生成的 Webhook HTTPS 地址")
    .option("--agent <name>", "绑定的专岗名；不传则设为 default 总控入口（推荐挂在 A-Du · 数字分身）", "default")
    .action(async (opts: { url: string; agent?: string }) => {
      try {
        const envKey = process.env.GROK_BOT_WEBHOOK_KEY?.trim() ?? "";
        const stdinKey = !process.stdin.isTTY ? await readStdinText() : "";
        if (envKey && stdinKey && envKey !== stdinKey) {
          throw new Error("同时检测到环境变量 GROK_BOT_WEBHOOK_KEY 和标准输入中的不同密钥，请只使用其中一种方式");
        }
        const bearerKey = stdinKey || envKey;
        if (!bearerKey) {
          throw new Error(
            "未提供 Webhook 密钥：请用 `read -rs KEY && printf '%s' \"$KEY\" | you-brain mcp-auth webhook set --url <URL>` 传入",
          );
        }
        const { webhooks } = await openOAuth();
        const saved = await webhooks.set({
          target: opts.agent ?? "default",
          url: opts.url,
          bearerKey,
        });
        console.log(`已保存云端 Webhook：target=${saved.target}  host=${saved.host}  updated=${saved.updatedAt}`);
        console.log("提示：可运行 `you-brain mcp-auth webhook test` 立即验证连通性。");
      } catch (error) {
        fail(error);
      }
    });

  webhook
    .command("list")
    .description("查看已配置的 Grok Bot 云端 Webhook（不回显密钥或完整路径）")
    .action(async () => {
      try {
        const { webhooks } = await openOAuth();
        const items = await webhooks.list();
        if (items.length === 0) {
          console.log("当前未配置任何云端 Webhook。");
          return;
        }
        for (const item of items) {
          console.log(`${item.target}  host=${item.host}  updated=${item.updatedAt}`);
        }
      } catch (error) {
        fail(error);
      }
    });

  webhook
    .command("remove <target>")
    .description("删除指定专岗、default 或全部（传 all）云端 Webhook")
    .action(async (target: string) => {
      try {
        const { webhooks } = await openOAuth();
        const count = await webhooks.remove(target);
        console.log(count > 0 ? `已删除 ${count} 条云端 Webhook。` : `未找到匹配的云端 Webhook：${target}`);
      } catch (error) {
        fail(error);
      }
    });

  webhook
    .command("test")
    .description("向已配置的 Grok Bot 云端 Webhook 发送一次连通性测试")
    .option("--agent <name>", "测试指定专岗或 default 入口")
    .action(async (opts: { agent?: string }) => {
      try {
        const { webhooks } = await openOAuth();
        const result = await webhooks.test(opts.agent);
        if (result.ok) {
          console.log(`云端 Webhook 测试成功：target=${result.target}  HTTP ${result.status ?? 200}`);
        } else {
          throw new Error(`云端 Webhook 测试失败（target=${result.target}）：${result.error ?? "未知错误"}`);
        }
      } catch (error) {
        fail(error);
      }
    });
}
