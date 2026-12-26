import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { deduplicateNodes, maskServerAddress, maskSubscriptionUrl } from "./parser.js";
import type {
  ProxyImportLegacyResult,
  ProxyMode,
  ProxyNodeOutbound,
  ProxyNodeSummary,
  ProxyRuleItem,
  ProxyStateFile,
  ProxySubscriptionView,
} from "./types.js";

export interface ProxyPaths {
  dir: string;
  stateFile: string;
  templateFile: string;
  manualNodesFile: string;
  subNodesFile: string;
  runtimeConfigFile: string;
  legacyDir: string;
}

export function resolveProxyPaths(dataDir: string, legacyDir = join(homedir(), ".config", "sing-box")): ProxyPaths {
  const dir = join(dataDir, "proxy");
  return {
    dir,
    stateFile: join(dir, "state.json"),
    templateFile: join(dir, "template.json"),
    manualNodesFile: join(dir, "manual-nodes.json"),
    subNodesFile: join(dir, "subscription-nodes.json"),
    runtimeConfigFile: join(dir, "config.json"),
    legacyDir,
  };
}

export function createDefaultState(): ProxyStateFile {
  return {
    version: 1,
    mode: "off",
    mixedPort: 1082,
    clashPort: 9090,
    manageDnsInTun: true,
    subscriptions: [],
    customRules: [],
    lastSyncAt: null,
    lastError: null,
    importedLegacyAt: null,
  };
}

export function createDefaultTemplate(mixedPort = 1082, clashPort = 9090): Record<string, unknown> {
  return {
    log: {
      level: "info",
      timestamp: true,
    },
    dns: {
      servers: [
        { tag: "dns-local", type: "udp", server: "223.5.5.5" },
        { tag: "dns-remote", type: "https", server: "1.1.1.1", detour: "proxy" },
      ],
      rules: [
        { rule_set: ["geosite-cn"], server: "dns-local" },
      ],
      final: "dns-remote",
      strategy: "prefer_ipv4",
    },
    inbounds: [
      {
        type: "mixed",
        tag: "mixed-in",
        listen: "127.0.0.1",
        listen_port: mixedPort,
      },
      {
        type: "tun",
        tag: "tun-in",
        address: ["172.19.0.1/30"],
        auto_route: true,
        strict_route: true,
      },
    ],
    outbounds: [
      { type: "selector", tag: "proxy", outbounds: ["direct"], default: "direct" },
      { type: "direct", tag: "direct" },
    ],
    route: {
      rules: [
        { action: "sniff" },
        { protocol: "dns", action: "hijack-dns" },
        { protocol: "quic", action: "reject" },
        { ip_is_private: true, outbound: "direct" },
        { rule_set: ["geosite-cn", "geoip-cn"], outbound: "direct" },
      ],
      rule_set: [
        {
          tag: "geosite-cn",
          type: "remote",
          format: "binary",
          url: "https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs",
          download_detour: "direct",
        },
        {
          tag: "geoip-cn",
          type: "remote",
          format: "binary",
          url: "https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs",
          download_detour: "direct",
        },
      ],
      final: "proxy",
      auto_detect_interface: true,
      default_domain_resolver: "dns-local",
    },
    experimental: {
      cache_file: { enabled: true },
      clash_api: {
        external_controller: `127.0.0.1:${clashPort}`,
      },
    },
  };
}

