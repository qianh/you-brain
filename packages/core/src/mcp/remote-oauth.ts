import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../domain/atomic.js";

export const REMOTE_MCP_SCOPES = ["brain:read", "brain:sessions", "tasks:worker", "brain:write"] as const;
export type RemoteMcpScope = (typeof REMOTE_MCP_SCOPES)[number];

/** 默认最小权限：只读蒸馏大脑（分身/记忆/话题/搜索摘要）+ 任务队列；原始会话全文与写入需显式授予。 */
export const DEFAULT_REMOTE_MCP_SCOPES: readonly RemoteMcpScope[] = ["brain:read", "tasks:worker"];

const ACCESS_TOKEN_TTL_MS = 60 * 60_000; // 1h
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000; // 30d
const AUTH_CODE_TTL_MS = 60_000; // 60s
const DEFAULT_APPROVAL_TTL_MS = 5 * 60_000; // 5m
const MAX_CLIENTS = 64;
const MAX_ACTIVE_TOKENS = 64;
const MAX_REVOKED_TOKENS = 128;
const MAX_MEMORY_ENTRIES = 256;
const APPROVAL_FAIL_WINDOW_MS = 5 * 60_000;
const APPROVAL_FAIL_LIMIT = 5;

const DEFAULT_REDIRECT_HOSTS = [
  "grok.com",
  "www.grok.com",
  "x.ai",
  "api.x.ai",
  "accounts.x.ai",
  "localhost",
  "127.0.0.1",
];

/** 仅精确放行已知外部大站的专用 OAuth 回调路径，避免按整站域名放行扩大攻击面。 */
const DEFAULT_EXACT_REDIRECT_URIS = new Set([
  "https://cursor.com/agents/mcp/oauth/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
]);

const DEFAULT_REDIRECT_SCHEMES = ["grokbot:", "sand:"];

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

export interface OAuthApprovalCodeRecord {
  id: string;
  codeHash: string;
  scopes: RemoteMcpScope[];
  expiresAtMs: number;
  usedAtMs?: number;
  createdAt: string;
}

export interface OAuthTokenRecord {
  id: string;
  clientId: string;
  clientName: string;
  scopes: RemoteMcpScope[];
  accessTokenHash: string;
  refreshTokenHash: string;
  accessExpiresAtMs: number;
  refreshExpiresAtMs: number;
  createdAt: string;
  revokedAt?: string;
}

interface PersistedOAuthState {
  version: 1;
  clients: OAuthClientRecord[];
  approvalCodes: OAuthApprovalCodeRecord[];
  tokens: OAuthTokenRecord[];
}

interface PendingAuthCode {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: RemoteMcpScope[];
  expiresAtMs: number;
}

export interface VerifiedAccessToken {
  tokenId: string;
  clientId: string;
  clientName: string;
  scopes: RemoteMcpScope[];
  expiresAtMs: number;
}

export interface RemoteOAuthOptions {
  dataDir: string;
  /** 公网 HTTPS 源地址，如 https://mcp.example.com（末尾不带斜杠）。 */
  publicOrigin: string;
  /** 是否允许颁发 brain:write 权限；默认 false。 */
  allowWrite?: boolean;
  /** 是否允许颁发 brain:sessions（原始会话与引用全文）权限；默认 false。 */
  allowSessions?: boolean;
  /** 额外放行的 redirect_uri 精确主机名白名单。 */
  allowedRedirectHosts?: string[];
  now?: () => number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/u, "");
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function isAllowedRedirectUri(raw: string, extraHosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (DEFAULT_REDIRECT_SCHEMES.includes(parsed.protocol)) {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:") {
    return host === "127.0.0.1" || host === "localhost";
  }
  if (parsed.protocol !== "https:") return false;
  if (!parsed.search && !parsed.hash && DEFAULT_EXACT_REDIRECT_URIS.has(`${parsed.origin}${parsed.pathname}`)) {
    return true;
  }
  const hosts = new Set([
    ...DEFAULT_REDIRECT_HOSTS,
    ...extraHosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
  ]);
  return hosts.has(host);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatApprovalCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    raw += chars[(bytes[i] ?? 0) % chars.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function normalizeApprovalCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9]/gu, "");
}

