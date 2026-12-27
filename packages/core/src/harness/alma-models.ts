// The official Alma client speaks standard OpenAI/Anthropic HTTP and native ACP.
// Keep API keys and CLI invocations inside U-Brain:
// - HTTP API / Magpie providers are transparently reverse-proxied with real keys injected
//   from U-Brain's secret store (zero key material written into Alma's SQLite DB, 100%
//   native tools / streaming / reasoning / caching fidelity).
// - ACP providers (Antigravity, Cursor, etc.) are synced directly as Alma native `type: "acp"`.
// - Legacy CLI subscriptions use the U-Brain adapter with `reasoning_effort` passthrough.
import { randomUUID } from "node:crypto";
import { UNIFIED_API_PRESETS, type UnifiedProviderEntry } from "../llm/registry-types.js";
import type { LlmCompleteRequest, LlmImage } from "../llm/types.js";
import type { MissionPorts } from "./types.js";

const alias = (name: string) => name || "default";
const prefix = "ubrain-";

type Chat = {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown }>;
  stream?: boolean;
  tools?: unknown[];
  reasoning_effort?: string;
};

function mapReasoningEffort(value: string | undefined): "low" | "medium" | "high" | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "minimal" || v === "low" || v === "none") return "low";
  if (v === "medium") return "medium";
  if (v === "high" || v === "xhigh" || v === "max") return "high";
  return undefined;
}

