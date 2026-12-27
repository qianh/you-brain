import { z } from "zod";
import type { LlmProvider } from "@you-brain/protocol";

import { CLI_PROVIDERS, type CliProvider } from "./cli/locate.js";

export const MODEL_PROFILE_KINDS = ["api", "acp", "cli"] as const;
export type ModelProfileKind = (typeof MODEL_PROFILE_KINDS)[number];

export const API_FORMATS = ["openai", "anthropic"] as const;
export type ApiFormat = (typeof API_FORMATS)[number];

export const API_PRESET_IDS = [
  "magpie",
  "openai",
  "claude",
  "gemini",
  "deepseek",
  "kimi",
  "zai-coding-plan",
  "kimi-coding-plan",
  "opencode-go",
  "openrouter",
  "aihubmix",
  "volcengine",
  "glm",
  "qwen",
  "azure",
  "ollama",
  "cloudflare-ai-gateway",
  "custom",
] as const;
export type ApiPresetId = (typeof API_PRESET_IDS)[number];

export const ACP_PRESET_IDS = [
  "claude-code-acp",
  "gemini-acp",
  "antigravity",
  "codex-acp",
  "pi-acp",
  "command-code-acp",
  "cursor",
  "deepseek-harness-acp",
  "custom",
] as const;
export type AcpPresetId = (typeof ACP_PRESET_IDS)[number];

export const TOOL_THINKING_LEVELS = ["minimal", "low", "medium", "high", "default"] as const;
export type ToolThinkingLevel = (typeof TOOL_THINKING_LEVELS)[number];

export interface UnifiedApiPreset {
  id: ApiPresetId;
  label: string;
  apiFormat: ApiFormat;
  baseUrl: string;
  defaultModel: string;
  requiresApiKey: boolean;
  optionalApiKey?: boolean;
  /** Corresponding legacy LlmProvider for shared.json mirroring and fallback secret lookup. */
  legacyProvider: LlmProvider;
}

