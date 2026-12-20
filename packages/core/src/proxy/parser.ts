import type { ProxyNodeOutbound } from "./types.js";

const RESERVED_TAGS = new Set(["proxy", "auto", "direct", "reject", "block", "dns-out", "ts-ep"]);
const LINK_SCHEME_RE = /^(vless|vmess|trojan|ss|hysteria2|hy2|tuic):\/\//im;

export function decodeBase64Flexible(input: string): string {
  const normalized = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8");
}

export function uniqueTag(base: string, used: Set<string>): string {
  const clean = (base || "node").trim() || "node";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let idx = 2;
  while (used.has(`${clean}-${idx}`)) idx += 1;
  const tag = `${clean}-${idx}`;
  used.add(tag);
  return tag;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isTruthyParam(value: string | null): boolean {
  return value === "1" || value === "true";
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

function parsePort(raw: string | undefined, fallback = 443): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

export function isUnsupportedTransportLine(rawLine: string): boolean {
  const lower = rawLine.toLowerCase();
  return lower.includes("type=xhttp") || lower.includes("type=splithttp");
}

function parseVless(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  if (isUnsupportedTransportLine(uri)) return null;
  const u = new URL(uri);
  const host = stripBrackets(u.hostname);
  if (!host) return null;
  const q = u.searchParams;
  const tag = uniqueTag(safeDecodeURIComponent(u.hash.replace(/^#/, "")) || "vless", used);
  const out: ProxyNodeOutbound = {
    type: "vless",
    tag,
    server: host,
    server_port: parsePort(u.port, 443),
    uuid: safeDecodeURIComponent(u.username || ""),
  };
  const flow = q.get("flow");
  if (flow) out.flow = flow;

  const security = (q.get("security") ?? "").toLowerCase();
  if (security === "tls" || security === "reality") {
    const tls: Record<string, unknown> = {
      enabled: true,
      server_name: q.get("sni") || q.get("peer") || host,
    };
    const alpn = q.get("alpn");
    if (alpn) {
      const list = alpn
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      if (list.length > 0) tls.alpn = list;
    }
    if (isTruthyParam(q.get("allowInsecure")) || isTruthyParam(q.get("insecure"))) {
      tls.insecure = true;
    }
    const fp = q.get("fp");
    if (fp) {
      tls.utls = { enabled: true, fingerprint: fp };
    }
    if (security === "reality") {
      tls.reality = {
        enabled: true,
        public_key: q.get("pbk") ?? "",
        short_id: q.get("sid") ?? "",
      };
      if (!tls.utls) {
        tls.utls = { enabled: true, fingerprint: "chrome" };
      }
    }
    out.tls = tls;
  }

  const net = (q.get("type") ?? "tcp").toLowerCase();
  if (net === "ws") {
    const tr: Record<string, unknown> = { type: "ws", path: q.get("path") || "/" };
    if (q.get("host")) tr.headers = { Host: q.get("host") };
    out.transport = tr;
  } else if (net === "grpc") {
    out.transport = { type: "grpc", service_name: q.get("serviceName") || "" };
  } else if (net === "httpupgrade") {
    const tr: Record<string, unknown> = { type: "httpupgrade", path: q.get("path") || "/" };
    if (q.get("host")) tr.host = q.get("host");
    out.transport = tr;
  }
  return out;
}

function parseHysteria2(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  const normalized = uri.replace(/^hy2:\/\//i, "hysteria2://");
  const u = new URL(normalized);
  const host = stripBrackets(u.hostname);
  if (!host) return null;
  const q = u.searchParams;
  const tag = uniqueTag(safeDecodeURIComponent(u.hash.replace(/^#/, "")) || "hy2", used);
  let password = safeDecodeURIComponent(u.username || "");
  if (u.password) {
    password = `${password}:${safeDecodeURIComponent(u.password)}`;
  }
  const tls: Record<string, unknown> = {
    enabled: true,
    server_name: q.get("sni") || q.get("peer") || host,
  };
  if (isTruthyParam(q.get("insecure")) || isTruthyParam(q.get("allowInsecure"))) {
    tls.insecure = true;
  }
  const out: ProxyNodeOutbound = {
    type: "hysteria2",
    tag,
    server: host,
    server_port: parsePort(u.port, 443),
    password,
    tls,
  };
  const obfs = q.get("obfs");
  if (obfs) {
    out.obfs = {
      type: obfs,
      password: q.get("obfs-password") ?? "",
    };
  }
  return out;
}

function parseTrojan(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  if (isUnsupportedTransportLine(uri)) return null;
  const u = new URL(uri);
  const host = stripBrackets(u.hostname);
  if (!host) return null;
  const q = u.searchParams;
  const tag = uniqueTag(safeDecodeURIComponent(u.hash.replace(/^#/, "")) || "trojan", used);
  const tls: Record<string, unknown> = {
    enabled: true,
    server_name: q.get("sni") || q.get("peer") || host,
  };
  if (isTruthyParam(q.get("allowInsecure")) || isTruthyParam(q.get("insecure"))) {
    tls.insecure = true;
  }
  const out: ProxyNodeOutbound = {
    type: "trojan",
    tag,
    server: host,
    server_port: parsePort(u.port, 443),
    password: safeDecodeURIComponent(u.username || ""),
    tls,
  };
  const net = (q.get("type") ?? "tcp").toLowerCase();
  if (net === "ws") {
    const tr: Record<string, unknown> = { type: "ws", path: q.get("path") || "/" };
    if (q.get("host")) tr.headers = { Host: q.get("host") };
    out.transport = tr;
  } else if (net === "grpc") {
    out.transport = { type: "grpc", service_name: q.get("serviceName") || "" };
  }
  return out;
}

function parseShadowsocks(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  let body = uri.slice("ss://".length);
  let frag = "";
  const hashIdx = body.indexOf("#");
  if (hashIdx >= 0) {
    frag = body.slice(hashIdx + 1);
    body = body.slice(0, hashIdx);
  }
  const qIdx = body.indexOf("?");
  if (qIdx >= 0) {
    body = body.slice(0, qIdx);
  }
  let userinfo: string;
  let hostport: string;
  const atIdx = body.lastIndexOf("@");
  if (atIdx >= 0) {
    userinfo = body.slice(0, atIdx);
    hostport = body.slice(atIdx + 1);
    if (!userinfo.includes(":")) {
      userinfo = decodeBase64Flexible(userinfo);
    }
  } else {
    const decoded = decodeBase64Flexible(body);
    const dAt = decoded.lastIndexOf("@");
    if (dAt < 0) return null;
    userinfo = decoded.slice(0, dAt);
    hostport = decoded.slice(dAt + 1);
  }
  const colonIdx = userinfo.indexOf(":");
  if (colonIdx < 0) return null;
  const method = userinfo.slice(0, colonIdx);
  const password = safeDecodeURIComponent(userinfo.slice(colonIdx + 1));

  const hpColon = hostport.lastIndexOf(":");
  if (hpColon < 0) return null;
  const host = stripBrackets(hostport.slice(0, hpColon));
  const port = parsePort(hostport.slice(hpColon + 1), 0);
  if (!host || !port) return null;

  const tag = uniqueTag(safeDecodeURIComponent(frag) || "ss", used);
  return {
    type: "shadowsocks",
    tag,
    server: host,
    server_port: port,
    method,
    password,
  };
}

function parseVmess(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  const raw = uri.slice("vmess://".length).trim();
  const data = JSON.parse(decodeBase64Flexible(raw)) as Record<string, unknown>;
  const host = typeof data.add === "string" ? stripBrackets(data.add) : "";
  const port = parsePort(String(data.port ?? ""), 0);
  const uuid = typeof data.id === "string" ? data.id : "";
  if (!host || !port || !uuid) return null;
  const tag = uniqueTag((typeof data.ps === "string" && data.ps) || "vmess", used);
  const out: ProxyNodeOutbound = {
    type: "vmess",
    tag,
    server: host,
    server_port: port,
    uuid,
    alter_id: Number(data.aid ?? 0) || 0,
    security: (typeof data.scy === "string" && data.scy) || "auto",
  };
  if (data.tls === "tls") {
    out.tls = {
      enabled: true,
      server_name: (typeof data.sni === "string" && data.sni) || (typeof data.host === "string" && data.host) || host,
    };
  }
  const net = String(data.net ?? "tcp").toLowerCase();
  if (net === "ws") {
    const tr: Record<string, unknown> = {
      type: "ws",
      path: (typeof data.path === "string" && data.path) || "/",
    };
    if (typeof data.host === "string" && data.host) {
      tr.headers = { Host: data.host };
    }
    out.transport = tr;
  } else if (net === "grpc") {
    out.transport = {
      type: "grpc",
      service_name: (typeof data.path === "string" && data.path) || "",
    };
  }
  return out;
}

function parseTuic(uri: string, used: Set<string>): ProxyNodeOutbound | null {
  const u = new URL(uri);
  const host = stripBrackets(u.hostname);
  if (!host) return null;
  const q = u.searchParams;
  const tag = uniqueTag(safeDecodeURIComponent(u.hash.replace(/^#/, "")) || "tuic", used);
  const alpnRaw = q.get("alpn") ?? "h3";
  const alpn = alpnRaw
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const tls: Record<string, unknown> = {
    enabled: true,
    server_name: q.get("sni") || host,
    alpn: alpn.length > 0 ? alpn : ["h3"],
  };
  if (isTruthyParam(q.get("allow_insecure")) || isTruthyParam(q.get("insecure"))) {
    tls.insecure = true;
  }
  return {
    type: "tuic",
    tag,
    server: host,
    server_port: parsePort(u.port, 443),
    uuid: safeDecodeURIComponent(u.username || ""),
    password: safeDecodeURIComponent(u.password || ""),
    congestion_control: q.get("congestion_control") || "bbr",
    tls,
  };
}

export interface ParseLinksResult {
  nodes: ProxyNodeOutbound[];
  skippedUnsupported: number;
  failedLines: number;
}

export function parseProxyLinks(input: string, existingTags?: Iterable<string>): ParseLinksResult {
  let text = input.trim();
  if (!text) return { nodes: [], skippedUnsupported: 0, failedLines: 0 };

  if (!LINK_SCHEME_RE.test(text)) {
    try {
      const decoded = decodeBase64Flexible(text);
      if (decoded.includes("://")) {
        text = decoded;
      }
    } catch {
      // Keep original text
    }
  }

  const used = new Set<string>(RESERVED_TAGS);
  if (existingTags) {
    for (const tag of existingTags) used.add(tag);
  }

  const nodes: ProxyNodeOutbound[] = [];
  let skippedUnsupported = 0;
  let failedLines = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("://")) continue;
    if (isUnsupportedTransportLine(line)) {
      skippedUnsupported += 1;
      continue;
    }
    const scheme = line.slice(0, line.indexOf("://")).toLowerCase();
    try {
      let parsed: ProxyNodeOutbound | null = null;
      if (scheme === "vless") parsed = parseVless(line, used);
      else if (scheme === "hysteria2" || scheme === "hy2") parsed = parseHysteria2(line, used);
      else if (scheme === "trojan") parsed = parseTrojan(line, used);
      else if (scheme === "ss") parsed = parseShadowsocks(line, used);
      else if (scheme === "vmess") parsed = parseVmess(line, used);
      else if (scheme === "tuic") parsed = parseTuic(line, used);
      else {
        skippedUnsupported += 1;
        continue;
      }
      if (parsed) nodes.push(parsed);
      else skippedUnsupported += 1;
    } catch {
      failedLines += 1;
    }
  }

  return { nodes, skippedUnsupported, failedLines };
}

export function nodeIdentityKey(node: ProxyNodeOutbound): string {
  const credential =
    typeof node.uuid === "string"
      ? node.uuid
      : typeof node.password === "string"
        ? node.password
        : "";
  return `${node.type}|${node.server ?? ""}|${node.server_port ?? ""}|${credential}`;
}

export function deduplicateNodes(lists: ProxyNodeOutbound[][]): ProxyNodeOutbound[] {
  const seen = new Set<string>();
  const usedTags = new Set<string>(RESERVED_TAGS);
  const merged: ProxyNodeOutbound[] = [];
  for (const list of lists) {
    for (const item of list) {
      const key = nodeIdentityKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      const copy: ProxyNodeOutbound = { ...item };
      copy.tag = uniqueTag(copy.tag || copy.type || "node", usedTags);
      merged.push(copy);
    }
  }
  return merged;
}

export function maskServerAddress(server: string | undefined): string {
  if (!server) return "";
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(server);
  if (ipv4) {
    return `${ipv4[1]}.${ipv4[2]}.x.${ipv4[4]}`;
  }
  const parts = server.split(".");
  if (parts.length >= 3) {
    return `${parts[0]!.slice(0, 2)}***.${parts.slice(-2).join(".")}`;
  }
  return server;
}

export function maskSubscriptionUrl(url: string): { host: string; urlMasked: string } {
  try {
    const parsed = new URL(url);
    const host = maskServerAddress(parsed.hostname);
    return {
      host,
      urlMasked: `${parsed.protocol}//${host}${parsed.pathname.length > 16 ? `${parsed.pathname.slice(0, 12)}…` : parsed.pathname}`,
    };
  } catch {
    return { host: "invalid", urlMasked: "***" };
  }
}
