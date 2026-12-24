#!/usr/bin/env bun
import "@you-brain/core/native";
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";
import { Command } from "commander";
import {
  createDefaultRoles,
  createDefaultSharedConfig,
  parseRoles,
  parseSharedConfig,
  resolveWebProcessor,
  type DeviceCapability,
} from "@you-brain/protocol";
import { YouBrainError, loadLocalConfig } from "@you-brain/core";
import { openGoogleDrive, resolveWebDir, startDaemon } from "@you-brain/core/daemon";
import { checkNativeModules } from "@you-brain/core/native";
import type { DrivePort } from "@you-brain/core/drive";
import type {
  StatusResponse,
  TodayResponse,
  TopicDetail,
  TopicListItem,
} from "@you-brain/core/http";
import { createLocalMcpServices, serveMcp } from "@you-brain/core/mcp";
import { SearchService, inboxScopePrefixes, serveEmbedWorker, type Embedder } from "@you-brain/core/search";
import { readDaemonEndpoint } from "@you-brain/core/http";
import { SqliteStore } from "@you-brain/core/store";
import { WIKI_TOPICS_DIR } from "@you-brain/core/wiki";

import {
  CliError,
  connectDaemon,
  fail,
  printOfflineStatus,
  runtimePaths,
  supportedPlatform,
} from "./env.js";
import { registerMcpAuthCommand } from "./mcp-auth-command.js";
import { registerProtocolCommand } from "./protocol-command.js";
import { registerRefCommand } from "./ref-command.js";
import { registerSendCommand } from "./send-command.js";
import {
  applyIntegrations,
  evaluatePortrait,
  showPortraitEvalReport,
  listIntegrations,
  publishLocalPortrait,
  rebuildPortrait,
  tidyPortraitProjects,
  buildWikiTopicPages,
  restoreBrainHub,
  reviewPortraitProbes,
  reviewPortraitProposals,
  checkPortraitCodingRules,
  comparePortraitCoding,
  seedPortraitCoding,
  uninstall,
} from "./maintenance.js";
import { registerServiceCommand } from "./service/command.js";
import { runSetup, type SetupFlags } from "./setup.js";

