// The official client speaks to ordinary OpenAI providers. Keep the actual
// provider credentials and CLI invocations inside U-Brain. Each launch has a
// fresh loopback port and a short-lived bearer scoped to that owner's models.
import { randomUUID } from "node:crypto";
import type { LlmCompleteRequest, LlmImage } from "../llm/types.js";
import type { MissionPorts } from "./types.js";

const alias = (name: string) => name || "default";
const prefix = "ubrain-";
type Chat = {model: string; messages: Array<{role: string; content: unknown; tool_calls?:unknown}>; stream?: boolean; tools?: unknown[]};

function asRequest(chat: Chat, signal: AbortSignal): LlmCompleteRequest {
  const images: LlmImage[] = [];
  const system: string[] = [];
  const messages: string[] = [];
  for (const m of chat.messages) {
    const content = Array.isArray(m.content) ? m.content.map(part => {
      if (part?.type === "text") return part.text;
      const image = /^data:image\/(png|jpeg);base64,([a-z0-9+/=]+)$/i.exec(part?.image_url?.url ?? "");
      if (!image) throw Error("Unsupported attachment");
      images.push({ mime: image[1] === "png" ? "image/png" : "image/jpeg", bytes:Buffer.from(image[2]!, "base64") });
      return "[image " + images.length + "]";
    }).join("\n") : String(m.content ?? "");
    if (m.role === "system" || m.role === "developer") system.push(content);
    else messages.push(m.role + ": " + content + (m.tool_calls ? JSON.stringify(m.tool_calls) : ""));
  }
  if (chat.tools?.length) {
    system.push("To request one available tool, reply ONLY with JSON {\"tool\":\"function name\",\"arguments\":{}}. " +
      "When no tool is needed reply normally. Available tools: " + JSON.stringify(chat.tools));
  }
  return { system:system.join("\n"), user:messages.join("\n"), images, signal };
}

function toolCall(text: string, tools: unknown[]) {
  try {
    const parsed = JSON.parse(text.trim().replace(/^\x60\x60\x60(json)?\s*|\x60\x60\x60$/g, ""));
    if (typeof parsed?.tool !== "string" || !tools.some(t => (t as {function?:{name?:string}})?.function?.name === parsed.tool)) return;
    return { id:"call_"+randomUUID(), type:"function", function:{name:parsed.tool, arguments:JSON.stringify(parsed.arguments ?? {})} };
  } catch { return; }
}

