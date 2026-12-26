export type ProxyMode = "off" | "system" | "tun";

export type ProxyEngineSource = "none" | "u-brain" | "u-brain-helper" | "external";

export type ProxyRuleKind = "ip_cidr" | "domain" | "domain_suffix" | "domain_keyword";

export type ProxyRuleOutbound = "direct" | "proxy" | "reject";

export interface ProxySubscriptionRecord {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  lastSyncAt: string | null;
  nodeCount: number;
  lastError: string | null;
}

export interface ProxySubscriptionView {
  id: string;
  name: string;
  host: string;
  urlMasked: string;
  enabled: boolean;
  lastSyncAt: string | null;
  nodeCount: number;
  lastError: string | null;
}

export interface ProxyRuleItem {
  id: string;
  kind: ProxyRuleKind;
  value: string;
  outbound: ProxyRuleOutbound;
  note?: string;
}

export interface ProxyNodeOutbound {
  type: string;
  tag: string;
  server?: string;
  server_port?: number;
  [key: string]: unknown;
}

export interface ProxyNodeSummary {
  tag: string;
  type: string;
  serverMasked: string;
  serverPort: number | null;
  source: "subscription" | "manual";
}

export interface ProxyStateFile {
  version: 1;
  mode: ProxyMode;
  mixedPort: number;
  clashPort: number;
  manageDnsInTun: boolean;
  subscriptions: ProxySubscriptionRecord[];
  customRules: ProxyRuleItem[];
  lastSyncAt: string | null;
  lastError: string | null;
  importedLegacyAt: string | null;
}

export interface ProxyGroupView {
  name: string;
  type: string;
  now: string;
  all: string[];
  delays: Record<string, number | null>;
}

export interface ProxyConnectionView {
  id: string;
  network: string;
  host: string;
  destinationIP: string;
  destinationPort: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  upload: number;
  download: number;
  start: string;
}

export interface ProxyHealth {
  checkedAt: number;
  node: string;
  direct: boolean;
  google: boolean | null;
  x: boolean | null;
  nodeOk: boolean | null;
  failures: number;
  cooling: string[];
  lastSwitch: { from: string; to: string; at: number } | null;
}

export interface ProxyStatusResponse {
  health?: ProxyHealth;
  supported: boolean;
  running: boolean;
  engine: ProxyEngineSource;
  mode: ProxyMode;
  desiredMode: ProxyMode;
  version: string | null;
  binaryPath: string | null;
  helperInstalled: boolean;
  helperRunning: boolean;
  externalSfmConnected: boolean;
  activeGroup: string;
  activeNode: string | null;
  mixedPort: number;
  clashPort: number;
  nodeCount: number;
  subscriptionCount: number;
  manualNodeCount: number;
  customRuleCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
  configDir: string;
  canImportLegacy: boolean;
}

export interface ProxyOverviewResponse {
  status: ProxyStatusResponse;
  groups: ProxyGroupView[];
  subscriptions: ProxySubscriptionView[];
  manualNodes: ProxyNodeSummary[];
  rules: ProxyRuleItem[];
}

export interface ProxySyncResult {
  okSubs: number;
  totalSubs: number;
  totalNodes: number;
  manualNodes: number;
  skippedUnsupported: number;
  protocols: Record<string, number>;
  reloaded: boolean;
  errors: string[];
}

export interface ProxyDelayResult {
  name: string;
  delay: number | null;
  error?: string;
}

export interface ProxyGroupDelayResult {
  group: string;
  delays: Record<string, number | null>;
}

export interface ProxyImportLegacyResult {
  importedTemplate: boolean;
  importedSubscriptions: number;
  importedManualNodes: number;
  importedExistingNodes: number;
  importedRules: number;
}
