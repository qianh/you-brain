import type { LlmProvider } from "@you-brain/protocol";

import { LlmRequestError } from "./errors.js";
import type { LlmApiKind, LlmJsonMode } from "./presets.js";

/** Decoded on the host. A model request never names a user-supplied path. */
export type LlmImage = { mime: "image/png" | "image/jpeg"; bytes: Buffer };

export interface LlmCompleteRequest {
  system: string;
  user: string;
  images?: readonly LlmImage[];
  jsonSchema?: object;
  /** For one unusually long call. Everything else keeps the backend's default. */
  timeoutMs?: number;
  /** Explicitly opt into SSE streaming (OpenAI-compatible backends). */
  stream?: boolean;
  /**
   * Sent as `reasoning_effort` by OpenAI-compatible backends; left out, the gateway's default
   * applies. Grok through Magpie defaults high: one topic-page batch thought for 26k tokens
   * (about 4 minutes) at the default and 9k (about 1.5 minutes) at low.
   */
  reasoningEffort?: "low" | "medium" | "high";
  /** Max time to wait for response headers and the first SSE event when streaming. */
  firstChunkTimeoutMs?: number;
  /** Max idle gap between SSE chunks once streaming has started. */
  idleTimeoutMs?: number;
  /** External cancellation signal (e.g. daemon shutdown or drive switch). */
  signal?: AbortSignal;
  /** A CLI backend calls this when the request stops queueing for its slot and starts. */
  onStart?: () => void;
}

export interface LlmBackendDescriptor {
  provider: LlmProvider;
  kind: LlmApiKind;
  model: string;
  baseUrl: string;
  jsonMode: LlmJsonMode;
  requiresApiKey: boolean;
}

export interface LlmBackend {
  readonly id: string;
  readonly descriptor: LlmBackendDescriptor;
  complete(request: LlmCompleteRequest): Promise<string>;
  /**
   * 流式补全：模型每产出一段就回调一次 `onDelta(到目前为止的原始输出)`，
   * 最终 resolve 与 complete 等价的完整输出。缺省表示该后端不支持流式，
   * 调用方退回 complete。
   */
  completeStream?(
    request: LlmCompleteRequest,
    onDelta: (cumulative: string) => void,
  ): Promise<string>;
  test(): Promise<void>;
}

export const CLI_CONNECTION_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;

/** Whole reply is a CLI error log, not a model answer. */
export function looksLikeErrorOutput(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^(?:ERROR:|Error:|stream error:)/u.test(trimmed) ||
    /no last agent message/iu.test(trimmed) ||
    /unexpected status\s+\d{3}\b/iu.test(trimmed)
  );
}

export async function runConnectionTest(
  complete: LlmBackend["complete"],
): Promise<void> {
  const text = await complete({
    system: "Reply with exactly one lowercase word and nothing else.",
    user: "ok",
  });
  if (text.trim() === "") {
    throw new LlmRequestError("server", "模型返回为空");
  }
  if (looksLikeErrorOutput(text)) {
    throw new LlmRequestError("server", "模型返回了错误文本");
  }
}

/** CLI connection test: one tiny schema call, then require `{ ok: true }`. */
export async function runCliConnectionTest(
  complete: LlmBackend["complete"],
): Promise<void> {
  const text = await complete({
    system: "Reply with JSON only.",
    user: "Confirm connectivity.",
    jsonSchema: CLI_CONNECTION_SCHEMA,
  });
  if (looksLikeErrorOutput(text)) {
    throw new LlmRequestError("server", "连接测试返回了错误文本");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LlmRequestError("server", "连接测试返回的不是 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LlmRequestError("server", "连接测试返回的不是 JSON");
  }
  if ((parsed as { ok?: unknown }).ok !== true) {
    throw new LlmRequestError("server", "连接测试未通过");
  }
}