export function createAlmaModels(ports: MissionPorts, active: () => boolean) {
  if (!ports.providers) return;
  const key = randomUUID();
  const profiles = () => (ports.providers?.() ?? []).filter(p => p.enabled).map(p => ({
    ...p, models:p.models.filter(m => !p.hidden.includes(m)),
  })).filter(p => p.models.length);
  const server = Bun.serve({
    hostname:"127.0.0.1", port:0, idleTimeout:0, maxRequestBodySize:32*1024*1024,
    async fetch(request) {
      const fail = (status: number, message: string) => Response.json({error:{message}}, {status});
      if (!active() || request.headers.get("authorization") !== "Bearer " + key) return fail(401,"Unauthorized");
      const path = /^\/([a-z0-9-]+)\/v1\/(models|chat\/completions)$/.exec(new URL(request.url).pathname);
      const profile = profiles().find(p => p.id === path?.[1]);
      if (!path || !profile) return fail(404,"Provider unavailable");
      if (path[2] === "models") return Response.json({object:"list", data:profile.models.map(m => ({id:alias(m),object:"model"}))});
      if (request.method !== "POST") return fail(405,"Expected POST");
      try {
        const chat = await request.json() as Chat;
        const model = profile.models.find(m => alias(m) === chat.model);
        if (model === undefined || !Array.isArray(chat.messages)) return fail(400,"Invalid model or messages");
        const backend = await ports.backend(model, {model, profile:profile.id});
        if (!backend || !active()) return fail(403,"Model unavailable");
        const input = asRequest(chat, request.signal);
        const info = {id:"chatcmpl-"+randomUUID(),created:Math.floor(Date.now()/1000),model:chat.model};
        const finish = (text:string) => {
          const call = chat.tools?.length && toolCall(text, chat.tools);
          return call ? {role:"assistant", content:null, tool_calls:[call]} : {role:"assistant",content:text};
        };
        if (!chat.stream) {
          const message = finish(await backend.complete(input));
          return Response.json({...info,object:"chat.completion",choices:[{index:0,message,finish_reason:message.tool_calls ? "tool_calls":"stop"}]});
        }
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({
          async start(controller) {
            const push = (delta:unknown, end:string|null = null) => {
              const event = {...info,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason:end}]};
              controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
            };
            push({role:"assistant"});
            let sent = "";
            const emit = (s: string) => {
              if (s.startsWith(sent) && s.length > sent.length) {
                push({content:s.slice(sent.length)});
                sent = s;
              }
            };
            const text = backend.completeStream && !chat.tools?.length ?
              await backend.completeStream(input, emit) : await backend.complete(input);
            const message = finish(text);
            if (message.tool_calls) push({tool_calls:[{index:0,...message.tool_calls[0]}]});
            else emit(text);
            push({},message.tool_calls ? "tool_calls" : "stop");
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),{headers:{"content-type":"text/event-stream","cache-control":"no-store"}});
      } catch { return fail(502,"U-Brain 模型调用失败，请在电脑端检查模型连接"); }
    },
    error: () => new Response(null, {status:502}),
  });
  return {
    stop() { void server.stop(true); },
    async sync(origin: string) {
      const api = origin + "/api/providers";
      const list = await fetch(api, {redirect:"error",signal:AbortSignal.timeout(8000)});
      if (!list.ok || !active()) return;
      const existing = await list.json() as Array<{
        id:string; enabled:boolean; availableModels?: Array<{id:string; name?:string; capabilityOverrides?:object}>;
      }>;
      const available = profiles();
      for (const profile of available) {
        const id = prefix + profile.id;
        const found = existing.find(p => p.id === id);
        if (!active()) return;
        const r = await fetch(api + (found ? "/" + id : ""), {
          method:found ? "PUT" : "POST", redirect:"error", signal:AbortSignal.timeout(5000),
          headers:{"content-type":"application/json"},
          body:JSON.stringify({id,type:"custom",apiFormat:"openai",name:"U-Brain · " + profile.name,enabled:found?.enabled ?? true,
            apiKey:key,baseURL:server.url.origin + "/" + profile.id + "/v1",models:profile.models.map(alias),isResponseAPI:false}),
        });
        if (!r.ok) throw Error("无法同步 Alma 模型");
        // Alma invalidates its catalog when the loopback port changes. Restore
        // user capability overrides and declare image input for our CLI drivers.
        const canAttach = ["codex-cli","claude-cli","gemini-cli"].includes(profile.provider);
        const models = profile.models.map(alias);
        const availableModels = models.map(model => {
          const saved = found?.availableModels?.find(m => m.id === model);
          return {id:model, name:saved?.name || model, isManual:true, capabilityOverrides:{
            ...(canAttach ? {vision:true} : profile.provider === "grok-cli" ? {vision:false} : {}),
            ...saved?.capabilityOverrides,
          }};
        });
        const catalog = await fetch(api + "/" + id + "/models", {
          method:"PUT",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"content-type":"application/json"},
          body:JSON.stringify({models,availableModels}),
        });
        if (!catalog.ok) throw Error("无法同步 Alma 模型能力");
      }
      for (const old of existing) {
        if (!old.enabled || !old.id.startsWith(prefix) || available.some(p => prefix + p.id === old.id)) continue;
        if (!active()) return;
        await fetch(api + "/" + encodeURIComponent(old.id), {
          method:"PUT",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"content-type":"application/json"},
          body:JSON.stringify({enabled:false}),
        });
      }
      // Seed the choices on first use, without replacing an Alma preference.
      if (!active() || !available.length || !ports.manageModels) return;
      const {toolModel} = await ports.manageModels({action:"list"});
      const settings = origin + "/api/settings";
      const response = await fetch(settings,{redirect:"error",signal:AbortSignal.timeout(5000)});
      if (!response.ok || !active()) return;
      const saved = await response.json() as {chat?:{defaultModel?:string};toolModel?:{model?:string}};
      const device = available.find(p => p.id.startsWith("device-"));
      const update = {
        ...(device && !saved.chat?.defaultModel && {chat:{defaultModel:prefix + device.id + ":" + alias(device.models[0]!)}}),
        ...(toolModel && !saved.toolModel?.model && available.some(p => p.id === toolModel.profile && p.models.includes(toolModel.model)) &&
          {toolModel:{model:prefix + toolModel.profile + ":" + alias(toolModel.model)}}),
      };
      if (Object.keys(update).length) await fetch(settings,{
        method:"PUT",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"content-type":"application/json"},
        body:JSON.stringify(update),
      });
    },
  };
}
