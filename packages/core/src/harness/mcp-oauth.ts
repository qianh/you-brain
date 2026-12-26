// Login is initiated on the desktop, never as a model tool. Only the MCP
// transport sees the bearer token. The web client receives no OAuth secrets.
import { createHash, randomUUID } from "node:crypto";
import {
  discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthClientInformationSchema, OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { startOAuthLoopback } from "../auth/oauth-loopback.js";
import { MissionError, type MissionPorts, type MissionServer } from "./types.js";

const session = z.object({
  grantId: z.string().uuid(), issuer: z.string(), expires: z.number().optional(),
  client: OAuthClientInformationSchema, tokens: OAuthTokensSchema,
});
export interface McpCredential { bearer: string; binding: string }
type Session = z.infer<typeof session>;
type Dependencies = { fetch?: FetchLike; openUrl?: (url: string) => Promise<unknown>; now?: () => number };
const expired = () => new MissionError("请在本机的工具与授权里登录这个 MCP 服务");
const accountId = (owner: string, server: MissionServer) => "mission-mcp-" +
  createHash("sha256").update(JSON.stringify([owner, server.id, server.address, server.transport, server.oauth])).digest("hex");

async function discovery(server: MissionServer, fetchImpl: FetchLike, signal: AbortSignal) {
  const resource = new URL(server.address);
  const issuer = server.oauth?.issuer ?? resource.origin;
  const check = (input: string | URL, origins: string[]) => {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || !origins.includes(url.origin)) throw expired();
    return url;
  };
  const fetchFn: FetchLike = async (input, init = {}) => {
    const allowed = !init.method || init.method === "GET" ? [resource.origin, issuer] : [issuer];
    const url = check(input, allowed);
    signal.throwIfAborted();
    return fetchImpl(url, { ...init, credentials: "omit", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  };
  const info = await discoverOAuthServerInfo(resource, { fetchFn });
  const base = check(info.authorizationServerUrl, [issuer]);
  const metadata = info.authorizationServerMetadata;
  if (!metadata || new URL(metadata.issuer).href !== base.href) throw expired();
  for (const url of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint]) {
    if (url) check(url, [issuer]);
  }
  if (info.resourceMetadata) {
    const reported = check(info.resourceMetadata.resource, [resource.origin]);
    if (reported.href !== resource.href && !resource.href.startsWith(reported.href.replace(/\/?$/, "/"))) throw expired();
  }
  return { base, metadata, resource, fetchFn };
}

export class McpOAuth {
  readonly #lifetime = new AbortController();
  readonly #busy = new Map<string, AbortController>();
  readonly #refresh = new Map<string, Promise<McpCredential>>();
  readonly #writes = new Map<string, Promise<void>>();
  readonly #revoking = new Map<string, Promise<void>>();
  readonly #grants = new Map<string, AbortController>();
  constructor(private readonly secrets: MissionPorts["mcpSecrets"], private readonly owner: () => string,
    private readonly deps: Dependencies = {}) {}
  stop() { this.#lifetime.abort(); }
  // Discovery and tool calls must lose access immediately on logout, even
  // when a token was already fetched before the user revoked the grant.
  access(owner: string, server: MissionServer, signal: AbortSignal) {
    if (!server.oauth) return signal;
    const key = accountId(owner, server);
    if (this.#revoking.has(key) || owner !== this.owner()) throw expired();
    let grant = this.#grants.get(key);
    if (!grant) this.#grants.set(key, grant = new AbortController());
    return AbortSignal.any([signal, grant.signal, this.#lifetime.signal]);
  }
  #now() { return this.deps.now?.() ?? Date.now(); }
  #store(owner: string, server: MissionServer) {
    if (this.#lifetime.signal.aborted || !server.oauth || !this.secrets || this.owner() !== owner) throw expired();
    return this.secrets(accountId(owner, server));
  }
  async #save(owner: string, server: MissionServer, value: Session, signal: AbortSignal) {
    signal.throwIfAborted();
    const { tokens } = value;
    if (!/^bearer$/i.test(tokens.token_type) || !tokens.access_token || /[\r\n]/.test(tokens.access_token)) throw expired();
    const expires = tokens.expires_in === undefined ? undefined : this.#now() + tokens.expires_in * 1000;
    const key = accountId(owner, server);
    const write = this.#store(owner, server).set(JSON.stringify({ ...value, expires }));
    this.#writes.set(key, write);
    try { await write; } finally { this.#writes.delete(key); }
    signal.throwIfAborted();
    if (owner !== this.owner()) throw expired();
    return { bearer: tokens.access_token, binding: value.grantId };
  }
  async login(owner: string, server: MissionServer, outer: AbortSignal) {
    const key = accountId(owner, server);
    const oauth = server.oauth;
    if (!oauth || this.#busy.has(key) || this.#revoking.has(key)) throw new MissionError("请检查服务是否启用 OAuth 或正在登录");
    this.#store(owner, server);
    this.#grants.get(key)?.abort();
    this.#grants.delete(key);
    const controller = new AbortController();
    this.#busy.set(key, controller);
    const signal = AbortSignal.any([controller.signal, this.#lifetime.signal, outer, AbortSignal.timeout(180000)]);
    const state = randomUUID();
    try {
      const { metadata, base, resource, fetchFn } = await discovery(server, this.deps.fetch ?? fetch, signal);
      const callback = await startOAuthLoopback(state, { signal, printUrl() {},
        ...(this.deps.openUrl ? { openUrl: this.deps.openUrl } : {}) });
      try {
        const redirectUrl = callback.redirectUri;
        const clientInformation = oauth.clientId ? { client_id: oauth.clientId } : await registerClient(base, {
          metadata, fetchFn, clientMetadata: {
            client_name: "U-Brain", redirect_uris: [redirectUrl], token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
          },
        });
        const { authorizationUrl, codeVerifier } = await startAuthorization(base, {
          metadata, clientInformation, redirectUrl, resource, state, ...(oauth.scope ? { scope: oauth.scope } : {}),
        });
        if (authorizationUrl.origin !== base.origin || this.owner() !== owner) throw expired();
        signal.throwIfAborted();
        const authorizationCode = await callback.authorize(authorizationUrl.href);
        signal.throwIfAborted();
        if (this.owner() !== owner) throw expired();
        const tokens = await exchangeAuthorization(base, {
          metadata, clientInformation, resource, authorizationCode, codeVerifier, redirectUri: redirectUrl, fetchFn,
        });
        await this.#save(owner, server, { grantId: randomUUID(), issuer: base.href, tokens, client: OAuthClientInformationSchema.parse(clientInformation) }, signal);
      } finally { await callback.close(); }
    } catch {
      throw new MissionError("MCP 登录未完成，请核对授权站点、客户端 ID、授权范围或重试登录");
    } finally { this.#busy.delete(key); }
  }
  async logout(owner: string, server: MissionServer) {
    const key = accountId(owner, server);
    if (this.#revoking.has(key)) return this.#revoking.get(key);
    const store = this.#store(owner, server);
    const pending = this.#writes.get(key);
    const revoke = (async () => {
      await pending?.catch(() => undefined);
      await store.delete();
    })();
    this.#revoking.set(key, revoke);
    this.#busy.get(key)?.abort();
    this.#grants.get(key)?.abort();
    this.#grants.delete(key);
    try { await revoke; } finally { this.#revoking.delete(key); }
  }
  async token(owner: string, server: MissionServer, signal: AbortSignal): Promise<McpCredential | undefined> {
    if (!server.oauth) return;
    const key = accountId(owner, server);
    if (this.#revoking.has(key) || signal.aborted || owner !== this.owner()) throw expired();
    if (this.#refresh.has(key)) return this.#refresh.get(key)!;
    if (this.#busy.has(key)) throw expired();
    const pending = this.#load(owner, server, signal, key);
    this.#refresh.set(key, pending);
    try { return await pending; } finally { this.#refresh.delete(key); }
  }
  async #load(owner: string, server: MissionServer, outer: AbortSignal, key: string) {
    const controller = new AbortController();
    this.#busy.set(key, controller);
    const signal = AbortSignal.any([controller.signal, this.#lifetime.signal, outer]);
    try {
      const value = await this.#store(owner, server).get();
      if (!value) throw expired();
      const saved = session.parse(JSON.parse(value));
      signal.throwIfAborted();
      if (this.owner() !== owner) throw expired();
      if (!saved.expires || saved.expires > this.#now() + 30000) return { bearer: saved.tokens.access_token, binding: saved.grantId };
      const refreshToken = saved.tokens.refresh_token;
      if (!refreshToken) throw expired();
      const { metadata, base, resource, fetchFn } = await discovery(server, this.deps.fetch ?? fetch, signal);
      if (base.href !== saved.issuer || this.owner() !== owner) throw expired();
      const next = await refreshAuthorization(base, { metadata, resource, refreshToken, clientInformation: saved.client, fetchFn });
      return await this.#save(owner, server, { ...saved, tokens: { ...next, refresh_token: next.refresh_token ?? refreshToken } }, signal);
    } catch { throw expired(); }
    finally { this.#busy.delete(key); }
  }
}