/**
 * 单用户自托管 OAuth 2.1 + PKCE 授权存储与 HTTP 处理器（RFC 9728 / RFC 8414 / RFC 7591 / RFC 9700）。
 * 所有敏感令牌与一次性审批码在磁盘上仅保存 SHA-256 哈希，权限 0600。
 */
export class RemoteOAuthService {
  readonly #filePath: string;
  readonly #publicOrigin: string;
  readonly #allowWrite: boolean;
  readonly #allowSessions: boolean;
  readonly #extraHosts: string[];
  readonly #now: () => number;
  readonly #authCodes = new Map<string, PendingAuthCode>();
  readonly #csrfTokens = new Map<string, number>();
  readonly #approvalFailures = new Map<string, number[]>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RemoteOAuthOptions) {
    this.#filePath = join(options.dataDir, "remote-mcp", "oauth.json");
    this.#publicOrigin = normalizeOrigin(options.publicOrigin);
    this.#allowWrite = options.allowWrite === true;
    this.#allowSessions = options.allowSessions === true;
    this.#extraHosts = [...(options.allowedRedirectHosts ?? [])];
    this.#now = options.now ?? Date.now;
  }

  get publicOrigin(): string {
    return this.#publicOrigin;
  }

  #supportedScopes(): RemoteMcpScope[] {
    const scopes: RemoteMcpScope[] = [...DEFAULT_REMOTE_MCP_SCOPES];
    if (this.#allowSessions) scopes.push("brain:sessions");
    if (this.#allowWrite) scopes.push("brain:write");
    return scopes;
  }

  #parseRequestedScopes(raw: string | null | undefined): RemoteMcpScope[] | null {
    const supported = new Set<RemoteMcpScope>(this.#supportedScopes());
    if (!raw || raw.trim() === "") {
      return [...DEFAULT_REMOTE_MCP_SCOPES];
    }
    const requested = raw
      .split(/\s+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const filtered = requested.filter((s): s is RemoteMcpScope => supported.has(s as RemoteMcpScope));
    if (filtered.length === 0) return null;
    return [...new Set(filtered)];
  }

  resourceMetadataUrl(): string {
    return `${this.#publicOrigin}/.well-known/oauth-protected-resource`;
  }

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: `${this.#publicOrigin}/mcp`,
      authorization_servers: [this.#publicOrigin],
      bearer_methods_supported: ["header"],
      scopes_supported: this.#supportedScopes(),
    };
  }

  authorizationServerMetadata(): Record<string, unknown> {
    return {
      issuer: this.#publicOrigin,
      authorization_endpoint: `${this.#publicOrigin}/oauth/authorize`,
      token_endpoint: `${this.#publicOrigin}/oauth/token`,
      registration_endpoint: `${this.#publicOrigin}/oauth/register`,
      revocation_endpoint: `${this.#publicOrigin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: this.#supportedScopes(),
    };
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** 仅文件不存在（ENOENT）时返回空状态；权限或 JSON 损坏直接抛错，避免误覆写清空已有授权。 */
  async #readState(): Promise<PersistedOAuthState> {
    let raw: string;
    try {
      raw = await readFile(this.#filePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return { version: 1, clients: [], approvalCodes: [], tokens: [] };
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedOAuthState>;
    if (!parsed || typeof parsed !== "object") {
      throw new Error("OAuth 状态文件损坏");
    }
    return {
      version: 1,
      clients: Array.isArray(parsed.clients) ? parsed.clients : [],
      approvalCodes: Array.isArray(parsed.approvalCodes) ? parsed.approvalCodes : [],
      tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
    };
  }

  async #writeState(state: PersistedOAuthState): Promise<void> {
    const now = this.#now();
    state.approvalCodes = state.approvalCodes
      .filter((item) => item.expiresAtMs > now && item.usedAtMs === undefined)
      .slice(-20);
    // 保留全部未吊销且未过期的活跃令牌；仅对已吊销记录做定量保留（供 refresh 重放检测），绝不挤掉活跃令牌。
    const active = state.tokens
      .filter((item) => item.revokedAt === undefined && item.refreshExpiresAtMs > now)
      .slice(-MAX_ACTIVE_TOKENS);
    const revoked = state.tokens
      .filter((item) => item.revokedAt !== undefined && item.refreshExpiresAtMs > now)
      .slice(-MAX_REVOKED_TOKENS);
    state.tokens = [...revoked, ...active];
    state.clients = state.clients.slice(-MAX_CLIENTS);
    await mkdir(dirname(this.#filePath), { recursive: true });
    await writeFileAtomic(this.#filePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#filePath, 0o600);
  }

  /** 生成 5 分钟有效的一次性审批码，供 /oauth/authorize 页面人工确认使用。 */
  async createApprovalCode(options?: {
    scopes?: RemoteMcpScope[];
    ttlMs?: number;
  }): Promise<{ code: string; expiresAt: string; scopes: RemoteMcpScope[] }> {
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const now = this.#now();
      const ttlMs = Math.min(Math.max(options?.ttlMs ?? DEFAULT_APPROVAL_TTL_MS, 30_000), 30 * 60_000);
      const supported = new Set<RemoteMcpScope>(this.#supportedScopes());
      const requested = options?.scopes ?? [...DEFAULT_REMOTE_MCP_SCOPES];
      const scopes = [...new Set(requested.filter((scope) => supported.has(scope)))];
      if (scopes.length === 0) {
        throw new Error("审批码请求的权限范围均未被服务端开启");
      }
      const code = formatApprovalCode();
      const normalized = normalizeApprovalCode(code);
      const expiresAtMs = now + ttlMs;
      state.approvalCodes.push({
        id: `ac_${randomBytes(6).toString("hex")}`,
        codeHash: sha256Hex(normalized),
        scopes,
        expiresAtMs,
        createdAt: new Date(now).toISOString(),
      });
      await this.#writeState(state);
      return { code, expiresAt: new Date(expiresAtMs).toISOString(), scopes };
    });
  }

  async listGrants(): Promise<
    Array<{
      id: string;
      clientId: string;
      clientName: string;
      scopes: RemoteMcpScope[];
      createdAt: string;
      accessExpiresAt: string;
      refreshExpiresAt: string;
      active: boolean;
      revokedAt?: string;
    }>
  > {
    const state = await this.#readState();
    const now = this.#now();
    return state.tokens.map((item) => ({
      id: item.id,
      clientId: item.clientId,
      clientName: item.clientName,
      scopes: item.scopes,
      createdAt: item.createdAt,
      accessExpiresAt: new Date(item.accessExpiresAtMs).toISOString(),
      refreshExpiresAt: new Date(item.refreshExpiresAtMs).toISOString(),
      active: item.revokedAt === undefined && item.refreshExpiresAtMs > now,
      ...(item.revokedAt !== undefined ? { revokedAt: item.revokedAt } : {}),
    }));
  }

  async revokeGrant(idOrClientId: string): Promise<number> {
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const nowIso = new Date(this.#now()).toISOString();
      let count = 0;
      for (const item of state.tokens) {
        if (item.revokedAt !== undefined) continue;
        if (idOrClientId === "all" || item.id === idOrClientId || item.clientId === idOrClientId) {
          item.revokedAt = nowIso;
          count += 1;
        }
      }
      if (count > 0) await this.#writeState(state);
      return count;
    });
  }

  async registerClient(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    if (!body || typeof body !== "object") {
      return { status: 400, json: { error: "invalid_client_metadata", error_description: "请求体必须是 JSON 对象" } };
    }
    const raw = body as Record<string, unknown>;
    const rawUris = raw.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 8) {
      return {
        status: 400,
        json: { error: "invalid_redirect_uri", error_description: "必须提供 1~8 个 redirect_uris" },
      };
    }
    const redirectUris: string[] = [];
    for (const uri of rawUris) {
      if (typeof uri !== "string" || !isAllowedRedirectUri(uri, this.#extraHosts)) {
        return {
          status: 400,
          json: {
            error: "invalid_redirect_uri",
            error_description: `回调地址不在精确白名单内：${String(uri)}`,
          },
        };
      }
      redirectUris.push(uri);
    }
    const clientName =
      typeof raw.client_name === "string" && raw.client_name.trim() !== ""
        ? raw.client_name.trim().slice(0, 80)
        : "Remote MCP Client";

    return this.#enqueue(async () => {
      const state = await this.#readState();
      const clientId = `ubmc_${randomBytes(12).toString("hex")}`;
      const now = this.#now();
      const record: OAuthClientRecord = {
        clientId,
        clientName,
        redirectUris,
        createdAt: new Date(now).toISOString(),
      };
      state.clients.push(record);
      await this.#writeState(state);
      return {
        status: 201,
        json: {
          client_id: clientId,
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          client_id_issued_at: Math.floor(now / 1000),
        },
      };
    });
  }

  async verifyBearer(header: string | null): Promise<VerifiedAccessToken | null> {
    if (!header || !header.startsWith("Bearer ")) return null;
    const raw = header.slice("Bearer ".length).trim();
    if (raw.length < 16) return null;
    const hash = sha256Hex(raw);
    const state = await this.#readState();
    const now = this.#now();
    for (const item of state.tokens) {
      if (item.revokedAt !== undefined) continue;
      if (item.accessExpiresAtMs <= now) continue;
      if (safeEqual(item.accessTokenHash, hash)) {
        return {
          tokenId: item.id,
          clientId: item.clientId,
          clientName: item.clientName,
          scopes: item.scopes,
          expiresAtMs: item.accessExpiresAtMs,
        };
      }
    }
    return null;
  }

  async handleAuthorize(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const params = url.searchParams;
      const checked = await this.#validateAuthorizeParams({
        clientId: params.get("client_id") ?? "",
        redirectUri: params.get("redirect_uri") ?? "",
        responseType: params.get("response_type") ?? "",
        codeChallenge: params.get("code_challenge") ?? "",
        codeChallengeMethod: params.get("code_challenge_method") ?? "",
        scope: params.get("scope") ?? "",
        state: params.get("state") ?? "",
      });
      if (!checked.ok) {
        return new Response(checked.error, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      const csrf = this.#issueCsrf();
      return this.#renderConsentPage({ ...checked.value, csrf });
    }

    if (request.method === "POST") {
      const form = await request.formData().catch(() => null);
      if (!form) return new Response("无效表单", { status: 400 });
      const csrf = String(form.get("csrf") ?? "");
      const csrfExp = this.#csrfTokens.get(csrf);
      this.#csrfTokens.delete(csrf);
      if (csrfExp === undefined || csrfExp <= this.#now()) {
        return new Response("授权页已过期，请从客户端重新发起连接。", {
          status: 400,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const checked = await this.#validateAuthorizeParams({
        clientId: String(form.get("client_id") ?? ""),
        redirectUri: String(form.get("redirect_uri") ?? ""),
        responseType: "code",
        codeChallenge: String(form.get("code_challenge") ?? ""),
        codeChallengeMethod: String(form.get("code_challenge_method") ?? "S256"),
        scope: String(form.get("scope") ?? ""),
        state: String(form.get("state") ?? ""),
      });
      if (!checked.ok) {
        return new Response(checked.error, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      const decision = String(form.get("decision") ?? "approve");
      const redirect = new URL(checked.value.redirectUri);
      if (decision === "deny") {
        redirect.searchParams.set("error", "access_denied");
        if (checked.value.state) redirect.searchParams.set("state", checked.value.state);
        return this.#renderRedirectBridge(redirect.toString(), "已拒绝授权，正在返回客户端…");
      }

      if (this.#isRateLimited(checked.value.client.clientId)) {
        return this.#renderConsentPage(
          { ...checked.value, csrf: this.#issueCsrf(), errorMessage: "审批码尝试次数过多，请 5 分钟后再试" },
          429,
        );
      }

      const approvalRaw = String(form.get("approval_code") ?? "");
      const consumed = await this.#consumeApprovalCode(approvalRaw);
      if (!consumed.ok) {
        this.#recordApprovalFailure(checked.value.client.clientId);
        return this.#renderConsentPage(
          { ...checked.value, csrf: this.#issueCsrf(), errorMessage: consumed.error },
          403,
        );
      }

      // 实际授权范围严格为“请求范围”与“审批码允许范围”的交集；交集为空直接拒绝，绝不回退提权。
      const granted = checked.value.scopes.filter((s) => consumed.scopes.includes(s));
      if (granted.length === 0) {
        redirect.searchParams.set("error", "invalid_scope");
        if (checked.value.state) redirect.searchParams.set("state", checked.value.state);
        return this.#renderRedirectBridge(redirect.toString(), "权限范围不匹配，正在返回客户端…");
      }
      const authCode = `ubac_${randomBytes(24).toString("base64url")}`;
      const codeHash = sha256Hex(authCode);
      this.#putAuthCode(codeHash, {
        codeHash,
        clientId: checked.value.client.clientId,
        redirectUri: checked.value.redirectUri,
        codeChallenge: checked.value.codeChallenge,
        scopes: granted,
        expiresAtMs: this.#now() + AUTH_CODE_TTL_MS,
      });
      redirect.searchParams.set("code", authCode);
      if (checked.value.state) redirect.searchParams.set("state", checked.value.state);
      return this.#renderRedirectBridge(redirect.toString(), "授权成功，正在返回客户端…");
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  async handleToken(request: Request): Promise<Response> {
    if (request.method !== "POST") return Response.json({ error: "invalid_request" }, { status: 405 });
    const params = await this.#readFormOrJson(request);
    if (!params) {
      return Response.json({ error: "invalid_request", error_description: "无法解析参数" }, { status: 400 });
    }
    // 兼容部分公开客户端（token_endpoint_auth_method=none）通过 HTTP Basic 传递 client_id；不做密钥认证。
    const auth = request.headers.get("authorization") ?? "";
    const basicMatch = /^basic\s+(.+)$/iu.exec(auth.trim());
    if (basicMatch?.[1]) {
      let decoded = "";
      try {
        decoded = Buffer.from(basicMatch[1].trim(), "base64").toString("utf8");
      } catch {
        return Response.json({ error: "invalid_request", error_description: "无效的 Basic 认证头" }, { status: 400 });
      }
      const colon = decoded.indexOf(":");
      const rawCid = colon >= 0 ? decoded.slice(0, colon) : decoded;
      let basicCid = rawCid;
      try {
        basicCid = decodeURIComponent(rawCid.replaceAll("+", " "));
      } catch {
        basicCid = rawCid;
      }
      const bodyCid = params.get("client_id");
      if (bodyCid && basicCid && bodyCid !== basicCid) {
        return Response.json(
          { error: "invalid_request", error_description: "请求体与 Basic 头中的 client_id 不一致" },
          { status: 400 },
        );
      }
      if (!bodyCid && basicCid) {
        params.set("client_id", basicCid);
      }
    }
    const grantType = params.get("grant_type") ?? "";
    if (grantType === "authorization_code") {
      return this.#exchangeAuthCode(params);
    }
    if (grantType === "refresh_token") {
      return this.#exchangeRefreshToken(params);
    }
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  async handleRevoke(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const params = await this.#readFormOrJson(request);
    const raw = params?.get("token")?.trim() ?? "";
    if (raw !== "") {
      const hash = sha256Hex(raw);
      await this.#enqueue(async () => {
        const state = await this.#readState();
        const nowIso = new Date(this.#now()).toISOString();
        let changed = false;
        for (const item of state.tokens) {
          if (item.revokedAt !== undefined) continue;
          if (safeEqual(item.accessTokenHash, hash) || safeEqual(item.refreshTokenHash, hash)) {
            item.revokedAt = nowIso;
            changed = true;
          }
        }
        if (changed) await this.#writeState(state);
      });
    }
    return new Response(null, { status: 200 });
  }

  async #readFormOrJson(request: Request): Promise<URLSearchParams | null> {
    const contentType = request.headers.get("content-type") ?? "";
    try {
      const text = await request.text();
      if (contentType.includes("application/json")) {
        const obj = JSON.parse(text) as Record<string, unknown>;
        const out = new URLSearchParams();
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === "string") out.set(k, v);
        }
        return out;
      }
      return new URLSearchParams(text);
    } catch {
      return null;
    }
  }

  async #exchangeAuthCode(params: URLSearchParams): Promise<Response> {
    const code = params.get("code") ?? "";
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const codeVerifier = params.get("code_verifier") ?? "";
    if (!code || !clientId || !redirectUri || codeVerifier.length < 43 || codeVerifier.length > 128) {
      return Response.json(
        { error: "invalid_request", error_description: "缺少必要参数或 code_verifier 长度不符合 RFC 7636（43~128）" },
        { status: 400 },
      );
    }
    const codeHash = sha256Hex(code);
    const pending = this.#authCodes.get(codeHash);
    this.#authCodes.delete(codeHash);
    if (!pending || pending.expiresAtMs <= this.#now()) {
      return Response.json({ error: "invalid_grant", error_description: "授权码无效或已过期" }, { status: 400 });
    }
    if (pending.clientId !== clientId || pending.redirectUri !== redirectUri) {
      return Response.json({ error: "invalid_grant", error_description: "客户端或回调地址不匹配" }, { status: 400 });
    }
    const computed = sha256Base64Url(codeVerifier);
    if (!safeEqual(computed, pending.codeChallenge)) {
      return Response.json({ error: "invalid_grant", error_description: "PKCE 校验失败" }, { status: 400 });
    }

    return this.#enqueue(async () => {
      const state = await this.#readState();
      const client = state.clients.find((item) => item.clientId === clientId);
      if (!client) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      const issued = this.#issueTokenPair(client, pending.scopes);
      state.tokens.push(issued.record);
      await this.#writeState(state);
      return Response.json(issued.response, {
        status: 200,
        headers: { "cache-control": "no-store", pragma: "no-cache" },
      });
    });
  }

  async #exchangeRefreshToken(params: URLSearchParams): Promise<Response> {
    const refreshToken = params.get("refresh_token") ?? "";
    const clientId = params.get("client_id") ?? "";
    if (!refreshToken || !clientId) {
      return Response.json({ error: "invalid_request", error_description: "缺少 refresh_token 或 client_id" }, { status: 400 });
    }
    const hash = sha256Hex(refreshToken);
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const now = this.#now();
      const matched = state.tokens.find((item) => safeEqual(item.refreshTokenHash, hash));
      if (!matched) {
        return Response.json({ error: "invalid_grant", error_description: "refresh_token 无效" }, { status: 400 });
      }
      // RFC 9700 重放检测：已吊销的 refresh_token 被再次使用 → 吊销该客户端全部活跃令牌。
      if (matched.revokedAt !== undefined) {
        const nowIso = new Date(now).toISOString();
        let revokedCount = 0;
        for (const item of state.tokens) {
          if (item.clientId === matched.clientId && item.revokedAt === undefined) {
            item.revokedAt = nowIso;
            revokedCount += 1;
          }
        }
        if (revokedCount > 0) await this.#writeState(state);
        return Response.json(
          { error: "invalid_grant", error_description: "检测到 refresh_token 重放，已吊销该客户端授权" },
          { status: 400 },
        );
      }
      if (matched.refreshExpiresAtMs <= now || matched.clientId !== clientId) {
        return Response.json({ error: "invalid_grant", error_description: "refresh_token 已过期或 client_id 不匹配" }, { status: 400 });
      }
      const client = state.clients.find((item) => item.clientId === matched.clientId) ?? {
        clientId: matched.clientId,
        clientName: matched.clientName,
        redirectUris: [],
        createdAt: matched.createdAt,
      };
      matched.revokedAt = new Date(now).toISOString();
      const issued = this.#issueTokenPair(client, matched.scopes);
      state.tokens.push(issued.record);
      await this.#writeState(state);
      return Response.json(issued.response, {
        status: 200,
        headers: { "cache-control": "no-store", pragma: "no-cache" },
      });
    });
  }

  #issueTokenPair(client: OAuthClientRecord, scopes: RemoteMcpScope[]) {
    const now = this.#now();
    const accessToken = `ubma_${randomBytes(32).toString("base64url")}`;
    const refreshToken = `ubmr_${randomBytes(32).toString("base64url")}`;
    const record: OAuthTokenRecord = {
      id: `tok_${randomBytes(8).toString("hex")}`,
      clientId: client.clientId,
      clientName: client.clientName,
      scopes,
      accessTokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(refreshToken),
      accessExpiresAtMs: now + ACCESS_TOKEN_TTL_MS,
      refreshExpiresAtMs: now + REFRESH_TOKEN_TTL_MS,
      createdAt: new Date(now).toISOString(),
    };
    return {
      record,
      response: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: scopes.join(" "),
      },
    };
  }

  async #consumeApprovalCode(raw: string): Promise<{ ok: true; scopes: RemoteMcpScope[] } | { ok: false; error: string }> {
    const normalized = normalizeApprovalCode(raw);
    if (normalized.length < 6) {
      return { ok: false, error: "请输入有效的 8 位一次性审批码（在 VPS 上运行 you-brain mcp-auth code 获取）" };
    }
    const hash = sha256Hex(normalized);
    return this.#enqueue(async () => {
      const state = await this.#readState();
      const now = this.#now();
      const matched = state.approvalCodes.find(
        (item) => item.usedAtMs === undefined && item.expiresAtMs > now && safeEqual(item.codeHash, hash),
      );
      if (!matched) {
        return { ok: false, error: "审批码不正确、已使用或已过期，请重新生成" };
      }
      matched.usedAtMs = now;
      await this.#writeState(state);
      return { ok: true, scopes: matched.scopes };
    });
  }

  async #validateAuthorizeParams(input: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    state: string;
  }): Promise<
    | {
        ok: true;
        value: {
          client: OAuthClientRecord;
          redirectUri: string;
          codeChallenge: string;
          scopes: RemoteMcpScope[];
          state: string;
        };
      }
    | { ok: false; error: string }
  > {
    if (input.responseType !== "code") return { ok: false, error: "仅支持 response_type=code" };
    if (!input.codeChallenge || input.codeChallengeMethod !== "S256") {
      return { ok: false, error: "必须使用 PKCE S256（code_challenge + code_challenge_method=S256）" };
    }
    const state = await this.#readState();
    const client = state.clients.find((item) => item.clientId === input.clientId);
    if (!client) return { ok: false, error: "未知的 client_id，请先完成动态注册" };
    if (!client.redirectUris.includes(input.redirectUri)) {
      return { ok: false, error: "redirect_uri 与注册记录不匹配" };
    }
    const scopes = this.#parseRequestedScopes(input.scope);
    if (!scopes) {
      return { ok: false, error: "请求的权限范围（scope）不被服务端支持" };
    }
    return {
      ok: true,
      value: { client, redirectUri: input.redirectUri, codeChallenge: input.codeChallenge, scopes, state: input.state },
    };
  }

  #issueCsrf(): string {
    this.#pruneMemory();
    const csrf = randomBytes(16).toString("hex");
    if (this.#csrfTokens.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.#csrfTokens.keys().next().value;
      if (oldest !== undefined) this.#csrfTokens.delete(oldest);
    }
    this.#csrfTokens.set(csrf, this.#now() + 10 * 60_000);
    return csrf;
  }

  #putAuthCode(codeHash: string, entry: PendingAuthCode): void {
    this.#pruneMemory();
    if (this.#authCodes.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.#authCodes.keys().next().value;
      if (oldest !== undefined) this.#authCodes.delete(oldest);
    }
    this.#authCodes.set(codeHash, entry);
  }

  #isRateLimited(clientId: string): boolean {
    const now = this.#now();
    const recent = (this.#approvalFailures.get(clientId) ?? []).filter((ts) => now - ts < APPROVAL_FAIL_WINDOW_MS);
    if (recent.length === 0) {
      this.#approvalFailures.delete(clientId);
      return false;
    }
    this.#approvalFailures.set(clientId, recent);
    return recent.length >= APPROVAL_FAIL_LIMIT;
  }

  #recordApprovalFailure(clientId: string): void {
    const now = this.#now();
    const recent = (this.#approvalFailures.get(clientId) ?? []).filter((ts) => now - ts < APPROVAL_FAIL_WINDOW_MS);
    recent.push(now);
    this.#approvalFailures.set(clientId, recent);
  }

  #renderConsentPage(
    data: {
      client: OAuthClientRecord;
      redirectUri: string;
      codeChallenge: string;
      scopes: RemoteMcpScope[];
      state: string;
      csrf: string;
      errorMessage?: string;
    },
    status = 200,
  ): Response {
    const scopeLabels: Record<RemoteMcpScope, string> = {
      "brain:read": "读取你的数字分身、记忆、话题册、今日摘要与搜索摘要（只读）",
      "brain:sessions": "读取原始会话与 Notion 页面/引用全文（需显式开启）",
      "tasks:worker": "认领 U-Brain 派发的任务并回传进度与产物",
      "brain:write": "向 U-Brain 记忆写入新条目（需显式开启）",
    };
    const scopeHtml = data.scopes
      .map((s) => `<li><code>${escapeHtml(s)}</code> — ${escapeHtml(scopeLabels[s])}</li>`)
      .join("");
    const errHtml = data.errorMessage
      ? `<div class="err">${escapeHtml(data.errorMessage)}</div>`
      : "";
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>U-Brain Remote MCP 授权确认</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #e6e8ec; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { max-width: 460px; width: 100%; background: #171a21; border: 1px solid #2a303c; border-radius: 14px; padding: 24px; box-shadow: 0 12px 40px rgba(0,0,0,.35); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 14px; color: #a7b0c0; line-height: 1.5; margin: 0 0 12px; }
  .redir { background: #11141a; border: 1px solid #2a303c; border-radius: 8px; padding: 8px 10px; font-size: 12px; color: #9db0d1; word-break: break-all; margin-bottom: 14px; }
  ul { padding-left: 18px; margin: 0 0 18px; font-size: 13px; color: #cfd6e4; }
  li { margin-bottom: 6px; }
  code { background: #222733; padding: 2px 6px; border-radius: 5px; font-size: 12px; }
  label { display: block; font-size: 13px; margin-bottom: 6px; color: #cfd6e4; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 16px; letter-spacing: 2px; text-transform: uppercase; background: #0f1115; border: 1px solid #343c4d; border-radius: 8px; color: #fff; margin-bottom: 14px; }
  .err { background: #3b1c22; border: 1px solid #7f2f3c; color: #ffb3be; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .row { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .ok { background: #4f7cff; color: #fff; }
  .no { background: #262c38; color: #c7d0e0; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权 ${escapeHtml(data.client.clientName)} 连接 U-Brain</h1>
    <p>该客户端申请访问你的个人大脑 Remote MCP，回调地址如下（请核对）：</p>
    <div class="redir">${escapeHtml(data.redirectUri)}</div>
    <ul>${scopeHtml}</ul>
    ${errHtml}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(data.client.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(data.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(data.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="scope" value="${escapeHtml(data.scopes.join(" "))}" />
      <input type="hidden" name="state" value="${escapeHtml(data.state)}" />
      <label for="code">一次性审批码（在 VPS 运行 <code>you-brain mcp-auth code</code> 获取）</label>
      <input id="code" name="approval_code" type="text" placeholder="XXXX-XXXX" autocomplete="one-time-code" required />
      <div class="row">
        <button class="no" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="ok" type="submit" name="decision" value="approve">确认授权</button>
      </div>
    </form>
  </div>
</body>
</html>`;
    return new Response(html, {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        // 表单页严格限制 form-action 'self' 防止表单注入外泄审批码；
        // 授权结果通过 200 中转页（meta refresh）跳转，避免 Chromium 把 form-action 沿多跳 302 链误拦截客户端回调。
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      },
    });
  }

  #renderRedirectBridge(targetUrl: string, heading: string): Response {
    const escapedUrl = escapeHtml(targetUrl);
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="refresh" content="0;url=${escapedUrl}" />
<title>U-Brain Remote MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #e6e8ec; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { max-width: 420px; width: 100%; background: #171a21; border: 1px solid #2a303c; border-radius: 14px; padding: 24px; text-align: center; }
  h1 { font-size: 17px; margin: 0 0 10px; }
  p { font-size: 13px; color: #a7b0c0; margin: 0 0 18px; }
  a { display: inline-block; padding: 10px 18px; border-radius: 8px; background: #4f7cff; color: #fff; text-decoration: none; font-size: 14px; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>如果浏览器未自动跳转，请点击下方按钮完成返回。</p>
    <a href="${escapedUrl}">继续返回客户端</a>
  </div>
</body>
</html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    });
  }

  #pruneMemory(): void {
    const now = this.#now();
    for (const [k, exp] of this.#csrfTokens) if (exp <= now) this.#csrfTokens.delete(k);
    for (const [k, v] of this.#authCodes) if (v.expiresAtMs <= now) this.#authCodes.delete(k);
  }
}
