import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ClashApiClient } from "./clash-api.js";
import {
  buildRuntimeConfig,
  hasLegacySingBoxConfig,
  importLegacySingBoxConfig,
  loadNodeList,
  loadState,
  loadTemplate,
  pathExists,
  readClashSecretFromConfig,
  resolveProxyPaths,
  saveNodeList,
  saveState,
  summarizeNodes,
  toSubscriptionViews,
  writeFileAtomic0600,
  type ProxyPaths,
} from "./config.js";
import {
  helperStart,
  helperStop,
  isProxyHelperInstalled,
  PROXY_HELPER_SOCKET,
  queryHelperStatus,
} from "./helper-client.js";
import { deduplicateNodes, maskSubscriptionUrl, parseProxyLinks } from "./parser.js";
import { startVerifiedTun } from "./tun.js";
import { healthy, TunHealth } from "./health.js";
import type {
  ProxyConnectionView,
  ProxyDelayResult,
  ProxyEngineSource,
  ProxyGroupDelayResult,
  ProxyGroupView,
  ProxyImportLegacyResult,
  ProxyMode,
  ProxyNodeOutbound,
  ProxyOverviewResponse,
  ProxyRuleItem,
  ProxyRuleKind,
  ProxyRuleOutbound,
  ProxyStateFile,
  ProxyStatusResponse,
  ProxySyncResult,
} from "./types.js";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ProxyServiceOptions {
  dataDir: string;
  legacyDir?: string;
  singBoxBin?: string;
  helperSocket?: string;
  fetchFn?: FetchLike;
  scriptsDir?: string;
}

