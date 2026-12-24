import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  createDefaultSharedConfig,
  parseRoles,
  parseSharedConfig,
  type SharedConfig,
} from "@you-brain/protocol";
import { getLlmApiKey, resolveSecretBackend } from "@you-brain/core/auth";
import {
  PORTRAIT_TURNS_CURSOR,
  TWIN_LAYERS,
  bumpVersion,
  changedLayers,
  checkCodingRules,
  checkTwin,
  compareCodingCandidate,
  createDrivePortrait,
  evaluateTwin,
  formatEvalReport,
  withLiveProposals,
  localDayKey,
  normalizeProjectsTwin,
  parseTurnCursor,
  readTwinSessions,
  rebuildTwin,
  recordTwinEval,
  tidyProjects,
  reviewCodingProposals,
  reviewProbes,
  seedCodingTwin,
  twinCrossLayerProblems,
  twinEvalLog,
  twinStandardProblems,
  twinVersion,
  withHeader,
  withProjectsPointer,
  type TwinLayer,
  type TwinSessionRow,
} from "@you-brain/core/consolidate";
import { openGoogleDrive } from "@you-brain/core/daemon";
import { isProcessAlive } from "@you-brain/core/http";
import { createLlmBackend } from "@you-brain/core/llm";
import { memorySensitiveKinds } from "@you-brain/core/memory";
import { SqliteStore } from "@you-brain/core/store";
import {
  WIKI_TOPICS_DIR,
  publishedTopicPage,
  buildTopicPage,
  redactTopicPage,
  collectTopicPageInput,
  renderTopicPage,
  renderTopicPageRefs,
  topicPageStem,
} from "@you-brain/core/wiki";
import {
  applyClientIntegrations,
  planClientIntegrations,
  planClientUninstall,
  type IntegrationPlanItem,
} from "@you-brain/core/clients";
import { restoreBrainHubMigration } from "@you-brain/core/migrate";
import {
  FilePortraitConsentStore,
  PortraitService,
  grantIntegrationConsent,
  portraitConsentPath,
  revokeIntegrationConsent,
  syncSplitProjectFilesFromLocal,
  type PortraitStore,
} from "@you-brain/core/portrait";
import type { SessionSource } from "@you-brain/core";
import { SESSION_SOURCES, loadLocalConfig, writeFileAtomic } from "@you-brain/core";

import { CliError, runtimePaths, supportedPlatform } from "./env.js";
import { createRuntimeServiceManager } from "./service/manager.js";
import { serviceUnitPath } from "./service/paths.js";

export async function listIntegrations(only: string[] | undefined): Promise<void> {
  const plan = await planClientIntegrations({
    homeDir: homedir(),
    managedStatePath: managedStatePath(),
    ...(only ? { clients: parseClients(only) } : {}),
  });
  if (plan.items.length === 0) {
    console.log("没有检测到 AI 工具接入。");
    return;
  }
  for (const item of plan.items) console.log(line(item));
}

export async function applyIntegrations(options: {
  yes: boolean;
  only?: string[];
  intent: "install" | "uninstall";
}): Promise<void> {
  const homeDir = homedir();
  const managedStatePathValue = managedStatePath();
  const plan =
    options.intent === "uninstall"
      ? await planClientUninstall({
          homeDir,
          managedStatePath: managedStatePathValue,
          ...(options.only ? { clients: parseClients(options.only) } : {}),
        })
      : await planClientIntegrations({
          homeDir,
          managedStatePath: managedStatePathValue,
          ...(options.only ? { clients: parseClients(options.only) } : {}),
        });
  const selected: string[] = [];
  for (const item of plan.items) {
    console.log(line(item));
    if (item.action === "unchanged" || item.action === "skipped") continue;
    if (options.yes || (await confirm(`${options.intent === "uninstall" ? "撤销" : "应用"} ${item.id}？`))) {
      selected.push(item.id);
    }
  }
  const result = await applyClientIntegrations({
    homeDir,
    plan,
    selectedIds: selected,
    managedStatePath: managedStatePathValue,
  });
  if (selected.length > 0) {
    const paths = runtimePaths();
    const store = new FilePortraitConsentStore(portraitConsentPath(paths.dataDir));
    if (options.intent === "uninstall") {
      await revokeIntegrationConsent(store, selected);
    } else {
      await grantIntegrationConsent(store, selected, codingVariantPath(paths.dataDir));
    }
  }
  console.log(`完成 ${result.applied.length} 项，跳过 ${result.skipped.length} 项`);
}