function asRequest(chat: Chat, signal: AbortSignal): LlmCompleteRequest {
  const images: LlmImage[] = [];
  const system: string[] = [];
  const messages: string[] = [];
  for (const m of chat.messages) {
    const content = Array.isArray(m.content)
      ? m.content
          .map((part) => {
            if (part?.type === "text") return part.text;
            const image = /^data:image\/(png|jpeg);base64,([a-z0-9+/=]+)$/i.exec(part?.image_url?.url ?? "");
            if (!image) throw Error("Unsupported attachment");
            images.push({
              mime: image[1] === "png" ? "image/png" : "image/jpeg",
              bytes: Buffer.from(image[2]!, "base64"),
            });
            return "[image " + images.length + "]";
          })
          .join("\n")
      : String(m.content ?? "");
    if (m.role === "system" || m.role === "developer") system.push(content);
    else messages.push(m.role + ": " + content + (m.tool_calls ? JSON.stringify(m.tool_calls) : ""));
  }
  if (chat.tools?.length) {
    system.push(
      'To request one available tool, reply ONLY with JSON {"tool":"function name","arguments":{}}. ' +
        "When no tool is needed reply normally. Available tools: " +
        JSON.stringify(chat.tools),
    );
  }
  const reasoningEffort = mapReasoningEffort(chat.reasoning_effort);
  return {
    system: system.join("\n"),
    user: messages.join("\n"),
    images,
    signal,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function toolCall(text: string, tools: unknown[]) {
  try {
    const parsed = JSON.parse(text.trim().replace(/^\x60\x60\x60(json)?\s*|\x60\x60\x60$/g, ""));
    if (
      typeof parsed?.tool !== "string" ||
      !tools.some((t) => (t as { function?: { name?: string } })?.function?.name === parsed.tool)
    ) {
      return;
    }
    return {
      id: "call_" + randomUUID(),
      type: "function",
      function: { name: parsed.tool, arguments: JSON.stringify(parsed.arguments ?? {}) },
    };
  } catch {
    return;
  }
}

const HOP_BY_HOP_REQUEST = new Set([
  "host",
  "authorization",
  "x-api-key",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "accept-encoding",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);

const HOP_BY_HOP_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "upgrade",
]);

function joinProxyUpstream(baseUrl: string, subpath: string, isAnthropic: boolean, search: string): string {
  const base = baseUrl.replace(/\/+$/u, "");
  let rest = subpath.startsWith("/") ? subpath : "/" + subpath;
  if (isAnthropic && base.endsWith("/v1") && (rest === "/v1" || rest.startsWith("/v1/"))) {
    rest = rest.slice(3) || "/";
  }
  return base + rest + search;
}

function isAuthorized(request: Request, key: string): boolean {
  if (request.headers.get("authorization") === "Bearer " + key) return true;
  if (request.headers.get("x-api-key") === key) return true;
  return false;
}

function visibleApiModels(entry: UnifiedProviderEntry): string[] {
  const visible = entry.models.filter((m) => m.trim() !== "" && !entry.hidden.includes(m));
  if (visible.length > 0) return visible;
  const preset = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : undefined;
  return preset?.defaultModel ? [preset.defaultModel] : [];
}

export function createAlmaModels(ports: MissionPorts, active: () => boolean) {
  const registry = ports.modelRegistry;
  if (!registry && !ports.providers) return;
  const key = randomUUID();

  const legacyProfiles = () =>
    (ports.providers?.() ?? [])
      .filter((p) => p.enabled)
      .map((p) => ({
        ...p,
        models: p.models.filter((m) => !p.hidden.includes(m)),
      }))
      .filter((p) => p.models.length);

  async function proxyApiRequest(
    request: Request,
    entry: UnifiedProviderEntry,
    subpath: string,
    search: string,
  ): Promise<Response> {
    const fail = (status: number, message: string) => Response.json({ error: { message } }, { status });
    const preset = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : UNIFIED_API_PRESETS.custom;
    const baseUrl = (entry.baseUrl || preset.baseUrl).replace(/\/+$/u, "");
    if (!baseUrl) return fail(502, "服务商未配置接口地址");
    const isAnthropic = entry.apiFormat === "anthropic" || preset.apiFormat === "anthropic";
    const apiKey = (await registry!.getApiKey(entry)) ?? "";
    const requiresKey = entry.requiresApiKey ?? preset.requiresApiKey;
    if (requiresKey && !apiKey) return fail(401, `缺少 API Key（${entry.name}）`);

    const upstreamUrl = joinProxyUpstream(baseUrl, subpath, isAnthropic, search);
    const headers = new Headers();
    request.headers.forEach((value, name) => {
      if (!HOP_BY_HOP_REQUEST.has(name.toLowerCase())) headers.set(name, value);
    });
    if (isAnthropic) {
      headers.set("x-api-key", apiKey);
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    } else if (apiKey) {
      headers.set("authorization", "Bearer " + apiKey);
    }

    try {
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        ...(hasBody ? { body: await request.arrayBuffer() } : {}),
        redirect: "error",
        signal: request.signal,
      });
      const outHeaders = new Headers();
      upstream.headers.forEach((value, name) => {
        if (!HOP_BY_HOP_RESPONSE.has(name.toLowerCase())) outHeaders.set(name, value);
      });
      outHeaders.set("cache-control", "no-store");
      return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
    } catch {
      return fail(502, `无法连接上游服务商 ${entry.name}`);
    }
  }

  async function handleCliOrLegacyChat(
    request: Request,
    profileId: string,
    models: string[],
    resolveBackend: (model: string) => Promise<import("../llm/types.js").LlmBackend | null>,
  ): Promise<Response> {
    const fail = (status: number, message: string) => Response.json({ error: { message } }, { status });
    if (request.method !== "POST") return fail(405, "Expected POST");
    try {
      const chat = (await request.json()) as Chat;
      const model = models.find((m) => alias(m) === chat.model);
      if (model === undefined || !Array.isArray(chat.messages)) return fail(400, "Invalid model or messages");
      const backend = await resolveBackend(model);
      if (!backend || !active()) return fail(403, "Model unavailable");
      const input = asRequest(chat, request.signal);
      const info = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model: chat.model };
      const finish = (text: string) => {
        const call = chat.tools?.length && toolCall(text, chat.tools);
        return call ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: text };
      };
      if (!chat.stream) {
        const message = finish(await backend.complete(input));
        return Response.json({
          ...info,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
        });
      }
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            try {
              const push = (delta: unknown, end: string | null = null) => {
                const event = { ...info, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: end }] };
                controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
              };
              push({ role: "assistant" });
              let sent = "";
              const emit = (s: string) => {
                if (s.startsWith(sent) && s.length > sent.length) {
                  push({ content: s.slice(sent.length) });
                  sent = s;
                }
              };
              const text =
                backend.completeStream && !chat.tools?.length
                  ? await backend.completeStream(input, emit)
                  : await backend.complete(input);
              const message = finish(text);
              if (message.tool_calls) push({ tool_calls: [{ index: 0, ...message.tool_calls[0] }] });
              else emit(text);
              push({}, message.tool_calls ? "tool_calls" : "stop");
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            } catch {
              controller.close();
            }
          },
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
      );
    } catch {
      return fail(502, `U-Brain 模型调用失败（${profileId}），请在电脑端检查模型连接`);
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 32 * 1024 * 1024,
    async fetch(request) {
      const fail = (status: number, message: string) => Response.json({ error: { message } }, { status });
      if (!active() || !isAuthorized(request, key)) return fail(401, "Unauthorized");
      const url = new URL(request.url);

      if (registry) {
        const match = /^\/([a-z0-9-]+)(\/.*)$/u.exec(url.pathname);
        if (!match?.[1] || !match[2]) return fail(404, "Provider unavailable");
        const providerId = match[1];
        const tail = match[2];
        const data = await registry.ensureLoaded();
        const entry = data.providers.find((p) => p.id === providerId && p.enabled);
        if (!entry) return fail(404, "Provider unavailable");

        if (entry.kind === "api") {
          const isAnthropic =
            entry.apiFormat === "anthropic" ||
            (entry.preset ? UNIFIED_API_PRESETS[entry.preset].apiFormat === "anthropic" : false);
          if (!isAnthropic && tail === "/v1/models" && request.method === "GET") {
            const visible = visibleApiModels(entry);
            return Response.json({ object: "list", data: visible.map((m) => ({ id: m, object: "model" })) });
          }
          const subpath = !isAnthropic && (tail === "/v1" || tail.startsWith("/v1/")) ? tail.slice(3) || "/" : tail;
          return proxyApiRequest(request, entry, subpath, url.search);
        }

        if (entry.kind === "cli") {
          const visible = entry.models.filter((m) => !entry.hidden.includes(m));
          if (tail === "/v1/models" && request.method === "GET") {
            return Response.json({ object: "list", data: visible.map((m) => ({ id: alias(m), object: "model" })) });
          }
          if (tail === "/v1/chat/completions") {
            return handleCliOrLegacyChat(request, entry.id, visible, (model) =>
              registry.createBackend({ providerId: entry.id, model }),
            );
          }
        }
        return fail(404, "Route unavailable");
      }

      // Legacy fallback path (used by tests passing ports.providers directly without UnifiedModelRegistry).
      const path = /^\/([a-z0-9-]+)\/v1\/(models|chat\/completions)$/u.exec(url.pathname);
      const profile = legacyProfiles().find((p) => p.id === path?.[1]);
      if (!path || !profile) return fail(404, "Provider unavailable");
      if (path[2] === "models") {
        return Response.json({ object: "list", data: profile.models.map((m) => ({ id: alias(m), object: "model" })) });
      }
      return handleCliOrLegacyChat(request, profile.id, profile.models, (model) =>
        ports.backend ? ports.backend(model, { model, profile: profile.id }) : Promise.resolve(null),
      );
    },
    error: () => new Response(null, { status: 502 }),
  });

  async function syncUnified(origin: string): Promise<void> {
    const api = origin + "/api/providers";
    const list = await fetch(api, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!list.ok || !active()) return;
    const existing = (await list.json()) as Array<{
      id: string;
      enabled: boolean;
      availableModels?: Array<{ id: string; name?: string; capabilities?: object; capabilityOverrides?: object }>;
    }>;

    const data = await registry!.ensureLoaded();
    const activeIds = new Set<string>();

    for (const entry of data.providers) {
      if (!entry.enabled || !active()) continue;
      const id = prefix + entry.id;
      const found = existing.find((p) => p.id === id);

      if (entry.kind === "api") {
        const preset = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : UNIFIED_API_PRESETS.custom;
        const requiresKey = entry.requiresApiKey ?? preset.requiresApiKey;
        const hasKey = (await registry!.getApiKey(entry)) !== null;
        if (requiresKey && !hasKey) continue;
        const visible = visibleApiModels(entry);
        if (visible.length === 0) continue;
        const isAnthropic = entry.apiFormat === "anthropic" || preset.apiFormat === "anthropic";
        const payload = isAnthropic
          ? {
              id,
              type: "anthropic",
              name: entry.name,
              enabled: true,
              apiKey: key,
              baseURL: server.url.origin + "/" + entry.id,
              models: visible,
            }
          : {
              id,
              type: "custom",
              apiFormat: "openai",
              name: entry.name,
              enabled: true,
              apiKey: key,
              baseURL: server.url.origin + "/" + entry.id + "/v1",
              models: visible,
              isResponseAPI: false,
            };
        const r = await fetch(api + (found ? "/" + encodeURIComponent(id) : ""), {
          method: found ? "PUT" : "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!r.ok) continue;
        const availableModels = visible.map((m) => {
          const saved = found?.availableModels?.find((item) => item.id === m);
          return {
            id: m,
            name: saved?.name || m,
            isManual: true,
            ...(saved?.capabilities ? { capabilities: saved.capabilities } : {}),
            ...(saved?.capabilityOverrides ? { capabilityOverrides: saved.capabilityOverrides } : {}),
          };
        });
        await fetch(api + "/" + encodeURIComponent(id) + "/models", {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: visible, availableModels }),
        }).catch(() => {});
        activeIds.add(id);
        continue;
      }

      if (entry.kind === "acp") {
        if (!entry.acpCommand?.trim()) continue;
        const visible = entry.models.filter((m) => m.trim() !== "" && !entry.hidden.includes(m));
        const payload: Record<string, unknown> = {
          id,
          type: "acp",
          name: entry.name,
          enabled: true,
          acpCommand: entry.acpCommand.trim(),
          acpArgs: entry.acpArgs ?? [],
          ...(entry.acpEnv && Object.keys(entry.acpEnv).length > 0 ? { acpEnv: entry.acpEnv } : {}),
          ...(entry.acpAuthMethodId ? { acpAuthMethodId: entry.acpAuthMethodId } : {}),
          ...(visible.length > 0 ? { models: visible } : {}),
        };
        const r = await fetch(api + (found ? "/" + encodeURIComponent(id) : ""), {
          method: found ? "PUT" : "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (r.ok) activeIds.add(id);
        continue;
      }

      if (entry.kind === "cli") {
        const visible = entry.models.filter((m) => !entry.hidden.includes(m));
        if (visible.length === 0) continue;
        const models = visible.map(alias);
        const r = await fetch(api + (found ? "/" + encodeURIComponent(id) : ""), {
          method: found ? "PUT" : "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id,
            type: "custom",
            apiFormat: "openai",
            name: entry.name,
            enabled: true,
            apiKey: key,
            baseURL: server.url.origin + "/" + entry.id + "/v1",
            models,
            isResponseAPI: false,
          }),
        });
        if (!r.ok) continue;
        const canAttach = ["codex-cli", "claude-cli", "gemini-cli"].includes(entry.cliProvider ?? "");
        const availableModels = models.map((model) => {
          const saved = found?.availableModels?.find((m) => m.id === model);
          return {
            id: model,
            name: saved?.name || model,
            isManual: true,
            capabilityOverrides: {
              ...(canAttach ? { vision: true } : entry.cliProvider === "grok-cli" ? { vision: false } : {}),
              ...saved?.capabilityOverrides,
            },
          };
        });
        await fetch(api + "/" + encodeURIComponent(id) + "/models", {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models, availableModels }),
        }).catch(() => {});
        activeIds.add(id);
      }
    }

    // Authoritative sync: disable any Alma provider not in U-Brain's active set (including orphans).
    for (const old of existing) {
      if (!old.enabled || activeIds.has(old.id)) continue;
      if (!active()) return;
      await fetch(api + "/" + encodeURIComponent(old.id), {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }).catch(() => {});
    }

    // Authoritatively sync role bindings to Alma /api/settings.
    if (!active()) return;
    const settingsUrl = origin + "/api/settings";
    const settingsRes = await fetch(settingsUrl, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!settingsRes.ok || !active()) return;
    const saved = (await settingsRes.json()) as {
      chat?: Record<string, unknown>;
      toolModel?: Record<string, unknown>;
      visionModel?: Record<string, unknown>;
    };

    const formatRef = (ref: { providerId: string; model: string } | null): string | undefined => {
      if (!ref) return undefined;
      const targetId = prefix + ref.providerId;
      if (!activeIds.has(targetId)) return undefined;
      return `${targetId}:${alias(ref.model)}`;
    };

    const chatModel = formatRef(data.roles.chat) ?? formatRef(data.roles.background);
    const toolModel = formatRef(data.roles.background);
    const visionModel = formatRef(data.roles.vision);
    const rawCoder = data.roles.codingAgent;
    const coderAgentProviderId =
      !rawCoder || rawCoder === "__auto__" || rawCoder === "__builtin__" || rawCoder === "__claude_code__"
        ? rawCoder || "__auto__"
        : activeIds.has(prefix + rawCoder)
          ? prefix + rawCoder
          : "__auto__";

    const update: Record<string, unknown> = {
      chat: {
        ...(saved.chat ?? {}),
        ...(chatModel ? { defaultModel: chatModel } : {}),
        coderAgentProviderId,
      },
      visionModel: visionModel
        ? { ...(saved.visionModel ?? {}), enabled: true, model: visionModel }
        : { ...(saved.visionModel ?? {}), enabled: false },
    };
    if (toolModel) {
      update.toolModel = {
        ...(saved.toolModel ?? {}),
        model: toolModel,
        thinking: data.roles.toolThinking,
      };
    }

    await fetch(settingsUrl, {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    }).catch(() => {});
  }

  async function syncLegacy(origin: string): Promise<void> {
    const api = origin + "/api/providers";
    const list = await fetch(api, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!list.ok || !active()) return;
    const existing = (await list.json()) as Array<{
      id: string;
      enabled: boolean;
      availableModels?: Array<{ id: string; name?: string; capabilityOverrides?: object }>;
    }>;
    const available = legacyProfiles();
    for (const profile of available) {
      const id = prefix + profile.id;
      const found = existing.find((p) => p.id === id);
      if (!active()) return;
      const r = await fetch(api + (found ? "/" + id : ""), {
        method: found ? "PUT" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id,
          type: "custom",
          apiFormat: "openai",
          name: "U-Brain · " + profile.name,
          enabled: found?.enabled ?? true,
          apiKey: key,
          baseURL: server.url.origin + "/" + profile.id + "/v1",
          models: profile.models.map(alias),
          isResponseAPI: false,
        }),
      });
      if (!r.ok) throw Error("无法同步 Alma 模型");
      const canAttach = ["codex-cli", "claude-cli", "gemini-cli"].includes(profile.provider);
      const models = profile.models.map(alias);
      const availableModels = models.map((model) => {
        const saved = found?.availableModels?.find((m) => m.id === model);
        return {
          id: model,
          name: saved?.name || model,
          isManual: true,
          capabilityOverrides: {
            ...(canAttach ? { vision: true } : profile.provider === "grok-cli" ? { vision: false } : {}),
            ...saved?.capabilityOverrides,
          },
        };
      });
      const catalog = await fetch(api + "/" + id + "/models", {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ models, availableModels }),
      });
      if (!catalog.ok) throw Error("无法同步 Alma 模型能力");
    }
    for (const old of existing) {
      if (!old.enabled || !old.id.startsWith(prefix) || available.some((p) => prefix + p.id === old.id)) continue;
      if (!active()) return;
      await fetch(api + "/" + encodeURIComponent(old.id), {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
    }
    if (!active() || !available.length || !ports.manageModels) return;
    const { toolModel } = await ports.manageModels({ action: "list" });
    const settings = origin + "/api/settings";
    const response = await fetch(settings, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok || !active()) return;
    const saved = (await response.json()) as { chat?: { defaultModel?: string }; toolModel?: { model?: string } };
    const device = available.find((p) => p.id.startsWith("device-"));
    const update = {
      ...(device && !saved.chat?.defaultModel && { chat: { defaultModel: prefix + device.id + ":" + alias(device.models[0]!) } }),
      ...(toolModel &&
        !saved.toolModel?.model &&
        available.some((p) => p.id === toolModel.profile && p.models.includes(toolModel.model)) && {
          toolModel: { model: prefix + toolModel.profile + ":" + alias(toolModel.model) },
        }),
    };
    if (Object.keys(update).length) {
      await fetch(settings, {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      });
    }
  }

  return {
    stop() {
      void server.stop(true);
    },
    async sync(origin: string) {
      if (registry) await syncUnified(origin);
      else await syncLegacy(origin);
    },
  };
}