function execText(cmd: string, args: string[], timeoutMs = 8_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      resolve({ code: -1, stdout, stderr: `${stderr}\ntimeout` });
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function maskIpv4InText(text: string): string {
  return text.replace(/\b(?!127\.0\.0\.1\b)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, "$1.$2.x.$4");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ProxyService {
  readonly paths: ProxyPaths;
  private readonly explicitBin: string | undefined;
  private readonly helperSocket: string;
  private readonly fetchFn: FetchLike;
  private readonly scriptsDir: string | undefined;
  private child: ChildProcess | null = null;
  private childMode: ProxyMode = "off";
  private systemProxyServices: string[] = [];
  private switchingMode = false;
  private health = new TunHealth();
  private healthPid: number | null = null;
  private monitor: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ProxyServiceOptions) {
    this.paths = resolveProxyPaths(options.dataDir, options.legacyDir);
    this.explicitBin = options.singBoxBin;
    this.helperSocket = options.helperSocket ?? PROXY_HELPER_SOCKET;
    this.fetchFn = options.fetchFn ?? fetch;
    this.scriptsDir = options.scriptsDir;
  }

  async findSingBoxBinary(): Promise<string | null> {
    const candidates: string[] = [];
    if (this.explicitBin) candidates.push(this.explicitBin);
    if (process.env.YOU_BRAIN_SING_BOX) candidates.push(process.env.YOU_BRAIN_SING_BOX);
    const execDir = dirname(process.execPath);
    candidates.push(join(execDir, "sing-box"));
    candidates.push(join(execDir, "..", "Resources", "bin", "sing-box"));
    candidates.push("/opt/homebrew/bin/sing-box");
    candidates.push("/usr/local/bin/sing-box");
    candidates.push("/usr/bin/sing-box");

    for (const candidate of candidates) {
      try {
        const st = await stat(candidate);
        if (st.isFile()) return candidate;
      } catch {
        // continue
      }
    }
    return null;
  }

  private async detectExternalSfmConnected(): Promise<boolean> {
    if (process.platform !== "darwin") return false;
    const res = await execText("scutil", ["--nc", "list"], 3_000);
    if (res.code !== 0) return false;
    for (const line of res.stdout.split(/\r?\n/)) {
      const low = line.toLowerCase();
      if ((low.includes("sfm") || low.includes("io.nekohasekai.sfamt")) && line.includes("(Connected)")) {
        return true;
      }
    }
    return false;
  }

  private async clashClient(state?: ProxyStateFile): Promise<ClashApiClient> {
    const st = state ?? (await loadState(this.paths));
    const template = await loadTemplate(this.paths, st);
    const secret = readClashSecretFromConfig(template);
    return new ClashApiClient({ port: st.clashPort, secret });
  }

  private async ownsTun(pid: number, health: TunHealth): Promise<boolean> {
    const helper = await queryHelperStatus(this.helperSocket);
    return !!helper?.running && helper.pid === pid && helper.configPath === this.paths.runtimeConfigFile
      && !(await this.detectExternalSfmConnected()) && this.health === health;
  }

  private async localHelper() {
    const helper = await queryHelperStatus(this.helperSocket);
    if (helper?.running && helper.configPath !== this.paths.runtimeConfigFile) {
      throw new Error("网络守护正在使用其他配置，已保留现有 TUN 连接");
    }
    return helper;
  }

  private async stopOwnedTun(opts: { previousPid?: number | null; startedPid: number | null }) {
    const current = await this.localHelper();
    if (!current) throw new Error("无法确认 TUN 网络守护状态");
    if (!current.running || current.pid === opts.previousPid) return;
    if (!current.pid || (opts.startedPid && current.pid !== opts.startedPid)) {
      throw new Error("TUN 进程已改变，已保留现有连接");
    }
    await helperStop(this.helperSocket);
  }

  // Only the daemon starts this loop. A root helper can outlive a daemon restart.
  startMonitoring(): void {
    if (this.monitor || process.platform !== "darwin") return;
    const poll = async () => {
      let next = 60_000;
      try {
        if (this.switchingMode) return;
        const state = await loadState(this.paths);
        if (state.mode !== "tun") return;
        const helper = await queryHelperStatus(this.helperSocket);
        if (this.switchingMode || !helper?.running || !helper.pid || helper.configPath !== this.paths.runtimeConfigFile) return;
        const pid = helper.pid;
        if (pid !== this.healthPid) {
          this.healthPid = pid;
          this.health = new TunHealth();
        }
        const health = this.health;
        if (await this.detectExternalSfmConnected() || this.health !== health || !this.monitor) return;
        const sample = await health.check(await this.clashClient(state), execText, () => this.ownsTun(pid, health));
        if (!healthy(sample)) next = 10_000;
      } catch {
        // A controller or IPC error is not evidence that the selected node failed.
        next = 10_000;
      } finally {
        if (this.monitor) this.monitor = setTimeout(poll, next).unref();
      }
    };
    this.monitor = setTimeout(poll, 5_000).unref();
  }

  async status(): Promise<ProxyStatusResponse> {
    const [state, manualNodes, subNodes, binaryPath, helperInstalled, helperStatus, externalSfmConnected, canImportLegacy] =
      await Promise.all([
        loadState(this.paths),
        loadNodeList(this.paths.manualNodesFile),
        loadNodeList(this.paths.subNodesFile),
        this.findSingBoxBinary(),
        isProxyHelperInstalled(),
        queryHelperStatus(this.helperSocket),
        this.detectExternalSfmConnected(),
        hasLegacySingBoxConfig(this.paths),
      ]);

    const clash = await this.clashClient(state);
    const ver = await clash.version();
    let activeNode: string | null = null;
    if (ver) {
      try {
        const groups = await clash.groups();
        const primary = groups.find((g) => g.name === "proxy") ?? groups[0];
        if (primary) activeNode = primary.now || null;
      } catch {
        // ignore
      }
    }

    const helperRunning = Boolean(helperStatus?.running && helperStatus.configPath === this.paths.runtimeConfigFile);
    const childRunning = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    let engine: ProxyEngineSource = "none";
    let running = false;
    let mode: ProxyMode = "off";

    if (helperRunning) {
      engine = "u-brain-helper";
      running = true;
      mode = "tun";
    } else if (childRunning) {
      engine = "u-brain";
      running = true;
      mode = this.childMode;
    } else if (ver) {
      engine = "external";
      running = true;
      mode = externalSfmConnected ? "tun" : "system";
    }

    const mergedCount = deduplicateNodes([manualNodes, subNodes]).length;

    return {
      ...(helperRunning && this.healthPid === helperStatus?.pid && this.health.snapshot && !externalSfmConnected
        && Date.now() - this.health.snapshot.checkedAt < 120_000
        && (activeNode === "auto" || activeNode === this.health.snapshot.node)
        ? { health: this.health.snapshot } : {}),
      supported: process.platform === "darwin" || process.platform === "linux",
      running,
      engine,
      mode,
      desiredMode: state.mode,
      version: ver?.version ?? null,
      binaryPath,
      helperInstalled,
      helperRunning,
      externalSfmConnected,
      activeGroup: "proxy",
      activeNode,
      mixedPort: state.mixedPort,
      clashPort: state.clashPort,
      nodeCount: mergedCount,
      subscriptionCount: state.subscriptions.length,
      manualNodeCount: manualNodes.length,
      customRuleCount: state.customRules.length,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      configDir: this.paths.dir,
      canImportLegacy: canImportLegacy && !state.importedLegacyAt,
    };
  }

  async overview(): Promise<ProxyOverviewResponse> {
    const [st, state, manualNodes] = await Promise.all([
      this.status(),
      loadState(this.paths),
      loadNodeList(this.paths.manualNodesFile),
    ]);
    let groups: ProxyGroupView[] = [];
    if (st.running) {
      try {
        const clash = await this.clashClient(state);
        groups = await clash.groups();
      } catch {
        groups = [];
      }
    }
    return {
      status: st,
      groups,
      subscriptions: toSubscriptionViews(state),
      manualNodes: summarizeNodes(manualNodes, "manual"),
      rules: state.customRules,
    };
  }

  async importLegacy(): Promise<ProxyImportLegacyResult> {
    const result = await importLegacySingBoxConfig(this.paths);
    await this.rebuildConfigFile();
    return result;
  }

  async rebuildConfigFile(modeOverride?: ProxyMode): Promise<{ configPath: string; totalNodes: number }> {
    const state = await loadState(this.paths);
    const template = await loadTemplate(this.paths, state);
    const manualNodes = await loadNodeList(this.paths.manualNodesFile);
    const subNodes = await loadNodeList(this.paths.subNodesFile);
    const effectiveMode = modeOverride ?? (state.mode === "off" ? "system" : state.mode);

    const { config, totalNodes } = buildRuntimeConfig({
      template,
      state,
      manualNodes,
      subscriptionNodes: subNodes,
      mode: effectiveMode,
      cacheDir: this.paths.dir,
    });

    const content = `${JSON.stringify(config, null, 2)}\n`;
    const bin = await this.findSingBoxBinary();
    if (bin) {
      const checkTmp = join(this.paths.dir, `.check-${process.pid}-${Date.now()}.json`);
      await writeFileAtomic0600(checkTmp, content);
      try {
        const res = await execText(bin, ["check", "-c", checkTmp], 8_000);
        if (res.code !== 0) {
          throw new Error(`sing-box check failed: ${maskIpv4InText((res.stderr || res.stdout).trim()).slice(0, 300)}`);
        }
      } finally {
        const { unlink } = await import("node:fs/promises");
        await unlink(checkTmp).catch(() => undefined);
      }
    }

    await writeFileAtomic0600(this.paths.runtimeConfigFile, content);
    return { configPath: this.paths.runtimeConfigFile, totalNodes };
  }

  private async listMacNetworkServices(): Promise<string[]> {
    if (process.platform !== "darwin") return [];
    const res = await execText("networksetup", ["-listallnetworkservices"], 3_000);
    if (res.code !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("An asterisk") && !l.startsWith("*"));
  }

  private async setMacSystemProxy(enabled: boolean, port: number): Promise<void> {
    if (process.platform !== "darwin") return;
    const services = enabled ? await this.listMacNetworkServices() : this.systemProxyServices;
    const targets = services.filter((s) => /wi-fi|ethernet|lan|usb|thunderbolt/i.test(s));
    const list = targets.length > 0 ? targets : services.slice(0, 2);
    for (const svc of list) {
      if (enabled) {
        await execText("networksetup", ["-setwebproxy", svc, "127.0.0.1", String(port)], 3_000);
        await execText("networksetup", ["-setsecurewebproxy", svc, "127.0.0.1", String(port)], 3_000);
        await execText("networksetup", ["-setsocksfirewallproxy", svc, "127.0.0.1", String(port)], 3_000);
      } else {
        await execText("networksetup", ["-setwebproxystate", svc, "off"], 3_000);
        await execText("networksetup", ["-setsecurewebproxystate", svc, "off"], 3_000);
        await execText("networksetup", ["-setsocksfirewallproxystate", svc, "off"], 3_000);
      }
    }
    this.systemProxyServices = enabled ? list : [];
  }

  private async stopLocalChild(): Promise<void> {
    const proc = this.child;
    this.child = null;
    this.childMode = "off";
    if (this.systemProxyServices.length > 0) {
      await this.setMacSystemProxy(false, 0).catch(() => undefined);
    }
    if (!proc || proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }
      }, 3_000);
      proc.once("exit", () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve();
        }
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        done = true;
        resolve();
      }
    });
  }

  async setMode(mode: ProxyMode, options: { stopExternalSfm?: boolean } = {}): Promise<ProxyStatusResponse> {
    if (this.switchingMode) throw new Error("正在切换代理模式，请稍后重试");
    this.switchingMode = true;
    this.health = new TunHealth();
    this.healthPid = null;
    try {
      return await this.switchMode(mode, options);
    } finally {
      this.switchingMode = false;
    }
  }

  private async switchMode(mode: ProxyMode, options: { stopExternalSfm?: boolean }): Promise<ProxyStatusResponse> {
    const state = await loadState(this.paths);
    state.lastError = null;

    if (mode === "off") {
      await this.stopLocalChild();
      const helperStatus = await this.localHelper();
      if (helperStatus?.running) {
        await this.stopOwnedTun({ startedPid: helperStatus.pid });
      }
      state.mode = "off";
      await saveState(this.paths, state);
      return this.status();
    }

    const bin = await this.findSingBoxBinary();
    if (!bin) {
      const msg = "未找到 sing-box 内核二进制（请重新打包 U-Brain 或安装 sing-box）";
      state.lastError = msg;
      await saveState(this.paths, state);
      throw new Error(msg);
    }

    // Check for external SFM conflict before starting U-Brain engine
    const sfmConnected = await this.detectExternalSfmConnected();
    if (sfmConnected && !options.stopExternalSfm) {
      throw new Error("检测到独立 SFM 正在运行，请先断开 SFM 或勾选接管切换");
    }

    const { configPath } = await this.rebuildConfigFile(mode);

    if (mode === "tun") {
      if (process.platform !== "darwin") {
        throw new Error("当前平台暂未启用 TUN 特权守护，请先使用系统代理模式");
      }
      const installed = await isProxyHelperInstalled();
      if (!installed) {
        throw new Error("尚未安装 TUN 网络守护组件（ai.you-brain.proxy-helper），请先点击「授权安装网络守护」");
      }
      const helper = await this.localHelper();
      if (!helper?.ok) throw new Error("TUN 网络守护无响应");
      let startedPid: number | null = null;
      const clash = await this.clashClient(state);
      await this.stopLocalChild();
      try {
        await startVerifiedTun({
          takeOverSfm: sfmConnected,
          run: execText,
          start: async () => {
            const result = await helperStart({ binaryPath: bin, configPath, manageDns: state.manageDnsInTun }, this.helperSocket);
            startedPid = result.pid;
            return result.running;
          },
          stop: () => this.stopOwnedTun({ previousPid: helper.pid, startedPid }),
          ready: async () => Boolean(await clash.version()),
          confirm: async () => {
            const current = await queryHelperStatus(this.helperSocket);
            if (!current?.running || !current.pid || current.pid !== startedPid || current.configPath !== configPath) throw new Error("TUN 内核已退出");
            const pid = current.pid;
            const health = this.health;
            this.healthPid = pid;
            const check = () => health.check(clash, execText, () => this.ownsTun(pid, health));
            let sample = await check();
            if (!healthy(sample)) {
              await sleep(500);
              sample = await check();
            }
            if (!healthy(sample)) throw new Error(sample.direct ? "TUN 代理出口检测失败" : "TUN 直连检测失败");
            if (!(await this.ownsTun(pid, health))) throw new Error("TUN 状态已改变");
            state.mode = "tun";
            await saveState(this.paths, state);
          },
        });
      } catch (err) {
        const remaining = await queryHelperStatus(this.helperSocket);
        state.mode = remaining?.running && remaining.configPath === configPath ? "tun" : "off";
        state.lastError = err instanceof Error ? err.message : String(err);
        await saveState(this.paths, state);
        throw err;
      }
      return this.status();
    }

    // mode === "system" (pure user-space sing-box without root)
    const helperStatus = await this.localHelper();
    if (sfmConnected) {
      await execText("scutil", ["--nc", "stop", "SFM"], 5_000);
      await sleep(1_500);
    }
    if (helperStatus?.running) {
      await this.stopOwnedTun({ startedPid: helperStatus.pid });
      // Right after TUN teardown the route table / default interface detection is
      // still settling; rule-set init dials through the proxy and dies instantly
      // ("no route to host") if we spawn too early. Give macOS a moment.
      await sleep(1_500);
    }
    await this.stopLocalChild();

    const child = spawn(bin, ["run", "-c", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrTail = "";
    child.stderr.on("data", (d: Buffer) => {
      stderrTail = `${stderrTail}${d.toString("utf8")}`.slice(-800);
    });
    this.child = child;
    this.childMode = "system";

    // Wait briefly for Clash API to come up or detect early crash
    const clash = await this.clashClient(state);
    let ready = false;
    for (let i = 0; i < 20; i += 1) {
      if (child.exitCode !== null) break;
      if (await clash.version()) {
        ready = true;
        break;
      }
      await sleep(200);
    }
    if (!ready && child.exitCode !== null) {
      this.child = null;
      this.childMode = "off";
      const errMsg = `sing-box 启动失败（exit ${child.exitCode}）：${maskIpv4InText(stderrTail.trim()).slice(0, 240)}`;
      state.lastError = errMsg;
      await saveState(this.paths, state);
      throw new Error(errMsg);
    }

    await this.setMacSystemProxy(true, state.mixedPort).catch(() => undefined);
    state.mode = "system";
    await saveState(this.paths, state);
    return this.status();
  }

  async reload(): Promise<ProxyStatusResponse> {
    const st = await this.status();
    if (st.engine === "u-brain-helper") {
      // The helper uses the same restart path for start and reload.
      return this.setMode("tun");
    }
    if (st.engine === "u-brain") {
      return this.setMode("system");
    }
    await this.rebuildConfigFile();
    return this.status();
  }

  async addSubscription(input: { url: string; name?: string | undefined }): Promise<ProxyOverviewResponse> {
    const url = input.url.trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("订阅链接必须以 http:// 或 https:// 开头");
    }
    const state = await loadState(this.paths);
    if (state.subscriptions.some((s) => s.url === url)) {
      throw new Error("该订阅链接已存在");
    }
    const { host } = maskSubscriptionUrl(url);
    state.subscriptions.push({
      id: randomUUID(),
      name: input.name?.trim() || `订阅 ${state.subscriptions.length + 1} (${host})`,
      url,
      enabled: true,
      lastSyncAt: null,
      nodeCount: 0,
      lastError: null,
    });
    await saveState(this.paths, state);
    return this.overview();
  }

  async removeSubscription(id: string): Promise<ProxyOverviewResponse> {
    const state = await loadState(this.paths);
    const next = state.subscriptions.filter((s) => s.id !== id);
    if (next.length === state.subscriptions.length) {
      throw new Error("未找到对应订阅");
    }
    state.subscriptions = next;
    await saveState(this.paths, state);
    return this.overview();
  }

  async syncSubscriptions(): Promise<ProxySyncResult> {
    const state = await loadState(this.paths);
    const enabledSubs = state.subscriptions.filter((s) => s.enabled);
    const existingSubNodes = await loadNodeList(this.paths.subNodesFile);
    const manualNodes = await loadNodeList(this.paths.manualNodesFile);

    const fetchedNodes: ProxyNodeOutbound[] = [];
    const errors: string[] = [];
    let okSubs = 0;
    let skippedUnsupported = 0;

    for (const sub of enabledSubs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const res = await this.fetchFn(sub.url, {
          headers: { "User-Agent": "clash.meta/1.18.0" },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.text()).trim();
        const parsed = parseProxyLinks(body);
        skippedUnsupported += parsed.skippedUnsupported;
        if (parsed.nodes.length === 0) {
          throw new Error("未解析出可用节点");
        }
        fetchedNodes.push(...parsed.nodes);
        sub.lastSyncAt = new Date().toISOString();
        sub.nodeCount = parsed.nodes.length;
        sub.lastError = null;
        okSubs += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sub.lastError = maskIpv4InText(msg).slice(0, 160);
        errors.push(`${sub.name}: ${sub.lastError}`);
      } finally {
        clearTimeout(timer);
      }
    }

    // Preserve existing nodes if some subscriptions failed (same resilience as sync-subscriptions.py)
    const nextSubNodes =
      okSubs === 0 && enabledSubs.length > 0
        ? existingSubNodes
        : okSubs < enabledSubs.length
          ? deduplicateNodes([fetchedNodes, existingSubNodes])
          : deduplicateNodes([fetchedNodes]);

    await saveNodeList(this.paths.subNodesFile, nextSubNodes);
    const merged = deduplicateNodes([manualNodes, nextSubNodes]);
    const protocols: Record<string, number> = {};
    for (const n of merged) {
      protocols[n.type] = (protocols[n.type] ?? 0) + 1;
    }

    state.lastSyncAt = new Date().toISOString();
    state.lastError = errors.length > 0 ? errors.join("；") : null;
    await saveState(this.paths, state);

    const st = await this.status();
    let reloaded = false;
    if (st.engine === "u-brain" || st.engine === "u-brain-helper") {
      await this.reload();
      reloaded = true;
    } else {
      await this.rebuildConfigFile();
    }

    return {
      okSubs,
      totalSubs: enabledSubs.length,
      totalNodes: merged.length,
      manualNodes: manualNodes.length,
      skippedUnsupported,
      protocols,
      reloaded,
      errors,
    };
  }

  async addManualLinks(linksText: string): Promise<{ added: number; skippedUnsupported: number; overview: ProxyOverviewResponse }> {
    const parsed = parseProxyLinks(linksText);
    if (parsed.nodes.length === 0) {
      throw new Error("未识别到支持的代理节点链接（支持 vless/hy2/trojan/ss/vmess/tuic）");
    }
    const existing = await loadNodeList(this.paths.manualNodesFile);
    const merged = deduplicateNodes([existing, parsed.nodes]);
    const added = Math.max(0, merged.length - existing.length);
    await saveNodeList(this.paths.manualNodesFile, merged);

    const st = await this.status();
    if (st.engine === "u-brain" || st.engine === "u-brain-helper") {
      await this.reload();
    } else {
      await this.rebuildConfigFile();
    }

    return {
      added,
      skippedUnsupported: parsed.skippedUnsupported,
      overview: await this.overview(),
    };
  }

  async removeManualNode(tag: string): Promise<ProxyOverviewResponse> {
    const existing = await loadNodeList(this.paths.manualNodesFile);
    const next = existing.filter((n) => n.tag !== tag);
    if (next.length === existing.length) {
      throw new Error(`未找到手动节点：${tag}`);
    }
    await saveNodeList(this.paths.manualNodesFile, next);
    const st = await this.status();
    if (st.engine === "u-brain" || st.engine === "u-brain-helper") {
      await this.reload();
    } else {
      await this.rebuildConfigFile();
    }
    return this.overview();
  }

  async addRule(input: {
    kind: ProxyRuleKind;
    value: string;
    outbound: ProxyRuleOutbound;
    note?: string | undefined;
  }): Promise<ProxyOverviewResponse> {
    const value = input.value.trim();
    if (!value) throw new Error("规则值不能为空");
    if (!["ip_cidr", "domain", "domain_suffix", "domain_keyword"].includes(input.kind)) {
      throw new Error(`不支持的规则类型：${input.kind}`);
    }
    if (!["direct", "proxy", "reject"].includes(input.outbound)) {
      throw new Error(`不支持的出口策略：${input.outbound}`);
    }
    const state = await loadState(this.paths);
    const exists = state.customRules.some(
      (r) => r.kind === input.kind && r.value === value && r.outbound === input.outbound,
    );
    if (!exists) {
      const rule: ProxyRuleItem = {
        id: randomUUID(),
        kind: input.kind,
        value,
        outbound: input.outbound,
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      };
      state.customRules.push(rule);
      await saveState(this.paths, state);
    }

    const st = await this.status();
    if (st.engine === "u-brain" || st.engine === "u-brain-helper") {
      await this.reload();
    } else {
      await this.rebuildConfigFile();
    }
    return this.overview();
  }

  async removeRule(id: string): Promise<ProxyOverviewResponse> {
    const state = await loadState(this.paths);
    const target = state.customRules.find((r) => r.id === id);
    if (!target) throw new Error("未找到对应规则");
    state.customRules = state.customRules.filter((r) => r.id !== id);
    await saveState(this.paths, state);

    // Also strip matching rule from template.json if it was imported from template
    const template = await loadTemplate(this.paths, state);
    const route = (template.route as Record<string, unknown> | undefined) ?? {};
    if (Array.isArray(route.rules)) {
      route.rules = (route.rules as Record<string, unknown>[]).filter((r) => {
        if (target.outbound !== "reject" && r.outbound !== target.outbound) return true;
        const field = r[target.kind];
        if (Array.isArray(field)) {
          const rest = field.filter((v) => v !== target.value);
          if (rest.length === 0) return false;
          r[target.kind] = rest;
          return true;
        }
        return field !== target.value;
      });
      template.route = route;
      await writeFileAtomic0600(this.paths.templateFile, `${JSON.stringify(template, null, 2)}\n`);
    }

    const st = await this.status();
    if (st.engine === "u-brain" || st.engine === "u-brain-helper") {
      await this.reload();
    } else {
      await this.rebuildConfigFile();
    }
    return this.overview();
  }

  async selectNode(group: string, name: string): Promise<ProxyOverviewResponse> {
    if (this.switchingMode) throw new Error("正在切换代理模式，请稍后重试");
    this.health = new TunHealth();
    const clash = await this.clashClient();
    await clash.selectProxy(group, name);
    return this.overview();
  }

  async testDelay(name: string): Promise<ProxyDelayResult> {
    const clash = await this.clashClient();
    return clash.testDelay(name);
  }

  async testGroupDelay(group: string): Promise<ProxyGroupDelayResult> {
    const clash = await this.clashClient();
    return clash.testGroupDelay(group);
  }

  async connections(): Promise<ProxyConnectionView[]> {
    const st = await this.status();
    if (!st.running) return [];
    const clash = await this.clashClient();
    return clash.connections();
  }

  async closeConnection(id: string): Promise<void> {
    const clash = await this.clashClient();
    await clash.closeConnection(id);
  }

  async closeAllConnections(): Promise<void> {
    const clash = await this.clashClient();
    await clash.closeAllConnections();
  }

  private async locateHelperInstaller(): Promise<string | null> {
    const candidates: string[] = [];
    if (this.scriptsDir) candidates.push(join(this.scriptsDir, "install-proxy-helper.sh"));
    if (process.env.YOU_BRAIN_SCRIPTS_DIR) candidates.push(join(process.env.YOU_BRAIN_SCRIPTS_DIR, "install-proxy-helper.sh"));
    const execDir = dirname(process.execPath);
    candidates.push(join(execDir, "..", "Resources", "proxy", "install-proxy-helper.sh"));
    candidates.push(join(process.cwd(), "scripts", "install-proxy-helper.sh"));
    for (const p of candidates) {
      if (await pathExists(p)) return p;
    }
    return null;
  }

  async installHelper(): Promise<ProxyStatusResponse> {
    if (process.platform !== "darwin") {
      throw new Error("仅 macOS 支持安装 TUN 系统守护");
    }
    const installer = await this.locateHelperInstaller();
    if (!installer) {
      throw new Error("未找到 install-proxy-helper.sh，请重新打包 U-Brain");
    }
    await chmod(installer, 0o755).catch(() => undefined);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const escapedPath = installer.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const escapedDir = this.paths.dir.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const appleScript = `do shell script "bash \\"${escapedPath}\\" --uid ${uid} --config-root \\"${escapedDir}\\"" with administrator privileges`;
    const res = await execText("osascript", ["-e", appleScript], 120_000);
    if (res.code !== 0) {
      throw new Error(`安装网络守护取消或失败：${(res.stderr || res.stdout).trim().slice(0, 200)}`);
    }
    return this.status();
  }

  async close(): Promise<void> {
    if (this.monitor) clearTimeout(this.monitor);
    this.monitor = null;
    this.health = new TunHealth();
    await this.stopLocalChild();
  }
}
