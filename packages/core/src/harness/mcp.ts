// Like Alma's electron/mcp-client.ts, bound pagination and keep endpoint IDs
// separate from model-visible names. Only accept locally trusted registrations.
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { UriTemplate } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { McpCredential } from "./mcp-oauth.js";

export type Server = { id: string; transport: "stdio" | "http" | "sse"; address: string; args: string[] };
export type McpEntry = { name: string; description: string; inputSchema: object; digest: string };
type Entry = McpEntry & { uri?: string; template?: UriTemplate };
type Reply = { ok: boolean; output: string };
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
class Rejected extends Error {}
const maxBytes = 2 * 1024 * 1024;
const maxItems = 256;

function network(server: Server, signal: AbortSignal, auth?: McpCredential) {
  const base = new URL(server.address);
  if (
    base.username || base.password || base.search || base.hash || server.args.length ||
    !(base.protocol === "https:" ||
      (base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname)))
  ) {
    throw new Rejected("仅支持已授权的 HTTPS 或本机 HTTP 服务，请勿在地址中添加凭据");
  }
  let left = 4 * maxBytes;
  const guarded: FetchLike = async (input, init = {}) => {
    const url = new URL(input);
    if (
      url.origin !== base.origin || url.username || url.password ||
      (server.transport === "http" && url.href !== base.href)
    ) throw new Rejected("MCP 地址已变化");
    const headers = new Headers(init.headers);
    if (auth) headers.set("authorization", "Bearer " + auth.bearer);
    const response = await fetch(url, {
      ...init, headers,
      credentials: "omit",
      redirect: "error",
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
    });
    if (!response.body) return response;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          left -= bytes.byteLength;
          if (left < 0) throw new Rejected("MCP 响应过大");
          controller.enqueue(bytes);
        },
      }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  if (server.transport === "sse") return new SSEClientTransport(base, { fetch: guarded });
  return new StreamableHTTPClientTransport(base, {
    fetch: guarded,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
}

async function pages<T extends { nextCursor?: string | undefined }>(
  fetchPage: (cursor?: { cursor: string }) => Promise<T>,
  collect: (page: T) => void,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 12; i++) {
    const page = await fetchPage(cursor ? { cursor } : undefined);
    collect(page);
    cursor = page.nextCursor;
    if (!cursor) return;
    if (seen.has(cursor)) throw new Rejected("MCP 服务重复返回同一分页位置");
    seen.add(cursor);
  }
  throw new Rejected("MCP 服务分页过多");
}

async function inventory(client: Client, server: Server, signal: AbortSignal, requested?: string, auth?: McpCredential) {
  const found = new Map<string, Entry>();
  const opts = { signal, timeout: 10000 };
  const caps = client.getServerCapabilities();
  const serverId = hash([server.id, server.transport, server.address, server.args, client.getServerVersion(), ...(auth ? [auth.binding] : [])]);
  let size = 0;
  function add(item: Omit<Entry, "digest">, raw: object) {
    const len = Buffer.byteLength(JSON.stringify(raw));
    size += len;
    if (found.size >= maxItems || size > maxBytes || len > 64000 || item.name.length > 200) {
      throw new Rejected("MCP 目录超出限制");
    }
    if (found.has(item.name)) throw new Rejected("MCP 返回重名工具");
    found.set(item.name, { ...item, description: item.description.slice(0, 1000), digest: hash([serverId, raw]) });
  }
  const resource = requested?.startsWith("resource:");
  const template = requested?.startsWith("template:");
  if (caps?.tools && !resource && !template) {
    await pages((cursor) => client.listTools(cursor, opts), (page) => {
      for (const item of page.tools) {
        if (/^(resource|template):/.test(item.name)) throw new Rejected("MCP 工具与资源名称冲突");
        add(
          { name: item.name, description: item.description ?? item.title ?? "", inputSchema: item.inputSchema },
          item,
        );
      }
    });
  }
  if (caps?.resources && (!requested || resource)) {
    await pages((cursor) => client.listResources(cursor, opts), (page) => {
      for (const item of page.resources) {
        add({
          name: "resource:" + hash(item.uri).slice(0, 20),
          description: "读取资源 " + item.name + " " + (item.description ?? ""),
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          uri: item.uri,
        }, item);
      }
    });
  }
  if (caps?.resources && (!requested || template)) {
    await pages(async (cursor) => {
      try {
        return await client.listResourceTemplates(cursor, opts);
      } catch (e) {
        if (!cursor && e instanceof McpError && e.code === ErrorCode.MethodNotFound) {
          return { resourceTemplates: [], nextCursor: undefined };
        }
        throw e;
      }
    }, (page) => {
      for (const item of page.resourceTemplates) {
        const t = new UriTemplate(item.uriTemplate);
        const names = [...new Set(t.variableNames)];
        const properties = Object.fromEntries(names.map((k) => [k, { type: "string", maxLength: 1000 }]));
        add({
          name: "template:" + hash(item.uriTemplate).slice(0, 20),
          template: t,
          description: "读取模板资源 " + item.name + " " + (item.description ?? ""),
          inputSchema: { type: "object", properties, required: names, additionalProperties: false },
        }, item);
      }
    });
  }
  return found;
}