function codingVariantPath(dataDir: string): string {
  return (
    readLocalShared(dataDir).portrait.variants.find((variant) => variant.id === "coding")?.path ??
    "digital-twin/JOHN-TWIN-coding.md"
  );
}

function readLocalShared(dataDir: string): SharedConfig {
  const file = join(dataDir, "shared.json");
  if (!existsSync(file)) return createDefaultSharedConfig();
  try {
    return parseSharedConfig(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    return createDefaultSharedConfig();
  }
}

/** Drive portrait and model for maintenance commands, without the daemon. */
async function openDrivePortrait(timeoutSeconds: number) {
  const opened = await openDrivePortraitOnly();
  const llm = await createLlmBackend({
    config: opened.shared.llm,
    getApiKey: (provider) => getLlmApiKey(provider, { platform: opened.platform, backend: opened.secretBackend }),
    dataDir: opened.dataDir,
    env: process.env,
    homeDir: homedir(),
    timeoutMs: timeoutSeconds * 1000,
  });
  return { llm, portrait: opened.portrait, day: opened.day };
}

/** Drive portrait without a model, for read-only commands that must work with no model configured. */
async function openDrivePortraitOnly() {
  const platform = supportedPlatform();
  const homeDir = homedir();
  const loaded = await loadLocalConfig({ homeDir, platform, env: process.env });
  const dataDir = loaded.paths.dataDir;
  const secretBackend = resolveSecretBackend({ env: process.env, dataDir, role: loaded.config.role });
  const shared = readLocalShared(dataDir);
  const rolesFile = join(dataDir, "roles.json");
  const roles = parseRoles(existsSync(rolesFile) ? (JSON.parse(readFileSync(rolesFile, "utf8")) as unknown) : {});
  const opened = await openGoogleDrive({
    local: loaded.config,
    configFile: loaded.configFile,
    platform,
    interactive: false,
    secretBackend,
  });
  if (!opened) {
    throw new CliError("打不开 Google Drive：未登录，或当前运行的不是内置官方 OAuth 凭据的构建");
  }
  const drive = opened.drive;
  const memoryPortraitRecords = new Map<string, Parameters<PortraitStore["upsertPortrait"]>[0]>();
  const localService = new PortraitService({
    drive,
    store: {
      getPortrait: (variant) => memoryPortraitRecords.get(variant) ?? null,
      upsertPortrait: (record) => {
        memoryPortraitRecords.set(record.variant, record);
      },
    },
    paths: loaded.paths,
    config: {
      variants: shared.portrait.variants,
      snapshotPattern: shared.portrait.snapshotPattern,
    },
    driveRoot: opened.config.driveRoot,
    consent: new FilePortraitConsentStore(portraitConsentPath(dataDir)),
    homeDir,
    managedStatePath: join(dataDir, "managed-blocks.json"),
  });
  const portrait = createDrivePortrait({
    drive,
    service: localService,
    driveRoot: opened.config.driveRoot,
    config: () => ({
      variants: shared.portrait.variants,
      snapshotPattern: shared.portrait.snapshotPattern,
    }),
    events: () => [],
    sessions: (day) => {
      const snapshot = readSessionSnapshot(loaded.paths.stateFile);
      return readTwinSessions({
        drive,
        sessions: snapshot.rows,
        timeZone: roles.timezone,
        day,
        seenTurns: snapshot.seenTurns,
      });
    },
  });
  return { portrait, day: localDayKey(new Date(), roles.timezone), shared, platform, secretBackend, dataDir };
}

/** Session rows and turn cursor from the daemon's database, opened read-only so a running daemon is not disturbed. */
function readSessionSnapshot(stateFile: string): { rows: TwinSessionRow[]; seenTurns: Record<string, number> } {
  if (!existsSync(stateFile)) return { rows: [], seenTurns: {} };
  const db = new Database(stateFile, { readonly: true });
  try {
    const rows = db
      .query<
        {
          session_key: string;
          title: string;
          file_id: string | null;
          updated_at: string | null;
          msg_count: number;
          refined_up_to: number;
          topic_id: string | null;
        },
        []
      >(
        "SELECT session_key, title, file_id, updated_at, msg_count, refined_up_to, topic_id FROM sessions",
      )
      .all()
      .map((row) => ({
        sessionKey: row.session_key,
        title: row.title,
        fileId: row.file_id,
        updatedAt: row.updated_at,
        msgCount: row.msg_count,
        refinedUpTo: row.refined_up_to,
        topicId: row.topic_id,
      }));
    const cursorRow = db
      .query<{ value: string }, [string]>("SELECT value FROM cursors WHERE key = ?")
      .get(PORTRAIT_TURNS_CURSOR);
    return { rows, seenTurns: parseTurnCursor(cursorRow?.value ?? null) };
  } finally {
    db.close();
  }
}

/** Run the twin eval now and prepend the result to the Drive changelog. */
export async function evaluatePortrait(options: { timeoutSeconds: number; newProbes: number }): Promise<void> {
  const { llm, portrait, day } = await openDrivePortrait(options.timeoutSeconds);
  console.log("开始评测：出新题放进待审，再让当前分身、出题前的分身、两组对照各作答三轮并判分");
  const result = await evaluateTwin({ llm, portrait, day, newProbes: options.newProbes });
  if (!result) throw new CliError("Drive 上缺少人格分身或编码分身，无法评测");
  if (result.current.twin.total === 0) {
    console.log(`题库里还没有过目过的题。待审 ${result.pending} 道，用 you-brain portrait-probes 过目`);
    return;
  }
  const log = twinEvalLog(day, result);
  await portrait.appendChangelog(log);
  console.log(log);
  const record = await recordTwinEval({ llm, portrait, day, result });
  if (record) {
    const { proposals, persona, drop } = record.drafted;
    console.log(`\n${formatEvalReport(record.report)}`);
    if (proposals.length + persona.length + drop.length > 0) {
      console.log(
        `\n新起草：编码提案 ${proposals.length} 条，人格修正建议 ${persona.length} 条，建议丢掉的题 ${drop.length} 道。在数字分身页处理`,
      );
    }
  }
}

/**
 * Recheck each coding rule against an assistant that never read the twin. Rules it follows anyway become
 * removal proposals. Run it after switching to a newer model; the daily run does it monthly and on a model change.
 */
export async function checkPortraitCodingRules(options: { timeoutSeconds: number }): Promise<void> {
  const { llm, portrait, day } = await openDrivePortrait(options.timeoutSeconds);
  console.log("开始检查：为每条编码规则出一道情境题，让不读分身的助手最多作答三轮并判分");
  const result = await checkCodingRules({ llm, portrait, day });
  if (!result) throw new CliError("Drive 上缺少编码分身，无法检查");
  for (const item of result.results) {
    console.log(`\n${item.absorbed ? "已吸收" : "仍需要"} ${item.line}`);
    if (item.situation !== "") console.log(`  情境：${item.situation}\n  基线回答：${item.answer || "—"}`);
  }
  console.log(
    `\n模型 ${result.model}：${result.results.length} 条里 ${result.results.filter((item) => item.absorbed).length} 条已被吸收；新起草删除提案 ${result.proposed.length} 条${result.proposed.length > 0 ? "，用 you-brain portrait-proposals 审核" : ""}`,
  );
}

/** Score the scored probes with the live coding layer and a candidate file, side by side; writes nothing. */
export async function comparePortraitCoding(options: { timeoutSeconds: number; candidatePath: string }): Promise<void> {
  const candidate = withProjectsPointer(readFileSync(options.candidatePath, "utf8"));
  const problems = twinStandardProblems("coding", candidate);
  if (problems.length > 0) throw new CliError(`候选编码分身未通过质量检查：${problems.join("；")}`);
  // 候选全文会发给模型，先按写入 Drive 的同一套规则拦敏感信息。
  const hits = checkTwin({ full: "", coding: candidate, projects: "" }, new Set()).scanHits;
  if (hits.length > 0) throw new CliError(`候选编码分身包含疑似敏感信息：${hits.join("、")}`);
  const { llm, portrait } = await openDrivePortrait(options.timeoutSeconds);
  console.log("开始对比：当前分身和候选编码分身各用题库作答三轮并判分，不写入任何记录");
  const result = await compareCodingCandidate({ llm, portrait, candidate });
  if (!result) throw new CliError("Drive 上缺少人格分身或编码分身，无法对比");
  if (result.current.total === 0) {
    console.log("题库里还没有过目过的题，无法对比");
    return;
  }
  const line = (label: string, score: { pass: number; total: number; failed: string[] }, bytes: number) =>
    `${label}：${score.pass}/${score.total}（coding ${bytes} 字节）${score.failed.length > 0 ? `，答错 ${score.failed.join("、")}` : ""}`;
  console.log(line("当前", result.current, result.sizes.current));
  console.log(line("候选", result.candidate, result.sizes.candidate));
}

/** Print the latest eval run in detail; before any run is recorded, list the scored probes. Read-only. */
export async function showPortraitEvalReport(options: { all: boolean }): Promise<void> {
  const { portrait } = await openDrivePortraitOnly();
  const stored = portrait.evalReport ? await portrait.evalReport() : null;
  const report = stored ? withLiveProposals(stored, portrait.codingProposals ? await portrait.codingProposals() : []) : null;
  if (report) {
    console.log(formatEvalReport(report));
    if (!options.all) return;
  } else {
    console.log("还没有记录过评测明细（新版评测跑过一次后才有）。下面是题库里的正式题：");
  }
  const probes = await portrait.probes();
  if (probes.length === 0) {
    console.log("题库里还没有正式题");
    return;
  }
  console.log(`\n题库 ${probes.length} 道：`);
  for (const probe of probes) {
    const row = report?.probes.find((item) => item.id === probe.id);
    const mark = row ? (row.twin ? "答对" : "答错") : "未计分";
    console.log(
      `\n${probe.id}（${probe.layer === "coding" ? "编码" : "人格"}${probe.day ? `，${probe.day} 出题` : ""}，${mark}）`,
    );
    console.log(`  情境：${probe.situation}`);
    console.log(`  你的反应：${probe.expect}`);
  }
}

/** Show each probe waiting for review and move the kept ones into the scored set. */
export async function reviewPortraitProbes(): Promise<void> {
  if (!process.stdin.isTTY) throw new CliError("当前不是交互终端，无法逐题过目");
  const { portrait } = await openDrivePortrait(60);
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await reviewProbes({
      portrait,
      decide: async (probe) => {
        console.log(`\n${probe.id}（${probe.layer === "coding" ? "编码" : "人格"}${probe.day ? `，${probe.day} 出题` : ""}）`);
        console.log(`  情境：${probe.situation}`);
        console.log(`  你的反应：${probe.expect}`);
        const answer = (await rl.question("保留这道题？[y 保留 / n 丢掉 / 回车跳过] ")).trim().toLowerCase();
        return answer === "y" ? true : answer === "n" ? false : null;
      },
    });
    if (result.kept + result.dropped + result.left === 0) {
      console.log("没有待审的题");
      return;
    }
    console.log(`\n保留 ${result.kept} 道，丢掉 ${result.dropped} 道，还有 ${result.left} 道待审`);
  } finally {
    rl.close();
  }
}