function cliVersion(): string {
  try {
    const packageJsonPath = join(dirname(fileURLToPath(import.meta.url)), "../package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
    if (typeof packageJson.version === "string" && packageJson.version.length > 0) {
      return packageJson.version;
    }
  } catch {
    // A compiled binary stores this file outside /$bunfs.
  }
  return "0.1.0";
}

const program = new Command();
program.name("you-brain").description("本地 AI 会话大脑").version(cliVersion());

program
  .command("daemon")
  .description("前台运行 daemon")
  .action(async () => {
    try {
      const platform = supportedPlatform();
      const webDir = await resolveWebDir({
        env: process.env,
        execPath: process.execPath,
        moduleUrl: import.meta.url,
        cwd: process.cwd(),
      });
      const daemon = await startDaemon({
        signals: true,
        platform,
        homeDir: homedir(),
        env: process.env,
        ...(webDir ? { staticDir: webDir } : {}),
      });
      console.log(`you-brain daemon 正在监听 ${daemon.baseUrl}`);
      // Scan abort is what makes shutdown prompt. This only covers a flush that never returns.
      let forceExit: ReturnType<typeof setTimeout> | null = null;
      const armForceExit = (): void => {
        forceExit ??= setTimeout(() => {
          process.exit(0);
        }, 8_000);
      };
      process.on("SIGINT", armForceExit);
      process.on("SIGTERM", armForceExit);
      await daemon.closed;
      if (forceExit) clearTimeout(forceExit);
    } catch (error) {
      fail(error);
    }
  });

program
  .command("embed-worker")
  .description("嵌入模型子进程。由 daemon 拉起，不要手动调用。")
  .action(async () => {
    try {
      await serveEmbedWorker();
    } catch (error) {
      fail(error);
    }
    process.exit(0);
  });

program
  .command("rd-host")
  .description("远程桌面宿主子进程。由 daemon 拉起，不要手动调用。")
  .action(async () => {
    try {
      const { serveRemoteDesktopHost } = await import("@you-brain/core/deck/remote-desktop/index.js");
      await serveRemoteDesktopHost();
    } catch (error) {
      fail(error);
    }
    process.exit(0);
  });

program
  .command("native-check")
  .description("检查编译产物里的 sharp 与嵌入模型")
  .action(async () => {
    try {
      const cache = process.env.YOU_BRAIN_MODEL_CACHE ?? runtimePaths().modelCacheDir;
      const result = await checkNativeModules(cache);
      console.log(JSON.stringify(result));
      if (!result.ok) process.exit(1);
    } catch (error) {
      fail(error);
    }
  });

program
  .command("mcp")
  .description("对本地 daemon 数据提供 MCP 服务")
  .action(async () => {
    try {
      await serveLocalMcp();
    } catch (error) {
      fail(error);
    }
  });

program
  .command("setup")
  .description("分步设置，可重复执行并跳过已完成的步骤")
  .option("--yes", "非交互，接受默认值")
  .option("--oauth <mode>", "official 或 custom")
  .option("--client-id <id>", "自带 OAuth client id")
  .option("--client-secret <secret>", "自带 OAuth client secret")
  .option("--drive-root <name>", "Drive 根目录名称")
  .option("--inherit-brainhub", "接管 BrainHub 配置、定时任务和 MCP")
  .option("--skip-brainhub", "不接管 BrainHub")
  .option("--provider <provider>", "模型 Provider")
  .option("--model <model>", "模型名")
  .option("--api-key <key>", "模型 API Key，只存在本机（桌面钥匙串 / 服务器 0600 文件）")
  .option("--base-url <url>", "模型接口地址")
  .option("--source <id=path>", "采集来源，可重复", collect, [])
  .option("--integrations <ids>", "逗号分隔的客户端 id")
  .option("--no-integrations", "跳过全部接入")
  .option("--backfill", "确认首次回填")
  .option("--no-backfill", "跳过首次回填")
  .option("--display-name <name>", "设备显示名")
  .option("--server", "服务器模式：无界面常开主设备，不采集本机会话")
  .action(async (opts: SetupCommandOptions) => {
    try {
      await runSetup(setupFlags(opts));
    } catch (error) {
      fail(error);
    }
  });

program
  .command("status")
  .description("查看 daemon 状态；未运行时读取本地库")
  .action(async () => {
    try {
      const client = await connectDaemon();
      printStatus(await client.status());
      // Web 界面只监听 127.0.0.1。服务器上需要知道端口才能开隧道。
      const endpoint = await readDaemonEndpoint(runtimePaths().dataDir).catch(() => null);
      if (endpoint) {
        console.log(`Web 界面：http://127.0.0.1:${endpoint.port}`);
        console.log(`  远程查看：ssh -N -L ${endpoint.port}:127.0.0.1:${endpoint.port} <用户>@<这台机器>`);
      }
    } catch (error) {
      if (error instanceof CliError) {
        await printOfflineStatus();
        return;
      }
      fail(error);
    }
  });

program
  .command("today")
  .description("今天的会话")
  .action(async () => {
    try {
      printToday(await (await connectDaemon()).today());
    } catch (error) {
      fail(error);
    }
  });

program
  .command("topics")
  .description("话题列表")
  .option("--history", "同时列出历史话题")
  .action(async (opts: { history?: boolean }) => {
    try {
      const client = await connectDaemon();
      const active = await client.topics({ zone: "active" });
      console.log("活跃话题");
      printTopicList(active.topics);
      if (opts.history) {
        const history = await client.topics({ zone: "history" });
        console.log("历史话题");
        printTopicList(history.topics);
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command("topic")
  .description("话题详情")
  .argument("<id>", "话题 id")
  .action(async (id: string) => {
    try {
      printTopic(await (await connectDaemon()).topic(id));
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait")
  .description("数字分身")
  .option("--variant <variant>", "full、coding 或 projects")
  .option("--project <query>", "查看 projects 里指定仓库或项目的口径")
  .action(async (opts: { variant?: string; project?: string }) => {
    try {
      const variant = opts.variant ?? (opts.project ? "projects" : undefined);
      const portrait = await (await connectDaemon()).portrait(variant, opts.project);
      console.log(portrait.content);
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-proposals")
  .description("查看并逐条审核待合入的编码分身规则提案")
  .action(async () => {
    try {
      await reviewPortraitProposals();
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-seed-coding")
  .description("从手写 AGENTS.md 或 CLAUDE.md 导入四节编码分身基线并写回 Drive")
  .option("--from <path>", "指定源 Markdown 文件路径（默认优先 ~/.codex/AGENTS.md，其次 ~/.claude/CLAUDE.md）")
  .action(async (opts: { from?: string }) => {
    try {
      await seedPortraitCoding(opts.from ? { fromPath: opts.from } : {});
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-push")
  .description("校验本机 ~/.you-brain/portrait/ 三层修订并同步到 Drive，同时刷新 projects/ 拆分子文件与 CLI 规则")
  .option("--note <text>", "写入 changelog 的变更说明")
  .option("--dry-run", "只校验并列出会同步哪些层，不写入 Drive")
  .action(async (opts: { note?: string; dryRun?: boolean }) => {
    try {
      await publishLocalPortrait({ ...(opts.note ? { note: opts.note } : {}), ...(opts.dryRun ? { dryRun: true } : {}) });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-rebuild")
  .description("从 Drive 上现有的数字分身重建人格、编码、项目决定三层，并写回 Drive")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (opts: { timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      await rebuildPortrait({ timeoutSeconds: seconds });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-projects-tidy")
  .description("整理项目决定：把同一系统的多个项目归并成一个（旧名记为别名），并淘汰旧口径与一次性细节。默认只预览归并方案")
  .option("--apply", "确认后执行归并与整理并写回 Drive")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (opts: { apply?: boolean; timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      await tidyPortraitProjects({ timeoutSeconds: seconds, apply: opts.apply === true });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("wiki-topics [topics...]")
  .description("为话题生成话题页：按时间顺序读完话题的全部结论，写出当前口径、现状、踩过的坑和已推翻的决定，每条标出依据；写到 ~/.you-brain/wiki/topics/ 和 Drive 的 wiki/topics/。不指定话题时取结论最多的几个")
  .option("--top <count>", "不指定话题时，取结论最多的前几个", "3")
  .option("--dry-run", "只写本机，不写 Drive")
  .option("--republish", "不调模型：把本机已有的话题页重新检查（遮盖 IP 与本机路径）后再发布")
  .option("--model <name>", "这次改用的模型名（供应商不变），例如 deepseek/deepseek-v4-flash；长输出慢的模型可能超过单次请求上限")
  .option("--from-draft", "从上次没通过检查留下的草稿接着修；没有草稿时按现在的检查修改已发布的页面。都不重读全部结论")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (topics: string[], opts: { top: string; dryRun?: boolean; republish?: boolean; fromDraft?: boolean; model?: string; timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      const top = Number(opts.top);
      if (!Number.isInteger(top) || top <= 0) throw new CliError("--top 必须是正整数");
      await buildWikiTopicPages({
        topics,
        top,
        dryRun: opts.dryRun === true,
        timeoutSeconds: seconds,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.republish ? { republish: true } : {}),
        ...(opts.fromDraft ? { fromDraft: true } : {}),
      });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-probes")
  .description("逐题过目待审的评测题：保留的进题库参加计分，丢掉的删除，跳过的留到下次")
  .action(async () => {
    try {
      await reviewPortraitProbes();
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-eval-report")
  .description("只读查看上一次保真评测的明细：答错的题、分身的回答和修正建议；--all 同时列出题库全部正式题")
  .option("--all", "同时列出题库全部正式题", false)
  .action(async (opts: { all: boolean }) => {
    try {
      await showPortraitEvalReport({ all: opts.all });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-eval")
  .description("现在跑一次数字分身保真评测：从近 7 天的会话出新题放进待审，再用题库对比当前分身、出题前的分身和两组对照，结果写进 Drive 上的 changelog")
  .option("--probes <count>", "这次最多新增几道题", "8")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (opts: { probes: string; timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      const probes = Number(opts.probes);
      if (!Number.isInteger(probes) || probes < 0) throw new CliError("--probes 必须是非负整数");
      await evaluatePortrait({ timeoutSeconds: seconds, newProbes: probes });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-rule-check")
  .description("检查编码分身每条规则是否还需要：不读分身的助手本来就会做对的规则，起草删除提案待审（换了新模型后跑一次）")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (opts: { timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      await checkPortraitCodingRules({ timeoutSeconds: seconds });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("portrait-coding-compare <file>")
  .description("用题库对比当前编码分身和一份候选编码分身的保真得分，不写入任何记录；替换编码分身前先跑")
  .option("--timeout <seconds>", "单次模型调用的超时秒数", "900")
  .action(async (file: string, opts: { timeout: string }) => {
    try {
      const seconds = Number(opts.timeout);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError("--timeout 必须是正数");
      await comparePortraitCoding({ timeoutSeconds: seconds, candidatePath: file });
    } catch (error) {
      fail(error);
    }
  });

program
  .command("devices")
  .description("设备列表")
  .option("--set-main <id>", "设为主设备")
  .option("--set-web-processor <id>", "设为 Web 会话处理设备")
  .option("--add-virtual <name>", "注册一台虚拟设备")
  .option("--remove-virtual <id>", "移除一台虚拟设备")
  .option("--capabilities <list>", "逗号分隔：capture、refine、consolidate")
  .action(async (opts: {
    setMain?: string;
    setWebProcessor?: string;
    addVirtual?: string;
    removeVirtual?: string;
    capabilities?: string;
  }) => {
    try {
      if (opts.capabilities !== undefined && opts.addVirtual === undefined) {
        throw new CliError("--capabilities 只能和 --add-virtual 一起用");
      }
      if (opts.addVirtual !== undefined && opts.removeVirtual !== undefined) {
        throw new CliError("不能同时注册和移除虚拟设备");
      }
      const displayName = opts.addVirtual?.trim();
      if (opts.addVirtual !== undefined && (displayName === undefined || displayName.length < 1 || displayName.length > 60)) {
        throw new CliError("设备名称需要 1 到 60 个字");
      }
      const capabilities = opts.addVirtual === undefined ? undefined : parseCapabilities(opts.capabilities);
      const client = await connectDaemon();
      if (opts.addVirtual !== undefined && displayName !== undefined) {
        const { device } = await client.addVirtualDevice({
          displayName,
          ...(capabilities === undefined ? {} : { capabilities }),
        });
        console.log(device.deviceId);
        console.log(`下一步：you-brain devices --set-main ${device.deviceId}`);
        return;
      }
      if (opts.removeVirtual !== undefined) {
        await client.removeVirtualDevice(opts.removeVirtual);
        console.log(`已移除 ${opts.removeVirtual}`);
        return;
      }
      if (opts.setMain || opts.setWebProcessor) {
        const roles = await client.updateRoles({
          ...(opts.setMain ? { mainDevice: opts.setMain } : {}),
          ...(opts.setWebProcessor ? { webProcessor: opts.setWebProcessor } : {}),
        });
        console.log(`主设备：${roles.mainDevice ?? "未设置"}`);
        console.log(`Web 处理设备：${roles.webProcessor ?? "未设置"}`);
      }
      const { devices } = await client.devices();
      if (devices.length === 0) {
        console.log("还没有设备。");
        return;
      }
      for (const device of devices) {
        console.log(`- ${device.displayName}  ${device.deviceId}  ${device.platform}`);
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command("sync")
  .description("查看或立即拉取同步")
  .option("--now", "立即拉取")
  .action(async (opts: { now?: boolean }) => {
    try {
      const client = await connectDaemon();
      if (!opts.now) {
        const status = await client.status();
        console.log(
          status.sync.lastSyncAt
            ? `上次同步：${status.sync.lastSyncAt}`
            : "尚未同步。使用 you-brain sync --now 立即拉取。",
        );
        return;
      }
      const result = await client.sync();
      console.log(result.started ? `已开始同步 ${result.at}` : `未连接 Drive，未同步 ${result.at}`);
    } catch (error) {
      fail(error);
    }
  });

const remindersCommand = program.command("reminders").description("提醒相关操作");

remindersCommand
  .command("regenerate-digest")
  .description("按当前数据重新生成今天的早报（只在主设备执行，沿用原提醒）")
  .action(async () => {
    try {
      const client = await connectDaemon();
      if (!client.regenerateMorningDigest) throw new Error("当前 daemon 不支持重新生成早报");
      const result = await client.regenerateMorningDigest();
      console.log(`已重新生成 ${result.reminderId}`);
      console.log(result.text);
    } catch (error) {
      fail(error);
    }
  });

program
  .command("integrations")
  .description("列出、应用或撤销 MCP、CLI 注入和 skill")
  .argument("[action]", "list、apply 或 revoke", "list")
  .option("--yes", "逐项默认确认")
  .option("--only <ids>", "逗号分隔的客户端 id")
  .action(async (action: string, opts: { yes?: boolean; only?: string }) => {
    try {
      const only = opts.only?.split(",").map((item) => item.trim()).filter(Boolean);
      if (action === "list") {
        await listIntegrations(only);
        return;
      }
      if (action === "apply" || action === "revoke") {
        await applyIntegrations({
          yes: Boolean(opts.yes),
          intent: action === "revoke" ? "uninstall" : "install",
          ...(only ? { only } : {}),
        });
        return;
      }
      throw new CliError("integrations 的动作只能是 list、apply 或 revoke");
    } catch (error) {
      fail(error);
    }
  });

const brainhub = program.command("brainhub").description("BrainHub 迁移");
brainhub
  .command("restore")
  .description("从备份恢复 BrainHub 配置")
  .requiredOption("--backup <dir>", "备份目录")
  .action(async (opts: { backup: string }) => {
    try {
      await restoreBrainHub(opts.backup);
    } catch (error) {
      fail(error);
    }
  });

registerServiceCommand(program);
registerProtocolCommand(program);
registerRefCommand(program);
registerSendCommand(program);
registerMcpAuthCommand(program);

function parseCapabilities(text: string | undefined): DeviceCapability[] | undefined {
  if (text === undefined) return undefined;
  const allowed = new Set<DeviceCapability>(["capture", "refine", "consolidate"]);
  const parts = text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (parts.length === 0 || parts.some((item) => !allowed.has(item as DeviceCapability))) {
    throw new CliError("能力只能是 capture、refine、consolidate");
  }
  return parts as DeviceCapability[];
}

program
  .command("uninstall")
  .description("撤销接入、开机项，可选删除本地数据")
  .option("--yes", "不逐项确认")
  .option("--delete-data", "删除本地数据库和输出目录")
  .action(async (opts: { yes?: boolean; deleteData?: boolean }) => {
    try {
      await uninstall({ yes: Boolean(opts.yes), deleteData: Boolean(opts.deleteData) });
    } catch (error) {
      fail(error);
    }
  });

interface SetupCommandOptions {
  yes?: boolean;
  oauth?: string;
  clientId?: string;
  clientSecret?: string;
  driveRoot?: string;
  inheritBrainhub?: boolean;
  skipBrainhub?: boolean;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  source?: string[];
  /** 客户端列表；`--no-integrations` 时 commander 会把它设为 false。 */
  integrations?: string | false;
  backfill?: boolean;
  displayName?: string;
  server?: boolean;
}

function setupFlags(opts: SetupCommandOptions): SetupFlags {
  const argv = process.argv;
  const backfill = argv.includes("--no-backfill")
    ? false
    : argv.includes("--backfill")
      ? true
      : undefined;
  const integrations = typeof opts.integrations === "string" ? opts.integrations : undefined;
  const skipIntegrations = argv.includes("--no-integrations") || opts.integrations === false;
  return {
    yes: Boolean(opts.yes),
    inheritBrainhub: Boolean(opts.inheritBrainhub),
    skipBrainhub: Boolean(opts.skipBrainhub),
    sources: opts.source ?? [],
    ...(opts.oauth ? { oauth: opts.oauth } : {}),
    ...(opts.clientId ? { clientId: opts.clientId } : {}),
    ...(opts.clientSecret ? { clientSecret: opts.clientSecret } : {}),
    ...(opts.driveRoot ? { driveRoot: opts.driveRoot } : {}),
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(integrations !== undefined ? { integrations } : {}),
    ...(skipIntegrations ? { skipIntegrations: true } : {}),
    ...(backfill !== undefined ? { backfill } : {}),
    ...(opts.displayName ? { displayName: opts.displayName } : {}),
    ...(opts.server ? { role: "server" as const } : {}),
  };
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function printStatus(status: StatusResponse): void {
  console.log(`设备：${status.deviceId ?? "未知"}`);
  const account = status.drive.accountEmail ? `（${status.drive.accountEmail}）` : "";
  console.log(`Drive：${status.drive.reachable ? "可达" : "不可达"}${account}`);
  console.log(
    `同步：${status.sync.lastSyncAt ?? "尚未同步"}，待发送 ${status.sync.pendingOutbox}`,
  );
  console.log(`搜索：${status.search.documents} 篇${status.search.ready ? "" : "（索引未就绪）"}`);
  console.log(
    `提炼队列：${status.refine.pending}${status.refine.lastError ? `，最近错误：${status.refine.lastError}` : ""}`,
  );
  const consolidation =
    status.consolidation.status === "disabled"
      ? "未启用"
      : status.consolidation.status === "stale"
        ? "超过 1 天未沉淀"
        : (status.consolidation.lastFinishedAt ?? "尚未沉淀");
  console.log(`沉淀：${consolidation}`);
  for (const warning of status.warnings) console.log(`提示：${warning.message}`);
}

function printToday(today: TodayResponse): void {
  if (today.sessions.length === 0) {
    console.log("今天还没有会话");
    return;
  }
  console.log(`${today.date}（${today.timeZone}）`);
  for (const session of today.sessions) {
    console.log(`- ${session.title || "未命名"} [${session.source}]`);
    if (session.summary) console.log(`  ${session.summary}`);
    if (session.topicName) console.log(`  话题：${session.topicName}`);
  }
}

function printTopicList(topics: TopicListItem[]): void {
  if (topics.length === 0) {
    console.log("（无）");
    return;
  }
  for (const topic of topics) {
    console.log(`- ${topic.name}  ${topic.topicId}  ${topic.status}`);
    if (topic.summary) console.log(`  ${topic.summary}`);
  }
}

function printTopic(topic: TopicDetail): void {
  console.log(`${topic.name}  ${topic.zone}  ${topic.status}`);
  if (topic.summary) console.log(topic.summary);
  if (topic.nextStep) console.log(`下一步：${topic.nextStep}`);
  if (topic.sessions.length === 0) console.log("没有关联会话");
  for (const session of topic.sessions) {
    console.log(`- ${session.title || session.sessionKey} [${session.source}]`);
  }
}

async function serveLocalMcp(): Promise<void> {
  const platform = supportedPlatform();
  const paths = runtimePaths();
  const loaded = await loadLocalConfig({
    homeDir: homedir(),
    platform,
    env: process.env,
  });
  const opened = await openGoogleDrive({
    local: loaded.config,
    configFile: loaded.configFile,
    platform,
    interactive: false,
  });
  const drive = opened?.drive ?? unavailableDrive();
  const shared = await readConfig(join(paths.dataDir, "shared.json"), createDefaultSharedConfig(), parseSharedConfig);
  const roles = await readConfig(join(paths.dataDir, "roles.json"), createDefaultRoles(), parseRoles);
  const database = new Database(paths.stateFile, { create: true });
  database.exec("PRAGMA busy_timeout = 5000");
  const store = new SqliteStore(paths.stateFile);
  const search = new SearchService({
    drive: {
      changes: (query) => drive.changes(query),
      searchText: (query) => drive.searchText(query),
      async read(id: string) {
        const object = await drive.read(id);
        return { bytes: object.bytes };
      },
    },
    embedder: quietEmbedder,
    // Keyword ranking only: this process has no model, so the stored vectors stay on disk.
    queryVectors: false,
    database,
    scope: () =>
      inboxScopePrefixes({
        device: loaded.config.displayName,
        includeWeb: resolveWebProcessor(roles) === loaded.config.deviceId,
      }),
  });
  await serveMcp(
    createLocalMcpServices({
      store,
      search,
      drive,
      portraitDir: paths.portraitDir,
      dataDir: paths.dataDir,
      wikiDir: join(paths.outputDir, WIKI_TOPICS_DIR),
      zone: {
        timeZone: roles.timezone,
        activeLimit: shared.topics.activeLimit,
        historyDays: shared.topics.historyDays,
      },
    }),
  );
}

const quietEmbedder: Embedder = {
  model: "local",
  revision: "0",
  dimensions: 384,
  embedQuery() {
    return Promise.reject(new Error("搜索索引由 daemon 刷新"));
  },
  embedPassages() {
    return Promise.reject(new Error("搜索索引由 daemon 刷新"));
  },
};

function unavailableDrive(): DrivePort {
  const fail = (): Promise<never> =>
    Promise.reject(new YouBrainError("AUTH_REQUIRED", "尚未登录 Google Drive，无法读取会话原文"));
  return {
    list: fail,
    searchText: fail,
    changes: fail,
    startPageToken: fail,
    create: fail,
    put: fail,
    update: fail,
    upsert: fail,
    read: fail,
    readPath: fail,
    findByPath: fail,
    findByAppProperty: fail,
    ensureFolder: fail,
    rename: fail,
    move: fail,
    trash: fail,
    quota: fail,
  };
}

async function readConfig<T>(path: string, fallback: T, parse: (input: unknown) => T): Promise<T> {
  if (!existsSync(path)) return fallback;
  return parse(JSON.parse(await readFile(path, "utf8")) as unknown);
}

const TOP_COMMANDS = new Set([
  "daemon",
  "embed-worker",
  "rd-host",
  "native-check",
  "mcp",
  "setup",
  "status",
  "today",
  "topics",
  "integrations",
  "brainhub",
  "service",
  "ref",
  "uninstall",
]);

/** First real subcommand. A compiled binary's argv includes the bunfs entry path. */
function invokedCommand(): string | undefined {
  return process.argv.find((arg) => TOP_COMMANDS.has(arg));
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  fail(error);
}
// Bun 的 fetch 会保持到 daemon 的连接（服务端 idleTimeout 为 0），
// 查询命令打完日志后进程不会自己退出。
// mcp 要一直占住 stdin。这里退出会在 initialize 写出之前把进程杀掉。
const command = invokedCommand();
// mcp、embed-worker 和 rd-host 占着 stdin。这里退出会在它们写完响应之前把进程杀掉。
if (command !== "mcp" && command !== "embed-worker" && command !== "rd-host") {
  process.exit(0);
}