export const UNIFIED_API_PRESETS: Record<ApiPresetId, UnifiedApiPreset> = {
  magpie: {
    id: "magpie",
    label: "Magpie（本机网关）",
    apiFormat: "openai",
    baseUrl: "http://127.0.0.1:3425/v1",
    defaultModel: "",
    requiresApiKey: false,
    optionalApiKey: true,
    legacyProvider: "magpie",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    apiFormat: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4",
    requiresApiKey: true,
    legacyProvider: "openai",
  },
  claude: {
    id: "claude",
    label: "Anthropic",
    apiFormat: "anthropic",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-5-5",
    requiresApiKey: true,
    legacyProvider: "claude",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    apiFormat: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-pro",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    apiFormat: "openai",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    requiresApiKey: true,
    legacyProvider: "deepseek",
  },
  kimi: {
    id: "kimi",
    label: "Moonshot / Kimi",
    apiFormat: "openai",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2.6",
    requiresApiKey: true,
    legacyProvider: "kimi",
  },
  "zai-coding-plan": {
    id: "zai-coding-plan",
    label: "Z.AI Coding Plan",
    apiFormat: "openai",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    defaultModel: "glm-5.3-flash",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  "kimi-coding-plan": {
    id: "kimi-coding-plan",
    label: "Kimi Coding Plan",
    apiFormat: "openai",
    baseUrl: "https://api.kimi.com/coding/v1",
    defaultModel: "kimi-for-coding",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  "opencode-go": {
    id: "opencode-go",
    label: "OpenCode Go",
    apiFormat: "openai",
    baseUrl: "https://opencode.ai/inference/go/v1",
    defaultModel: "",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    apiFormat: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-3.5-sonnet",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  aihubmix: {
    id: "aihubmix",
    label: "AiHubMix",
    apiFormat: "openai",
    baseUrl: "https://api.inferera.com/v1",
    defaultModel: "",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  volcengine: {
    id: "volcengine",
    label: "Volcengine（火山方舟）",
    apiFormat: "openai",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  glm: {
    id: "glm",
    label: "GLM（智谱）",
    apiFormat: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-5.3",
    requiresApiKey: true,
    legacyProvider: "glm",
  },
  qwen: {
    id: "qwen",
    label: "Qwen（百炼）",
    apiFormat: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    requiresApiKey: true,
    legacyProvider: "qwen",
  },
  azure: {
    id: "azure",
    label: "Azure OpenAI",
    apiFormat: "openai",
    baseUrl: "",
    defaultModel: "",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  ollama: {
    id: "ollama",
    label: "Ollama（本机）",
    apiFormat: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "llama3.2",
    requiresApiKey: false,
    legacyProvider: "ollama",
  },
  "cloudflare-ai-gateway": {
    id: "cloudflare-ai-gateway",
    label: "Cloudflare AI Gateway",
    apiFormat: "openai",
    baseUrl: "",
    defaultModel: "",
    requiresApiKey: true,
    legacyProvider: "custom",
  },
  custom: {
    id: "custom",
    label: "自定义（OpenAI / Anthropic 兼容）",
    apiFormat: "openai",
    baseUrl: "",
    defaultModel: "",
    requiresApiKey: true,
    optionalApiKey: true,
    legacyProvider: "custom",
  },
};

export interface AcpAuthMethodOption {
  id: string;
  label: string;
}

export interface UnifiedAcpPreset {
  id: AcpPresetId;
  label: string;
  command: string;
  args: readonly string[];
  autoDiscover: boolean;
  /** Optional alternate binary whose presence indicates this ACP can be auto-offered (e.g. `codex` for `codex-acp`). */
  detectBinary?: string;
  installHint?: string;
  authMethods?: readonly AcpAuthMethodOption[];
}

export const UNIFIED_ACP_PRESETS: Record<AcpPresetId, UnifiedAcpPreset> = {
  "claude-code-acp": {
    id: "claude-code-acp",
    label: "Claude Code (ACP)",
    command: "claude-code-acp",
    args: [],
    autoDiscover: false,
    detectBinary: "claude",
    installHint: "npm i -g acp-extension-claude",
  },
  "gemini-acp": {
    id: "gemini-acp",
    label: "Gemini CLI (ACP)",
    command: "gemini",
    args: ["--experimental-acp"],
    autoDiscover: false,
    detectBinary: "gemini",
    installHint: "npm i -g @google/gemini-cli",
    authMethods: [
      { id: "google-account", label: "Google Account" },
      { id: "gemini-api-key", label: "Gemini API Key" },
    ],
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity CLI (ACP)",
    command: "agy",
    args: ["acp"],
    autoDiscover: true,
    installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
  "codex-acp": {
    id: "codex-acp",
    label: "Codex CLI (ACP)",
    command: "codex-acp",
    args: [],
    autoDiscover: false,
    detectBinary: "codex",
    installHint: "npm i -g @agentclientprotocol/codex-acp（Alma 也会按需自动拉取）",
    authMethods: [
      { id: "chatgpt", label: "ChatGPT Login" },
      { id: "codex-api-key", label: "Codex API Key" },
      { id: "openai-api-key", label: "OpenAI API Key" },
    ],
  },
  "pi-acp": {
    id: "pi-acp",
    label: "Pi (ACP)",
    command: "pi-acp",
    args: [],
    autoDiscover: false,
    detectBinary: "pi",
    installHint: "npm i -g pi-acp",
  },
  "command-code-acp": {
    id: "command-code-acp",
    label: "Command Code (ACP)",
    command: "commandcode",
    args: ["acp"],
    autoDiscover: false,
    installHint: "npm i -g command-code",
  },
  cursor: {
    id: "cursor",
    label: "Cursor CLI (ACP)",
    command: "cursor-agent",
    args: ["acp"],
    autoDiscover: true,
  },
  "deepseek-harness-acp": {
    id: "deepseek-harness-acp",
    label: "DeepSeek Harness (ACP)",
    command: "dsh",
    args: ["--profile", "acp"],
    autoDiscover: false,
    installHint: "npm i -g @deepseek-ai/dsh",
  },
  custom: {
    id: "custom",
    label: "自定义 ACP",
    command: "",
    args: [],
    autoDiscover: false,
  },
};

export const ProviderIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/u);
export const ModelIdSchema = z.string().trim().max(240);

export const ModelRefSchema = z.strictObject({
  providerId: ProviderIdSchema,
  model: ModelIdSchema,
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const UnifiedProviderEntrySchema = z.strictObject({
  id: ProviderIdSchema,
  name: z.string().trim().min(1).max(80),
  kind: z.enum(MODEL_PROFILE_KINDS),
  enabled: z.boolean(),
  preset: z.enum(API_PRESET_IDS).optional(),
  apiFormat: z.enum(API_FORMATS).optional(),
  baseUrl: z.string().trim().max(1024).optional(),
  requiresApiKey: z.boolean().optional(),
  acpPreset: z.enum(ACP_PRESET_IDS).optional(),
  acpCommand: z.string().trim().max(512).optional(),
  acpArgs: z.array(z.string().max(256)).max(64).optional(),
  acpEnv: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  acpAuthMethodId: z.string().trim().max(80).optional(),
  cliProvider: z.enum(CLI_PROVIDERS).optional(),
  models: z.array(ModelIdSchema).max(2000),
  hidden: z.array(ModelIdSchema).max(2000),
  favorites: z.array(ModelIdSchema).max(200).optional(),
  needsApiKey: z.boolean().optional(),
  source: z.enum(["builtin", "user", "migrated"]).optional(),
});
export type UnifiedProviderEntry = z.infer<typeof UnifiedProviderEntrySchema>;

export const ModelRolesSchema = z.strictObject({
  background: ModelRefSchema.nullable(),
  toolThinking: z.enum(TOOL_THINKING_LEVELS),
  consolidate: ModelRefSchema.nullable(),
  chat: ModelRefSchema.nullable(),
  vision: ModelRefSchema.nullable(),
  codingAgent: z.string().trim().max(120).nullable(),
});
export type ModelRoles = z.infer<typeof ModelRolesSchema>;

export const ModelsConfigFileSchema = z.strictObject({
  version: z.literal(1),
  migratedFrom: z
    .strictObject({
      shared: z.boolean().optional(),
      mission: z.boolean().optional(),
      alma: z.boolean().optional(),
    })
    .optional(),
  providers: z.array(UnifiedProviderEntrySchema).max(200),
  roles: ModelRolesSchema,
});
export type ModelsConfigFile = z.infer<typeof ModelsConfigFileSchema>;

export interface UnifiedProviderView extends UnifiedProviderEntry {
  hasApiKey: boolean;
  installed?: boolean;
  /** True when the provider is a CLI subprocess (slow cold start for Alma Tool Model). */
  isSlowCli?: boolean;
}

export interface UnifiedModelsView {
  providers: UnifiedProviderView[];
  roles: ModelRoles;
  apiPresets: UnifiedApiPreset[];
  acpPresets: UnifiedAcpPreset[];
  message?: string;
}

export const AddProviderBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("api"),
    preset: z.enum(API_PRESET_IDS),
    name: z.string().trim().min(1).max(80),
    apiFormat: z.enum(API_FORMATS).optional(),
    baseUrl: z.string().trim().max(1024).optional(),
    apiKey: z.string().trim().max(8192).optional(),
    requiresApiKey: z.boolean().optional(),
    models: z.array(ModelIdSchema).max(2000).optional(),
    enabled: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("acp"),
    acpPreset: z.enum(ACP_PRESET_IDS).optional(),
    name: z.string().trim().min(1).max(80),
    acpCommand: z.string().trim().min(1).max(512),
    acpArgs: z.array(z.string().max(256)).max(64).optional(),
    acpEnv: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    acpAuthMethodId: z.string().trim().max(80).optional(),
    models: z.array(ModelIdSchema).max(2000).optional(),
    enabled: z.boolean().optional(),
  }),
]);
export type AddProviderBody = z.infer<typeof AddProviderBodySchema>;

export const UpdateProviderBodySchema = z.strictObject({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  apiFormat: z.enum(API_FORMATS).optional(),
  baseUrl: z.string().trim().max(1024).optional(),
  requiresApiKey: z.boolean().optional(),
  apiKey: z.string().max(8192).optional(),
  clearApiKey: z.boolean().optional(),
  acpCommand: z.string().trim().min(1).max(512).optional(),
  acpArgs: z.array(z.string().max(256)).max(64).optional(),
  acpEnv: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  acpAuthMethodId: z.string().trim().max(80).nullable().optional(),
  models: z.array(ModelIdSchema).max(2000).optional(),
  hidden: z.array(ModelIdSchema).max(2000).optional(),
  favorites: z.array(ModelIdSchema).max(200).optional(),
});
export type UpdateProviderBody = z.infer<typeof UpdateProviderBodySchema>;

export const UpdateRolesBodySchema = z.strictObject({
  background: ModelRefSchema.nullable().optional(),
  toolThinking: z.enum(TOOL_THINKING_LEVELS).optional(),
  consolidate: ModelRefSchema.nullable().optional(),
  chat: ModelRefSchema.nullable().optional(),
  vision: ModelRefSchema.nullable().optional(),
  codingAgent: z.string().trim().max(120).nullable().optional(),
});
export type UpdateRolesBody = z.infer<typeof UpdateRolesBodySchema>;

export const TestProviderBodySchema = z.strictObject({
  model: ModelIdSchema.optional(),
});
export type TestProviderBody = z.infer<typeof TestProviderBodySchema>;

export interface DshProviderRoute {
  id: string;
  name: string;
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKey: string;
  models: Array<{
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: string[];
    reasoningEfforts?: Record<string, string> | false;
  }>;
}

export type { CliProvider };