/** Rebuild the three twin layers on Drive from the current files, without the daemon. */
export async function rebuildPortrait(options: { timeoutSeconds: number }): Promise<void> {
  const { llm, portrait, day } = await openDrivePortrait(options.timeoutSeconds);
  const result = await rebuildTwin({
    llm,
    portrait,
    day,
    log: (line) => console.log(line),
  });
  console.log(
    `已重建为 v${result.version}：full ${result.sizes.full} 字节，coding ${result.sizes.coding} 字节，projects 最大小节 ${result.sizes.maxSection} 字节，共 ${result.claims} 条主张`,
  );
  for (const warning of result.warnings) console.log(`提示：${warning}`);
}

/** Fold same-system projects together and compact them. Previews the plan unless `apply` is set. */
export async function tidyPortraitProjects(options: { timeoutSeconds: number; apply: boolean }): Promise<void> {
  const { llm, portrait, day } = await openDrivePortrait(options.timeoutSeconds);
  const result = await tidyProjects({
    llm,
    portrait,
    day,
    apply: options.apply,
    log: (line) => console.log(line),
  });
  if (!options.apply) {
    console.log(
      result.merges.length === 0
        ? "没有可归并的项目"
        : `预览：${result.merges.length} 组归并，项目数 ${result.groups.before} → ${result.groups.after}。确认无误后加 --apply 执行`,
    );
    return;
  }
  console.log(
    result.version === null
      ? "项目决定没有变化"
      : `已写回 v${result.version}：项目 ${result.groups.before} → ${result.groups.after}，整理了 ${result.tidied.length} 个项目`,
  );
  for (const warning of result.warnings) console.log(`提示：${warning}`);
}