export async function writeFileAtomic0600(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function loadState(paths: ProxyPaths): Promise<ProxyStateFile> {
  const raw = await readJsonFile<Partial<ProxyStateFile>>(paths.stateFile);
  const def = createDefaultState();
  if (!raw) return def;
  return {
    version: 1,
    mode: raw.mode === "tun" || raw.mode === "system" || raw.mode === "off" ? raw.mode : def.mode,
    mixedPort: typeof raw.mixedPort === "number" && raw.mixedPort > 0 && raw.mixedPort < 65536 ? raw.mixedPort : def.mixedPort,
    clashPort: typeof raw.clashPort === "number" && raw.clashPort > 0 && raw.clashPort < 65536 ? raw.clashPort : def.clashPort,
    manageDnsInTun: typeof raw.manageDnsInTun === "boolean" ? raw.manageDnsInTun : def.manageDnsInTun,
    subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions : [],
    customRules: Array.isArray(raw.customRules) ? raw.customRules : [],
    lastSyncAt: typeof raw.lastSyncAt === "string" ? raw.lastSyncAt : null,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    importedLegacyAt: typeof raw.importedLegacyAt === "string" ? raw.importedLegacyAt : null,
  };
}

export async function saveState(paths: ProxyPaths, state: ProxyStateFile): Promise<void> {
  await writeFileAtomic0600(paths.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

export async function loadTemplate(paths: ProxyPaths, state: ProxyStateFile): Promise<Record<string, unknown>> {
  const existing = await readJsonFile<Record<string, unknown>>(paths.templateFile);
  if (existing && typeof existing === "object") return existing;
  return createDefaultTemplate(state.mixedPort, state.clashPort);
}

export async function saveTemplate(paths: ProxyPaths, template: Record<string, unknown>): Promise<void> {
  await writeFileAtomic0600(paths.templateFile, `${JSON.stringify(template, null, 2)}\n`);
}

export async function loadNodeList(filePath: string): Promise<ProxyNodeOutbound[]> {
  const raw = await readJsonFile<unknown>(filePath);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is ProxyNodeOutbound =>
      Boolean(item) && typeof item === "object" && typeof (item as ProxyNodeOutbound).type === "string",
  );
}

export async function saveNodeList(filePath: string, nodes: ProxyNodeOutbound[]): Promise<void> {
  await writeFileAtomic0600(filePath, `${JSON.stringify(nodes, null, 2)}\n`);
}

function isProxyNodeOutbound(ob: Record<string, unknown>): ob is ProxyNodeOutbound {
  const type = typeof ob.type === "string" ? ob.type : "";
  return !["selector", "urltest", "direct", "block", "dns"].includes(type) && typeof ob.tag === "string";
}

function parseControllerPort(controller: unknown): number | null {
  if (typeof controller !== "string") return null;
  const m = /:(\d+)$/.exec(controller.trim());
  if (!m) return null;
  const p = Number(m[1]);
  return p > 0 && p < 65536 ? p : null;
}

export async function hasLegacySingBoxConfig(paths: ProxyPaths): Promise<boolean> {
  return (
    (await pathExists(join(paths.legacyDir, "template.json"))) ||
    (await pathExists(join(paths.legacyDir, "config.json"))) ||
    (await pathExists(join(paths.legacyDir, "subscriptions.txt")))
  );
}

export async function importLegacySingBoxConfig(paths: ProxyPaths): Promise<ProxyImportLegacyResult> {
  const state = await loadState(paths);
  let importedTemplate = false;
  let importedSubscriptions = 0;
  let importedManualNodes = 0;
  let importedExistingNodes = 0;
  let importedRules = 0;

  const legacyTemplate = await readJsonFile<Record<string, unknown>>(join(paths.legacyDir, "template.json"));
  const legacyConfig = await readJsonFile<Record<string, unknown>>(join(paths.legacyDir, "config.json"));
  const baseTemplate = legacyTemplate ?? legacyConfig;

  if (baseTemplate) {
    const cloned = structuredClone(baseTemplate);
    // Sync ports from imported template if present
    const inbounds = Array.isArray(cloned.inbounds) ? (cloned.inbounds as Record<string, unknown>[]) : [];
    for (const ib of inbounds) {
      if ((ib.type === "mixed" || ib.type === "http") && typeof ib.listen_port === "number") {
        state.mixedPort = ib.listen_port;
      }
    }
    const exp = (cloned.experimental as Record<string, unknown> | undefined) ?? {};
    const clash = (exp.clash_api as Record<string, unknown> | undefined) ?? {};
    const clashPort = parseControllerPort(clash.external_controller);
    if (clashPort) state.clashPort = clashPort;

    // Extract any explicit direct ip_cidr rules from template into state.customRules for UI visibility
    const route = (cloned.route as Record<string, unknown> | undefined) ?? {};
    const rules = Array.isArray(route.rules) ? (route.rules as Record<string, unknown>[]) : [];
    for (const rule of rules) {
      if (rule.outbound === "direct" && Array.isArray(rule.ip_cidr)) {
        for (const cidr of rule.ip_cidr) {
          if (typeof cidr !== "string") continue;
          const exists = state.customRules.some(
            (r) => r.kind === "ip_cidr" && r.value === cidr && r.outbound === "direct",
          );
          if (!exists) {
            state.customRules.push({
              id: randomUUID(),
              kind: "ip_cidr",
              value: cidr,
              outbound: "direct",
              note: "imported",
            });
            importedRules += 1;
          }
        }
      }
    }

    await saveTemplate(paths, cloned);
    importedTemplate = true;
  }

  // Import subscriptions.txt
  try {
    const subsRaw = await readFile(join(paths.legacyDir, "subscriptions.txt"), "utf8");
    const existingUrls = new Set(state.subscriptions.map((s) => s.url));
    for (const rawLine of subsRaw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (!/^https?:\/\//i.test(line)) continue;
      if (existingUrls.has(line)) continue;
      existingUrls.add(line);
      const { host } = maskSubscriptionUrl(line);
      state.subscriptions.push({
        id: randomUUID(),
        name: `订阅 ${state.subscriptions.length + 1} (${host})`,
        url: line,
        enabled: true,
        lastSyncAt: null,
        nodeCount: 0,
        lastError: null,
      });
      importedSubscriptions += 1;
    }
  } catch {
    // subscriptions.txt optional
  }

  // Import manual-nodes.json
  const legacyManual = await loadNodeList(join(paths.legacyDir, "manual-nodes.json"));
  if (legacyManual.length > 0) {
    const currentManual = await loadNodeList(paths.manualNodesFile);
    const merged = deduplicateNodes([currentManual, legacyManual]);
    importedManualNodes = Math.max(0, merged.length - currentManual.length);
    await saveNodeList(paths.manualNodesFile, merged);
  }

  // Import existing subscription nodes from legacy config.json so proxy works even before first network sync
  if (legacyConfig && Array.isArray(legacyConfig.outbounds)) {
    const manualNodes = await loadNodeList(paths.manualNodesFile);
    const manualTags = new Set(manualNodes.map((n) => n.tag));
    const extracted = (legacyConfig.outbounds as Record<string, unknown>[])
      .filter(isProxyNodeOutbound)
      .filter((n) => !manualTags.has(n.tag));
    if (extracted.length > 0) {
      const currentSubs = await loadNodeList(paths.subNodesFile);
      const merged = deduplicateNodes([currentSubs, extracted]);
      importedExistingNodes = Math.max(0, merged.length - currentSubs.length);
      await saveNodeList(paths.subNodesFile, merged);
    }
  }

  state.importedLegacyAt = new Date().toISOString();
  await saveState(paths, state);

  return {
    importedTemplate,
    importedSubscriptions,
    importedManualNodes,
    importedExistingNodes,
    importedRules,
  };
}

function ruleMatchesCustom(rule: Record<string, unknown>, custom: ProxyRuleItem): boolean {
  if (custom.outbound === "reject") {
    const isReject = rule.action === "reject" || rule.outbound === "reject" || rule.outbound === "block";
    if (!isReject) return false;
  } else if (rule.outbound !== custom.outbound) {
    return false;
  }
  const field = rule[custom.kind];
  if (Array.isArray(field)) return field.includes(custom.value);
  return field === custom.value;
}

function customRuleToSingBox(custom: ProxyRuleItem): Record<string, unknown> {
  if (custom.outbound === "reject") {
    return { [custom.kind]: [custom.value], action: "reject" };
  }
  return { [custom.kind]: [custom.value], outbound: custom.outbound };
}

export function buildRuntimeConfig(options: {
  template: Record<string, unknown>;
  state: ProxyStateFile;
  manualNodes: ProxyNodeOutbound[];
  subscriptionNodes: ProxyNodeOutbound[];
  mode: ProxyMode;
  cacheDir: string;
  platform?: NodeJS.Platform;
}): { config: Record<string, unknown>; totalNodes: number } {
  const cfg = structuredClone(options.template);
  const { state, manualNodes, subscriptionNodes, mode } = options;

  // 1. Inbounds adjusted for mode (tun vs system)
  const rawInbounds = Array.isArray(cfg.inbounds) ? (cfg.inbounds as Record<string, unknown>[]) : [];
  const nextInbounds: Record<string, unknown>[] = [];
  let hasMixed = false;
  let hasTun = false;

  for (const ib of rawInbounds) {
    if (ib.type === "tun") {
      if (mode === "system") continue;
      hasTun = true;
      nextInbounds.push(ib);
    } else if (ib.type === "mixed") {
      hasMixed = true;
      nextInbounds.push({ ...ib, listen: ib.listen ?? "127.0.0.1", listen_port: state.mixedPort });
    } else {
      nextInbounds.push(ib);
    }
  }

  if (!hasMixed) {
    nextInbounds.unshift({
      type: "mixed",
      tag: "mixed-in",
      listen: "127.0.0.1",
      listen_port: state.mixedPort,
    });
  }
  if (mode === "tun" && !hasTun) {
    nextInbounds.push({
      type: "tun",
      tag: "tun-in",
      address: ["172.19.0.1/30"],
      auto_route: true,
      strict_route: true,
    });
  }
  if (mode === "tun" && (options.platform ?? process.platform) === "darwin") {
    // The standalone macOS helper lacks SFM's Network Extension. Avoid the
    // mixed stack's second TCP handshake through a kernel listener on utun.
    for (const inbound of nextInbounds) {
      if (inbound.type !== "tun") continue;
      inbound.stack ??= "gvisor";
      inbound.mtu ??= 4064; // Match sing-box's Network Extension default.
    }
  }
  cfg.inbounds = nextInbounds;

  // 2. Clash API controller + cache file. Without an explicit path sing-box puts
  //    cache.db in its working directory, which is / (read-only on macOS) for both
  //    the daemon and the root TUN helper. Pin an absolute path and split per engine
  //    so the root-owned TUN cache is never reopened by user-mode sing-box.
  const exp = (cfg.experimental as Record<string, unknown> | undefined) ?? {};
  const clash = (exp.clash_api as Record<string, unknown> | undefined) ?? {};
  clash.external_controller = `127.0.0.1:${state.clashPort}`;
  exp.clash_api = clash;
  const cacheFile = (exp.cache_file as Record<string, unknown> | undefined) ?? undefined;
  if (cacheFile && cacheFile.enabled) {
    cacheFile.path = join(options.cacheDir, mode === "tun" ? "cache-tun.db" : "cache.db");
    exp.cache_file = cacheFile;
  }
  cfg.experimental = exp;

  // Tailscale endpoints have the same working-directory problem: state_directory
  // and taildrop_directory resolve relative paths against cwd, which is /
  // (read-only on macOS) for both engines. Pin per-engine absolute dirs unless
  // the template pins explicit absolute ones.
  if (Array.isArray(cfg.endpoints)) {
    const endpoints = cfg.endpoints as Record<string, unknown>[];
    const engineSuffix = mode === "tun" ? "-tun" : "";
    for (const ep of endpoints) {
      if (ep.type !== "tailscale") continue;
      if (!(typeof ep.state_directory === "string" && ep.state_directory.startsWith("/"))) {
        ep.state_directory = join(options.cacheDir, `ts-ep${engineSuffix}`);
      }
      if (!(typeof ep.taildrop_directory === "string" && ep.taildrop_directory.startsWith("/"))) {
        ep.taildrop_directory = join(options.cacheDir, `taildrop${engineSuffix}`);
      }
    }
  }

  // 3. Outbounds
  const merged = deduplicateNodes([manualNodes, subscriptionNodes]);
  const tags = merged.map((n) => n.tag);
  if (tags.length > 0) {
    const hasManual = manualNodes.length > 0;
    cfg.outbounds = [
      {
        type: "selector",
        tag: "proxy",
        outbounds: hasManual ? [tags[0]!, "auto", ...tags.slice(1), "direct"] : ["auto", ...tags, "direct"],
        default: hasManual ? tags[0]! : "auto",
      },
      {
        type: "urltest",
        tag: "auto",
        outbounds: tags,
        interval: "3m",
      },
      ...merged,
      { type: "direct", tag: "direct" },
    ];
  } else {
    cfg.outbounds = [
      { type: "selector", tag: "proxy", outbounds: ["direct"], default: "direct" },
      { type: "direct", tag: "direct" },
    ];
  }

  // 4. Custom rules idempotently inserted into route.rules
  const route = (cfg.route as Record<string, unknown> | undefined) ?? {};
  const rules = Array.isArray(route.rules) ? [...(route.rules as Record<string, unknown>[])] : [];

  // Remote rule-sets: implicit fallback to the default outbound is deprecated
  // (removed in sing-box 1.16) and each download logs a warning. Pin the proxy
  // group explicitly once real nodes exist.
  if (tags.length > 0 && Array.isArray(route.rule_set)) {
    route.rule_set = (route.rule_set as Record<string, unknown>[]).map((rs) =>
      rs.type === "remote" && !rs.download_detour ? { ...rs, download_detour: "proxy" } : rs,
    );
  }

  let rejectInsertIdx = 0;
  for (let i = 0; i < rules.length; i += 1) {
    const r = rules[i]!;
    if (r.action === "sniff" || r.action === "hijack-dns" || r.protocol === "dns" || r.protocol === "quic") {
      rejectInsertIdx = i + 1;
    }
  }

  for (const custom of state.customRules) {
    if (rules.some((r) => ruleMatchesCustom(r, custom))) continue;
    const built = customRuleToSingBox(custom);
    if (custom.outbound === "reject") {
      rules.splice(rejectInsertIdx, 0, built);
      rejectInsertIdx += 1;
    } else {
      // Insert after ts-ep & ip_is_private and before geosite-cn/geoip-cn
      let lastAnchor = -1;
      let geoIdx = rules.length;
      for (let i = 0; i < rules.length; i += 1) {
        const r = rules[i]!;
        if (r.outbound === "ts-ep" || r.ip_is_private === true) {
          lastAnchor = i;
        }
        const rs = r.rule_set;
        if (Array.isArray(rs) && rs.some((x) => x === "geosite-cn" || x === "geoip-cn")) {
          geoIdx = Math.min(geoIdx, i);
        }
      }
      const insertAt = geoIdx > lastAnchor ? geoIdx : lastAnchor + 1;
      rules.splice(insertAt, 0, built);
    }
  }

  route.rules = rules;
  cfg.route = route;

  return { config: cfg, totalNodes: merged.length };
}

export function summarizeNodes(
  nodes: ProxyNodeOutbound[],
  source: "subscription" | "manual",
): ProxyNodeSummary[] {
  return nodes.map((n) => ({
    tag: n.tag,
    type: n.type,
    serverMasked: maskServerAddress(n.server),
    serverPort: typeof n.server_port === "number" ? n.server_port : null,
    source,
  }));
}

export function toSubscriptionViews(state: ProxyStateFile): ProxySubscriptionView[] {
  return state.subscriptions.map((sub) => {
    const { host, urlMasked } = maskSubscriptionUrl(sub.url);
    return {
      id: sub.id,
      name: sub.name,
      host,
      urlMasked,
      enabled: sub.enabled,
      lastSyncAt: sub.lastSyncAt,
      nodeCount: sub.nodeCount,
      lastError: sub.lastError,
    };
  });
}

export function readClashSecretFromConfig(config: Record<string, unknown> | null): string {
  if (!config) return "";
  const exp = config.experimental as Record<string, unknown> | undefined;
  const clash = exp?.clash_api as Record<string, unknown> | undefined;
  return typeof clash?.secret === "string" ? clash.secret : "";
}