export class MissionMcp {
  readonly #lifetime = new AbortController();
  stop() {
    this.#lifetime.abort();
  }

  async #session<T>(
    server: Server,
    outer: AbortSignal,
    auth: McpCredential | undefined,
    operation: (client: Client, signal: AbortSignal) => Promise<T>,
  ) {
    const signal = AbortSignal.any([outer, this.#lifetime.signal, AbortSignal.timeout(45000)]);
    signal.throwIfAborted();
    const client = new Client({ name: "u-brain", version: "1.0" }, { capabilities: {} });
    let dir: string | undefined;
    let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport | undefined;
    let cancel!: () => void;
    try {
      if (server.transport === "stdio") {
        if (!isAbsolute(server.address) || await realpath(server.address) !== server.address) {
          throw new Rejected("请配置可信程序的真实绝对路径");
        }
        dir = await realpath(await mkdtemp(join(tmpdir(), "ub-mcp-")));
        // The SDK merges its default env before the explicit env. Override every inherited key.
        const blank = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((k) => [k, ""]));
        transport = new StdioClientTransport({
          command: server.address,
          args: server.args,
          cwd: dir,
          stderr: "ignore",
          maxBufferSize: maxBytes,
          env: { ...blank, HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
        });
      } else transport = network(server, signal, auth);
      signal.throwIfAborted();
      const stopped = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
      });
      const current = transport;
      return await Promise.race([
        stopped,
        (async () => {
          // SDK streamable HTTP models an optional sessionId with an undefined getter.
          await client.connect(current as Transport, { signal, timeout: 10000 });
          signal.throwIfAborted();
          const result = await operation(client, signal);
          signal.throwIfAborted();
          return result;
        })(),
      ]);
    } catch (e) {
      outer.throwIfAborted();
      this.#lifetime.signal.throwIfAborted();
      if (e instanceof Rejected) throw e;
      throw new Error(signal.aborted ? "MCP 服务超时" : "MCP 服务不可用或返回格式不受支持");
    } finally {
      if (cancel) signal.removeEventListener("abort", cancel);
      if (signal.aborted && transport instanceof StdioClientTransport && transport.pid) {
        try {
          process.kill(transport.pid, "SIGTERM");
        } catch { /* already closed */ }
      }
      if (!signal.aborted && transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
        await Promise.race([transport.terminateSession().catch(() => {}), Bun.sleep(1500)]);
      }
      await client.close().catch(() => {});
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async list(server: Server, signal: AbortSignal, auth?: McpCredential): Promise<McpEntry[]> {
    const config = structuredClone(server);
    return this.#session(config, signal, auth, async (client, active) => {
      const entries = await inventory(client, config, active, undefined, auth);
      return Array.from(
        entries.values(),
        ({ name, description, inputSchema, digest }) => ({ name, description, inputSchema, digest }),
      );
    });
  }

  async call(
    server: Server,
    name: string,
    args: Record<string, unknown>,
    digest: string,
    signal: AbortSignal,
    auth?: McpCredential,
  ): Promise<Reply> {
    const config = structuredClone(server);
    const input = structuredClone(args);
    let dispatched = false;
    try {
      return await this.#session(config, signal, auth, async (client, active) => {
        const items = await inventory(client, config, active, name, auth);
        const item = items.get(name);
        if (!item || item.digest !== digest) throw new Rejected("MCP 定义已变化，请重新选择并审批");
        if (
          Buffer.byteLength(JSON.stringify(input)) > 32000 ||
          !new AjvJsonSchemaValidator().getValidator(item.inputSchema)(input).valid
        ) throw new Rejected("参数不符合 MCP 工具定义");
        const opts = { signal: active, timeout: 30000 };
        active.throwIfAborted();
        if (item.uri || item.template) {
          const uri = item.uri ?? item.template!.expand(input as Record<string, string>);
          const result = await client.readResource({ uri }, opts);
          const text = result.contents.flatMap((c) => "text" in c ? [c.text] : []).join("\n");
          return { ok: !!text, output: text.slice(0, 12000) || "MCP 资源无可读文本" };
        }
        // No application retries on tools/call, including timeout and disconnect.
        dispatched = true;
        const reply = CallToolResultSchema.parse(await client.callTool({ name, arguments: input }, undefined, opts));
        const text = reply.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("\n");
        const output = text || (reply.structuredContent ? JSON.stringify(reply.structuredContent) : "未返回文字");
        return { ok: !reply.isError, output: output.slice(0, 12000) };
      });
    } catch (e) {
      signal.throwIfAborted();
      this.#lifetime.signal.throwIfAborted();
      return {
        ok: false,
        output: dispatched
          ? "MCP 调用结果未知，请先核对，不能自动重试"
          : e instanceof Rejected
          ? e.message
          : "MCP 连接、目录或参数验证失败",
      };
    }
  }
}