/** Review pending coding-rule proposals interactively and merge approved ones into Drive `coding.md`. */
export async function reviewPortraitProposals(): Promise<void> {
  const { portrait, day } = await openDrivePortrait(60);
  if (!portrait.codingProposals) {
    console.log("当前没有启用编码提案存储。");
    return;
  }
  const pending = await portrait.codingProposals();
  if (pending.length === 0) {
    console.log("没有待确认的编码规则提案。");
    return;
  }
  if (!process.stdin.isTTY) {
    for (const item of pending) {
      console.log(`${item.id} [${item.section}] (${item.action})\n  ${item.proposedLine}\n  原因：${item.reason}`);
    }
    return;
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await reviewCodingProposals({
      portrait,
      day,
      decide: async (proposal) => {
        const kind = { add: "新增规则", replace: "替换已有规则", remove: "删除规则" }[proposal.action];
        console.log(`\n${proposal.id} · ${proposal.section} · ${kind}（${proposal.day}）`);
        if (proposal.action === "remove") {
          console.log(`  要删的规则：${proposal.proposedLine}`);
        } else {
          if (proposal.targetLine) console.log(`  原规则：${proposal.targetLine}`);
          console.log(`  新规则：${proposal.proposedLine}`);
        }
        console.log(`  理  由：${proposal.reason}`);
        const answer = (
          await rl.question(
            proposal.action === "remove"
              ? "操作？[y 删掉这条 / e 改写后保留 / n 保留原样 / 回车跳过] "
              : "操作？[y 合入 / e 修改后合入 / n 忽略删除 / 回车跳过] ",
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "y") return { action: "approve" };
        if (answer === "n") return { action: "reject" };
        if (answer === "e") {
          const edited = (await rl.question("输入修改后的完整规则行：")).trim();
          return edited === "" ? { action: "skip" } : { action: "approve", editedLine: edited };
        }
        return { action: "skip" };
      },
    });
    console.log(
      `\n已合入 ${result.approved} 条${result.version ? `（新版本 v${result.version}）` : ""}，忽略 ${result.rejected} 条，剩余 ${result.left} 条待审`,
    );
    if (result.blocked.length > 0) {
      console.log(
        `${result.blocked.join("、")} 合入后规则数会超过上限，已留在待审；请改成替换已有规则（e 修改后合入），或先忽略低价值提案`,
      );
    }
    if (result.stale.length > 0) {
      console.log(`${result.stale.join("、")} 要删的规则已经不在编码分身里（可能已被改写），提案已移除`);
    }
  } finally {
    rl.close();
  }
}

/** Seed Drive `coding.md` from a hand-crafted `AGENTS.md` or `CLAUDE.md` baseline. */
export async function seedPortraitCoding(options: { fromPath?: string }): Promise<void> {
  const homeDir = homedir();
  const candidates = options.fromPath
    ? [options.fromPath]
    : [join(homeDir, ".codex", "AGENTS.md"), join(homeDir, ".claude", "CLAUDE.md")];
  const sourcePath = candidates.find((candidate) => existsSync(candidate));
  if (!sourcePath) {
    throw new CliError(`找不到手写编码规范文件：${candidates.join(" 或 ")}`);
  }
  const sourceMarkdown = readFileSync(sourcePath, "utf8");
  const { portrait, day } = await openDrivePortrait(60);
  const saved = await seedCodingTwin({ portrait, sourceMarkdown, day });
  console.log(`已从 ${sourcePath} 生成编码分身 v${saved.version}（${saved.bytes} 字节）并同步到 Drive`);
}

/**
 * Validate local `~/.you-brain/portrait/{full,coding,projects}.md` against twin budgets,
 * standards, and secret scanners, push changed layers to Drive with backup + version bump,
 * and refresh local split project files and consented CLI coding blocks.
 */
export async function publishLocalPortrait(options: { note?: string; dryRun?: boolean } = {}): Promise<void> {
  const paths = runtimePaths();
  const { portrait, day } = await openDrivePortrait(60);
  const remote = await portrait.read();
  const before = {
    full: remote.full?.text ?? "",
    coding: remote.coding?.text ?? "",
    projects: remote.projects?.text ?? "",
  };
  const readLocal = (layer: TwinLayer, fallback: string): string => {
    const filePath = join(paths.portraitDir, `${layer}.md`);
    return existsSync(filePath) ? readFileSync(filePath, "utf8") : fallback;
  };
  const after = {
    full: readLocal("full", before.full),
    coding: withProjectsPointer(readLocal("coding", before.coding)),
    projects: normalizeProjectsTwin(readLocal("projects", before.projects)),
  };
  const changed = changedLayers(before, after);
  if (changed.size === 0 && options.dryRun) {
    console.log("预演：本地数字分身与 Drive 一致，没有要同步的层");
    return;
  }
  if (changed.size === 0) {
    await syncSplitProjectFilesFromLocal(paths.portraitDir);
    console.log("本地数字分身与 Drive 一致，已刷新本地 projects/ 拆分子文件。");
    return;
  }
  const check = checkTwin(after, changed, before);
  for (const layer of ["full", "coding"] as const) {
    if (changed.has(layer)) check.blocking.push(...twinStandardProblems(layer, after[layer]));
  }
  if (changed.has("full") || changed.has("coding")) {
    check.blocking.push(...twinCrossLayerProblems(after.full, after.coding));
  }
  if (check.blocking.length > 0) {
    throw new CliError(`数字分身未通过质量检查：${check.blocking.join("；")}`);
  }
  if (check.scanHits.length > 0) {
    throw new CliError(`数字分身包含疑似敏感信息：${check.scanHits.join("、")}`);
  }
  const nextVersion = bumpVersion(twinVersion(before), "minor");
  const layers = TWIN_LAYERS.filter((layer) => changed.has(layer));
  if (options.dryRun) {
    console.log(
      `预演：会同步为 v${nextVersion}，变更层 ${layers.join("、")}（full ${check.sizes.full} B，coding ${check.sizes.coding} B），未写入 Drive`,
    );
    for (const warning of check.warnings) console.log(`提示：${warning}`);
    return;
  }
  const summary = options.note?.trim() || `同步本地修订：${layers.join("、")}`;
  const changelog = [
    `## v${nextVersion} · ${day}`,
    `- ${summary}`,
    `- 体积：full ${check.sizes.full} 字节，coding ${check.sizes.coding} 字节，projects 最大小节 ${check.sizes.maxSection} 字节`,
  ].join("\n");
  await portrait.save({
    day,
    version: nextVersion,
    files: layers.map((layer) => ({
      layer,
      text: withHeader(layer, after[layer], nextVersion, day),
      previous: remote[layer],
    })),
    changelog,
  });
  console.log(
    `已同步数字分身 v${nextVersion}（变更层：${layers.join("、")}）：full ${check.sizes.full} B，coding ${check.sizes.coding} B`,
  );
  for (const warning of check.warnings) console.log(`提示：${warning}`);
}

export async function restoreBrainHub(backupDir: string): Promise<void> {
  const result = await restoreBrainHubMigration({ backupDir });
  console.log(`已恢复 ${result.restored.length} 项 BrainHub 配置`);
}

export async function uninstall(options: { yes: boolean; deleteData: boolean }): Promise<void> {
  const homeDir = homedir();
  const paths = runtimePaths();
  await applyIntegrations({
    yes: options.yes,
    intent: "uninstall",
  });
  const removed = await removeStartupItems(homeDir);
  for (const path of removed) console.log(`已删除开机项 ${path}`);
  if (!options.deleteData) {
    console.log("本地数据仍保留。加上 --delete-data 可删除。");
    return;
  }
  if (!options.yes) {
    const accepted = await confirm("删除本地数据库、配置和输出目录？此操作不能撤销。");
    if (!accepted) {
      console.log("已保留本地数据。");
      return;
    }
  }
  assertDaemonStopped(paths.lockFile);
  await rm(paths.dataDir, { recursive: true, force: true });
  await rm(paths.outputDir, { recursive: true, force: true });
  console.log("已删除本地数据。");
}

function assertDaemonStopped(lockFile: string): void {
  if (!existsSync(lockFile)) return;
  let pid: number | null = null;
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: unknown };
    pid = typeof parsed.pid === "number" ? parsed.pid : null;
  } catch {
    pid = null;
  }
  if (pid !== null && isProcessAlive(pid)) {
    throw new CliError(`you-brain daemon 正在运行（pid ${pid}）。请先停止再删除数据。`);
  }
}

async function removeStartupItems(homeDir: string): Promise<string[]> {
  const ordered = [serviceUnitPath("darwin", homeDir), serviceUnitPath("linux", homeDir)];
  const present = new Set(ordered.filter((path) => existsSync(path)));
  if ((process.platform === "darwin" || process.platform === "linux") && present.size > 0) {
    try {
      const manager = createRuntimeServiceManager({
        homeDir,
        platform: process.platform,
      });
      await manager.uninstall();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`停止开机服务失败：${message}`);
    }
  }
  const removed: string[] = [];
  for (const path of ordered) {
    if (!present.has(path)) continue;
    if (existsSync(path)) await rm(path, { force: true });
    removed.push(path);
  }
  return removed;
}

function managedStatePath(): string {
  return join(runtimePaths().dataDir, "managed-blocks.json");
}

function parseClients(ids: string[]): SessionSource[] {
  const known = new Set<string>(SESSION_SOURCES);
  for (const id of ids) {
    if (!known.has(id)) throw new CliError(`未知客户端：${id}`);
  }
  return ids as SessionSource[];
}

function line(item: IntegrationPlanItem): string {
  const where = item.path ? ` ${item.path}` : "";
  const warning = item.warning ? `（${item.warning}）` : "";
  return `${item.id}  ${item.action}${where}${warning}`;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new CliError(`当前不是交互终端，无法确认：${question}。请加上 --yes。`);
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim();
    return answer === "y" || answer === "Y" || answer === "yes" || answer === "是";
  } finally {
    rl.close();
  }
}

/**
 * Builds topic pages (docs/记忆系统设计.md 第 5 节) for the named topics, or for the
 * `top` topics with the most conclusions. Each page goes to `~/.you-brain/wiki/topics/`
 * and, unless `dryRun`, to Drive `wiki/topics/`. A page that still fails its checks after
 * the fix-up call is not written.
 */
/** The superseded refs saved next to a draft; null when there is no such file (older drafts). */
function readDraftSuperseded(file: string): string[] | null {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { superseded?: unknown };
    return Array.isArray(parsed.superseded) ? parsed.superseded.filter((item): item is string => typeof item === "string") : null;
  } catch {
    return null;
  }
}

export async function buildWikiTopicPages(options: {
  topics: readonly string[];
  top: number;
  dryRun: boolean;
  timeoutSeconds: number;
  /** Overrides the configured model name (same provider) for this run. */
  model?: string;
  /** Re-check the pages already on this machine (mask IPs and local paths) and publish them again, without the model. */
  republish?: boolean;
  /** Start from the draft a failed run left on this machine and only fix it, not re-read every batch. */
  fromDraft?: boolean;
}): Promise<void> {
  const platform = supportedPlatform();
  const homeDir = homedir();
  const loaded = await loadLocalConfig({ homeDir, platform, env: process.env });
  const dataDir = loaded.paths.dataDir;
  const secretBackend = resolveSecretBackend({ env: process.env, dataDir, role: loaded.config.role });
  const shared = readLocalShared(dataDir);
  if (options.republish) {
    await republishTopicPages({ loaded, platform, secretBackend, dryRun: options.dryRun });
    return;
  }
  const store = new SqliteStore(loaded.paths.stateFile);
  const all = {
    topics: store.listTopics(),
    conclusions: store.listConclusions(),
    todos: store.listTodos(),
  };
  store.close();

  const live = all.topics.filter((topic) => topic.mergedInto === null);
  const wanted: string[] = [];
  if (options.topics.length > 0) {
    for (const name of options.topics) {
      const key = name.trim().toLowerCase();
      const hit = all.topics.find(
        (topic) =>
          topic.topicId === name ||
          topic.name.toLowerCase() === key ||
          topic.aliases.some((alias) => alias.toLowerCase() === key),
      );
      if (!hit) throw new CliError(`找不到话题「${name}」`);
      wanted.push(hit.topicId);
    }
  } else {
    const counts = new Map<string, number>();
    for (const topic of live) {
      const page = collectTopicPageInput({ topicId: topic.topicId, ...all });
      if (page) counts.set(page.topic.topicId, page.conclusions.length);
    }
    wanted.push(
      ...[...counts.entries()]
        .sort((left, right) => right[1] - left[1])
        .slice(0, options.top)
        .map(([topicId]) => topicId),
    );
  }

  const llm = await createLlmBackend({
    config: options.model ? { ...shared.llm, model: options.model } : shared.llm,
    getApiKey: (provider) => getLlmApiKey(provider, { platform, backend: secretBackend }),
    dataDir,
    env: process.env,
    homeDir,
    timeoutMs: options.timeoutSeconds * 1000,
  });
  const opened = options.dryRun
    ? null
    : await openGoogleDrive({
        local: loaded.config,
        configFile: loaded.configFile,
        platform,
        interactive: false,
        secretBackend,
      });
  if (!options.dryRun && !opened) {
    throw new CliError("打不开 Google Drive：未登录，或当前运行的不是内置官方 OAuth 凭据的构建；可加 --dry-run 只写本机");
  }

  const day = new Date().toISOString().slice(0, 10);
  const localDir = join(loaded.paths.outputDir, WIKI_TOPICS_DIR);
  let failed = 0;
  for (const topicId of [...new Set(wanted)]) {
    const page = collectTopicPageInput({ topicId, ...all });
    if (!page || page.conclusions.length === 0) {
      console.log(`跳过：${topicId} 没有结论`);
      continue;
    }
    console.log(`「${page.topic.name}」：${page.conclusions.length} 条结论，${page.openTodos.length} 项开放待办`);
    const stem = topicPageStem(page.topic.topicId);
    const draft = join(localDir, `${stem}.draft.md`);
    const draftState = join(localDir, `${stem}.draft.json`);
    let resume: { body: string; superseded: string[] | null } | undefined;
    if (options.fromDraft) {
      const published = join(localDir, `${stem}.md`);
      const publishedRefs = join(localDir, `${stem}.refs.json`);
      if (existsSync(draft)) {
        resume = { body: readFileSync(draft, "utf8"), superseded: readDraftSuperseded(draftState) };
        console.log(`  从草稿继续${resume.superseded === null ? "（被取代编号没有保存，按「已推翻」重建）" : ""}`);
      } else if (existsSync(published) && existsSync(publishedRefs)) {
        // No draft: revise the published page against the current checks.
        const page = publishedTopicPage(readFileSync(published, "utf8"), readFileSync(publishedRefs, "utf8"));
        if (!page) {
          console.log(`  跳过：读不出已发布的页面 ${published}`);
          continue;
        }
        resume = page;
        console.log(`  从已发布的页面继续（${page.superseded.length} 条已被取代）`);
      } else {
        console.log(`  跳过：没有草稿，也没有已发布的页面`);
        continue;
      }
    }
    const result = await buildTopicPage({ llm, page, ...(resume ? { resume } : {}), log: (line) => console.log(line) });
    if (result.problems.length > 0) {
      failed += 1;
      // Kept on this machine only, so the calls are not wasted when the page is close:
      // `--from-draft` picks it up with its superseded list.
      await writeFileAtomic(draft, `${result.body}\n`);
      await writeFileAtomic(draftState, `${JSON.stringify({ superseded: result.superseded })}\n`);
      console.log(`  未发布：${result.problems.join("；")}。草稿留在 ${draft}，可用 --from-draft 接着修`);
      continue;
    }
    const refsFile = `${stem}.refs.json`;
    const markdown = renderTopicPage({ page, result, day, refsFile });
    const refs = renderTopicPageRefs({ page, result, day });
    await writeFileAtomic(join(localDir, `${stem}.md`), markdown);
    await writeFileAtomic(join(localDir, refsFile), refs);
    if (opened) {
      await opened.drive.ensureFolder(WIKI_TOPICS_DIR);
      await opened.drive.upsert({ path: `${WIKI_TOPICS_DIR}/${stem}.md`, bytes: Buffer.from(markdown, "utf8"), mimeType: "text/markdown" });
      await opened.drive.upsert({ path: `${WIKI_TOPICS_DIR}/${refsFile}`, bytes: Buffer.from(refs, "utf8"), mimeType: "application/json" });
    }
    await rm(draft, { force: true });
    await rm(draftState, { force: true });
    console.log(
      `  已写入 ${join(localDir, `${stem}.md`)}${opened ? " 与 Drive" : ""}：${Buffer.byteLength(markdown, "utf8")} 字节，${result.superseded.length} 条结论被取代，调用模型 ${result.calls} 次`,
    );
  }
  if (failed > 0) throw new CliError(`${failed} 个话题页没有通过检查，未写入`);
}

async function republishTopicPages(input: {
  loaded: Awaited<ReturnType<typeof loadLocalConfig>>;
  platform: ReturnType<typeof supportedPlatform>;
  secretBackend: ReturnType<typeof resolveSecretBackend>;
  dryRun: boolean;
}): Promise<void> {
  const localDir = join(input.loaded.paths.outputDir, WIKI_TOPICS_DIR);
  const names = existsSync(localDir)
    ? readdirSync(localDir).filter((name) => name.endsWith(".md") && !name.endsWith(".draft.md"))
    : [];
  if (names.length === 0) {
    console.log("本机还没有话题页");
    return;
  }
  const opened = input.dryRun
    ? null
    : await openGoogleDrive({
        local: input.loaded.config,
        configFile: input.loaded.configFile,
        platform: input.platform,
        interactive: false,
        secretBackend: input.secretBackend,
      });
  if (!input.dryRun && !opened) throw new CliError("打不开 Google Drive；可加 --dry-run 只改本机");
  for (const name of names) {
    const path = join(localDir, name);
    const before = readFileSync(path, "utf8");
    const after = redactTopicPage(before);
    const left = memorySensitiveKinds(after);
    if (left.length > 0) {
      console.log(`跳过 ${name}：仍有${left.join("、")}，需要重新生成`);
      continue;
    }
    if (after !== before) await writeFileAtomic(path, after);
    if (opened) {
      await opened.drive.upsert({ path: `${WIKI_TOPICS_DIR}/${name}`, bytes: Buffer.from(after, "utf8"), mimeType: "text/markdown" });
    }
    console.log(`${after === before ? "未变" : "已遮盖"}：${name}${opened ? "，已重新发布到 Drive" : ""}`);
  }
}
