import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmProvider, SharedConfig } from "@you-brain/protocol";
import { z } from "zod";

import { getLlmApiKey, setLlmApiKey } from "../auth/llm-secrets.js";
import { createNamedSecretStore, type SecretBackend } from "../auth/secret-store-factory.js";
import { fetchMagpieModels } from "../deck/dsh/magpie.js";
import { locateMagpie } from "../quota/magpie.js";
import { createAnthropicBackend } from "./anthropic.js";
import {
  CLI_PROVIDERS,
  isCliProvider,
  isExecutable,
  locateCliBinary,
  probeCliVersion,
  type CliProvider,
} from "./cli/locate.js";
import { createCliBackend } from "./cli/backend.js";
import { LlmRequestError } from "./errors.js";
import {
  defaultCliModelsSync,
  discoverAcpModels,
  discoverCliModels,
  readCodexModelsCache,
} from "./model-discovery.js";
import { createOpenAiCompatibleBackend } from "./openai-compatible.js";
import { LLM_PRESETS, type LlmPreset } from "./presets.js";
import {
  AddProviderBodySchema,
  ModelsConfigFileSchema,
  UNIFIED_ACP_PRESETS,
  UNIFIED_API_PRESETS,
  UpdateProviderBodySchema,
  UpdateRolesBodySchema,
  type AcpPresetId,
  type AddProviderBody,
  type ApiFormat,
  type ApiPresetId,
  type DshProviderRoute,
  type ModelRef,
  type ModelRoles,
  type ModelsConfigFile,
  type UnifiedModelsView,
  type UnifiedProviderEntry,
  type UnifiedProviderView,
  type UpdateProviderBody,
  type UpdateRolesBody,
} from "./registry-types.js";
import type { LlmBackend } from "./types.js";

const unique = (items: readonly string[], limit = 2000): string[] => [...new Set(items)].slice(0, limit);

export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  const url = URL.parse(trimmed);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new LlmRequestError("client", "请输入 HTTPS 服务地址，本机服务也可使用 http://127.0.0.1");
  }
  return url.href.replace(/\/+$/u, "");
}

function slugifyProviderId(prefix: string, seed: string, existing: ReadonlySet<string>): string {
  const clean = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const base = `${prefix}-${clean || "custom"}`;
  if (!existing.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const next = `${base}-${i}`;
    if (!existing.has(next)) return next;
  }
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function locateCommand(command: string, homeDir: string, env: NodeJS.ProcessEnv): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/")) return isExecutable(trimmed) ? trimmed : null;
  const pathEnv = env.PATH ?? "";
  const candidates = [
    ...pathEnv
      .split(":")
      .filter((d) => d.trim() !== "")
      .map((dir) => join(dir, trimmed)),
    join(homeDir, ".local", "bin", trimmed),
    "/opt/homebrew/bin/" + trimmed,
    "/usr/local/bin/" + trimmed,
    join(homeDir, ".opencode", "bin", trimmed),
    join(homeDir, ".cargo", "bin", trimmed),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function looksSealedAlmaKey(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:enc:|safeStorage:|v10|v11)/u.test(trimmed)) return true;
  // Alma safeStorage ciphertexts are typically base64 blobs starting with "djEw" ("v10") or non-printable bytes.
  if (trimmed.startsWith("djEw") || trimmed.startsWith("djEx")) return true;
  if (/[\x00-\x08\x0e-\x1f]/u.test(trimmed)) return true;
  return false;
}

function inferApiPreset(input: { id?: string; type?: string; name?: string; baseUrl?: string }): ApiPresetId {
  const id = (input.id ?? "").toLowerCase();
  const type = (input.type ?? "").toLowerCase();
  const name = (input.name ?? "").toLowerCase();
  const url = (input.baseUrl ?? "").toLowerCase();
  if (id === "magpie" || name.includes("magpie") || url.includes(":3425")) return "magpie";
  if (id === "zai-coding-plan" || type === "zai-coding-plan" || url.includes("api.z.ai")) return "zai-coding-plan";
  if (id === "kimi-coding-plan" || type === "kimi-coding-plan" || url.includes("api.kimi.com/coding")) return "kimi-coding-plan";
  if (id === "opencode-go" || type === "opencode-go" || url.includes("opencode.ai/inference")) return "opencode-go";
  if (id === "openrouter" || type === "openrouter" || url.includes("openrouter.ai")) return "openrouter";
  if (id === "aihubmix" || type === "aihubmix" || url.includes("inferera.com")) return "aihubmix";
  if (id === "volcengine" || type === "volcengine" || url.includes("volces.com")) return "volcengine";
  if (id === "azure" || type === "azure" || url.includes("openai.azure.com")) return "azure";
  if (id === "cloudflare-ai-gateway" || type === "cloudflare-ai-gateway" || url.includes("gateway.ai.cloudflare.com")) return "cloudflare-ai-gateway";
  if (id === "gemini" || type === "google" || url.includes("generativelanguage.googleapis.com")) return "gemini";
  if (id === "deepseek" || type === "deepseek" || url.includes("deepseek.com")) return "deepseek";
  if (id === "glm" || url.includes("bigmodel.cn")) return "glm";
  if (id === "qwen" || url.includes("dashscope.aliyuncs.com")) return "qwen";
  if (id === "kimi" || type === "moonshot" || url.includes("moonshot.cn") || url.includes("moonshot.ai")) return "kimi";
  if (id === "openai" || type === "openai" || url.includes("api.openai.com")) return "openai";
  if (id === "claude" || type === "anthropic" || url.includes("api.anthropic.com")) return "claude";
  if (id === "ollama" || type === "ollama" || url.includes(":11434")) return "ollama";
  return "custom";
}

function inferAcpPreset(command: string): AcpPresetId {
  const bin = command.trim().split("/").pop()?.toLowerCase() ?? "";
  if (bin === "agy" || bin === "agy-acp") return "antigravity";
  if (bin === "cursor-agent" || bin === "cursor-acp") return "cursor";
  if (bin === "acp-extension-claude" || bin === "claude-code-acp") return "claude-code-acp";
  if (bin === "codex-acp") return "codex-acp";
  if (bin === "gemini") return "gemini-acp";
  if (bin === "pi-acp") return "pi-acp";
  if (bin === "commandcode") return "command-code-acp";
  if (bin === "dsh") return "deepseek-harness-acp";
  return "custom";
}

function defaultRoles(): ModelRoles {
  return {
    background: null,
    toolThinking: "minimal",
    consolidate: null,
    chat: null,
    vision: null,
    codingAgent: "__auto__",
  };
}

export interface UnifiedModelRegistryOptions {
  dataDir: string;
  homeDir: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  secrets: () => SecretBackend;
  owner: () => string;
  shared: () => SharedConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Disable auto-discovery of local host binaries (useful for deterministic unit tests). */
  autoDiscover?: boolean;
  /** Disable Alma SQLite DB import (useful for deterministic unit tests). */
  migrateAlma?: boolean;
  onChanged?: () => void | Promise<void>;
}

/**
 * Single local source of truth (`<dataDir>/models.json`) for all U-Brain model providers
 * (HTTP API / gateways like Magpie & Z.AI, native ACP agents like Antigravity & Cursor,
 * and local CLI subscriptions) and role bindings (background/tool, consolidate, chat,
 * vision, codingAgent). Credentials live strictly in the OS secret store.
 */
export class UnifiedModelRegistry {
  readonly #options: UnifiedModelRegistryOptions;
  #cache: ModelsConfigFile | null = null;
  #loaded = false;
  #initPromise: Promise<ModelsConfigFile> | null = null;
  #hydrated = false;

  constructor(options: UnifiedModelRegistryOptions) {
    this.#options = options;
  }

  get filePath(): string {
    return join(this.#options.dataDir, "models.json");
  }

  #secretStore(providerId: string) {
    return createNamedSecretStore({
      platform: this.#options.platform,
      backend: this.#options.secrets(),
      account: `model-provider-${providerId}`,
    });
  }

  #legacyMissionSecretStore(legacyId: string) {
    return createNamedSecretStore({
      platform: this.#options.platform,
      backend: this.#options.secrets(),
      account: `mission-provider-${legacyId}`,
    });
  }

  async getApiKey(provider: UnifiedProviderEntry): Promise<string | null> {
    if (provider.kind !== "api") return null;
    try {
      const stored = await this.#secretStore(provider.id).get();
      if (stored?.trim()) return stored.trim();
    } catch {
      // Fall through to legacy lookups.
    }
    const preset = provider.preset ? UNIFIED_API_PRESETS[provider.preset] : undefined;
    if (preset && (provider.id === `api-${preset.id}` || provider.source === "migrated")) {
      try {
        const legacy = await getLlmApiKey(preset.legacyProvider, {
          platform: this.#options.platform,
          backend: this.#options.secrets(),
        });
        if (legacy?.trim()) return legacy.trim();
      } catch {
        // Ignore legacy lookup errors.
      }
    }
    if (provider.source === "migrated") {
      try {
        const legacyMission = await this.#legacyMissionSecretStore(provider.id).get();
        if (legacyMission?.trim()) return legacyMission.trim();
      } catch {
        // Ignore.
      }
    }
    return null;
  }

  async setApiKey(provider: UnifiedProviderEntry, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new LlmRequestError("client", "API Key 不能为空");
    await this.#secretStore(provider.id).set(trimmed);
    const preset = provider.preset ? UNIFIED_API_PRESETS[provider.preset] : undefined;
    if (preset && provider.id === `api-${preset.id}` && preset.legacyProvider !== "custom") {
      await setLlmApiKey(preset.legacyProvider, trimmed, {
        platform: this.#options.platform,
        backend: this.#options.secrets(),
      }).catch(() => undefined);
    }
  }

  async deleteApiKey(providerId: string): Promise<void> {
    await this.#secretStore(providerId).delete().catch(() => undefined);
  }

  /** Synchronously return cached config (or minimal fallback before init). */
  snapshot(): ModelsConfigFile {
    if (this.#cache) return this.#cache;
    if (existsSync(this.filePath)) {
      try {
        this.#cache = ModelsConfigFileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
        return this.#cache;
      } catch {
        // Corrupted file will be rebuilt on init().
      }
    }
    return { version: 1, providers: [], roles: defaultRoles() };
  }

  async ensureLoaded(): Promise<ModelsConfigFile> {
    if (this.#loaded && this.#cache) return this.#cache;
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = this.#loadOrMigrate().finally(() => {
      this.#initPromise = null;
    });
    return this.#initPromise;
  }

  async #loadOrMigrate(): Promise<ModelsConfigFile> {
    if (existsSync(this.filePath)) {
      try {
        const parsed = ModelsConfigFileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
        let changed = this.#reconcileAutoDiscovered(parsed);
        if (this.#options.migrateAlma !== false && !parsed.migratedFrom?.alma) {
          const ids = new Set(parsed.providers.map((p) => p.id));
          const almaIdToNewId = new Map<string, string>();
          const migratedFrom = { ...(parsed.migratedFrom ?? {}) };
          await this.#importFromAlmaSqlite(parsed.providers, parsed.roles, ids, almaIdToNewId, migratedFrom);
          if (migratedFrom.alma) {
            parsed.migratedFrom = migratedFrom;
            changed = true;
          }
        }
        this.#cache = parsed;
        this.#loaded = true;
        if (changed) this.#write(parsed);
        this.#scheduleHydration();
        return parsed;
      } catch {
        // Fall through to rebuild from shared/legacy sources.
      }
    }
    const built = await this.#migrateInitial();
    this.#reconcileAutoDiscovered(built);
    this.#write(built);
    this.#cache = built;
    this.#loaded = true;
    this.#scheduleHydration();
    return built;
  }

  #scheduleHydration(): void {
    if (this.#hydrated || this.#options.autoDiscover === false) return;
    this.#hydrated = true;
    void this.#hydrateSparseModels().catch(() => undefined);
  }

  async #hydrateSparseModels(): Promise<void> {
    const data = this.#cache;
    if (!data) return;
    let changed = false;
    const tasks = data.providers.map(async (entry) => {
      if (!entry.enabled) return;
      try {
        if (entry.kind === "api" && entry.preset === "magpie" && entry.models.length <= 4) {
          const key = (await this.getApiKey(entry)) ?? undefined;
          const fetched = await this.#discoverApiModels(entry, key);
          if (fetched.length > 0) {
            const merged = unique([...fetched, ...entry.models]);
            if (merged.length !== entry.models.length) {
              entry.models = merged;
              changed = true;
            }
          }
        } else if (
          entry.kind === "cli" &&
          (entry.cliProvider === "grok-cli" || entry.cliProvider === "opencode-cli") &&
          entry.models.length <= 1
        ) {
          const fetched = await discoverCliModels(entry.cliProvider, this.#options.homeDir, this.#options.env);
          const merged = unique(["", ...fetched, ...entry.models]);
          if (merged.length !== entry.models.length) {
            entry.models = merged;
            changed = true;
          }
        } else if (entry.kind === "acp" && entry.acpCommand && entry.models.length === 0) {
          const bin = locateCommand(entry.acpCommand, this.#options.homeDir, this.#options.env);
          if (bin) {
            const fetched = await discoverAcpModels(bin, entry.acpCommand, this.#options.env);
            if (fetched.length > 0) {
              entry.models = unique(fetched);
              changed = true;
            }
          }
        }
      } catch {
        // Best-effort background hydration; user can still click Refresh anytime.
      }
    });
    await Promise.all(tasks);
    if (changed && this.#cache === data) {
      this.#write(data);
      await this.#notifyChanged();
    }
  }

  #write(data: ModelsConfigFile): void {
    const validated = ModelsConfigFileSchema.parse(data);
    mkdirSync(this.#options.dataDir, { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${randomUUID()}`;
    writeFileSync(temp, JSON.stringify(validated, null, 2), { mode: 0o600 });
    renameSync(temp, this.filePath);
    this.#cache = validated;
  }

  async #notifyChanged(): Promise<void> {
    await this.#options.onChanged?.();
  }

  #reconcileAutoDiscovered(data: ModelsConfigFile): boolean {
    if (this.#options.autoDiscover === false) return false;
    let changed = false;
    // 1. Installed CLI subscriptions.
    for (const cli of CLI_PROVIDERS) {
      const id = `cli-${cli}`;
      const existing = data.providers.find((p) => p.id === id || (p.kind === "cli" && p.cliProvider === cli));
      const found = locateCliBinary({ provider: cli, homeDir: this.#options.homeDir, env: this.#options.env });
      if (existing) {
        if (cli === "codex-cli") {
          const cached = readCodexModelsCache(this.#options.homeDir, this.#options.env);
          const merged = unique(["", ...existing.models, ...cached]);
          if (merged.length !== existing.models.length) {
            existing.models = merged;
            changed = true;
          }
        } else if ((cli === "claude-cli" || cli === "gemini-cli") && existing.models.length <= 1) {
          const defaults = defaultCliModelsSync(cli, this.#options.homeDir, this.#options.env);
          const merged = unique([...defaults, ...existing.models]);
          if (merged.length !== existing.models.length) {
            existing.models = merged;
            changed = true;
          }
        }
        continue;
      }
      if (!found) continue;
      const models = defaultCliModelsSync(cli, this.#options.homeDir, this.#options.env);
      data.providers.push({
        id,
        name: LLM_PRESETS[cli].label,
        kind: "cli",
        enabled: true,
        cliProvider: cli,
        models,
        hidden: [],
        favorites: [],
        source: "builtin",
      });
      changed = true;
    }
    // 2. Auto-discover ACP presets (Antigravity, Cursor, plus Codex/Claude/Gemini/Pi ACP when their CLI is installed).
    for (const preset of Object.values(UNIFIED_ACP_PRESETS)) {
      if (preset.id === "custom") continue;
      const already = data.providers.some(
        (p) =>
          p.kind === "acp" &&
          (p.acpPreset === preset.id ||
            (p.acpCommand ?? "").trim().split("/").pop() === preset.command),
      );
      if (already) continue;
      const hasOwnBin = Boolean(preset.command && locateCommand(preset.command, this.#options.homeDir, this.#options.env));
      const hasCompanionBin = Boolean(
        preset.detectBinary && locateCommand(preset.detectBinary, this.#options.homeDir, this.#options.env),
      );
      if (!hasOwnBin && !hasCompanionBin) continue;
      const initialModels =
        preset.id === "codex-acp"
          ? readCodexModelsCache(this.#options.homeDir, this.#options.env)
          : [];
      data.providers.push({
        id: `acp-${preset.id}`,
        name: preset.label,
        kind: "acp",
        enabled: preset.autoDiscover && hasOwnBin,
        acpPreset: preset.id,
        acpCommand: preset.command,
        acpArgs: [...preset.args],
        ...(preset.authMethods?.[0] ? { acpAuthMethodId: preset.authMethods[0].id } : {}),
        models: initialModels,
        hidden: [],
        favorites: [],
        source: "builtin",
      });
      changed = true;
    }
    // 3. Auto-discover local Magpie gateway if installed (disabled unless already imported/configured).
    const hasMagpie = data.providers.some((p) => p.kind === "api" && p.preset === "magpie");
    if (!hasMagpie && locateMagpie({ env: this.#options.env, homeDir: this.#options.homeDir })) {
      const preset = UNIFIED_API_PRESETS.magpie;
      data.providers.push({
        id: "api-magpie",
        name: preset.label,
        kind: "api",
        enabled: false,
        preset: "magpie",
        apiFormat: preset.apiFormat,
        baseUrl: preset.baseUrl,
        requiresApiKey: false,
        models: [],
        hidden: [],
        favorites: [],
        source: "builtin",
      });
      changed = true;
    }
    return changed;
  }

  async #migrateInitial(): Promise<ModelsConfigFile> {
    const providers: UnifiedProviderEntry[] = [];
    const roles = defaultRoles();
    const migratedFrom: NonNullable<ModelsConfigFile["migratedFrom"]> = {};
    const ids = new Set<string>();
    const almaIdToNewId = new Map<string, string>();

    const upsertFromLegacySelection = (
      selection: { provider: LlmProvider; model: string; baseUrl: string },
      enable: boolean,
    ): ModelRef | null => {
      if (isCliProvider(selection.provider)) {
        const id = `cli-${selection.provider}`;
        let entry = providers.find((p) => p.id === id);
        if (!entry) {
          const models = unique([
            ...defaultCliModelsSync(selection.provider, this.#options.homeDir, this.#options.env),
            ...(selection.model ? [selection.model] : []),
          ]);
          entry = {
            id,
            name: LLM_PRESETS[selection.provider].label,
            kind: "cli",
            enabled: enable,
            cliProvider: selection.provider,
            models,
            hidden: [],
            favorites: [],
            source: "builtin",
          };
          providers.push(entry);
          ids.add(id);
        } else {
          if (enable) entry.enabled = true;
          if (selection.model && !entry.models.includes(selection.model)) entry.models.push(selection.model);
        }
        return { providerId: entry.id, model: selection.model };
      }
      const presetId = inferApiPreset({ id: selection.provider, baseUrl: selection.baseUrl });
      const preset = UNIFIED_API_PRESETS[presetId];
      const baseUrl = selection.baseUrl.trim()
        ? (() => {
            try {
              return normalizeBaseUrl(selection.baseUrl);
            } catch {
              return preset.baseUrl;
            }
          })()
        : preset.baseUrl;
      const model = selection.model.trim() || preset.defaultModel;
      let entry = providers.find(
        (p) => p.kind === "api" && p.preset === presetId && (p.baseUrl ?? "") === baseUrl,
      );
      if (!entry) {
        const id = ids.has(`api-${presetId}`)
          ? slugifyProviderId("api", presetId, ids)
          : `api-${presetId}`;
        entry = {
          id,
          name: preset.label,
          kind: "api",
          enabled: enable,
          preset: presetId,
          apiFormat: preset.apiFormat,
          baseUrl,
          requiresApiKey: preset.requiresApiKey,
          models: model ? [model] : [],
          hidden: [],
          favorites: [],
          source: "migrated",
        };
        providers.push(entry);
        ids.add(id);
      } else {
        if (enable) entry.enabled = true;
        if (model && !entry.models.includes(model)) entry.models.push(model);
      }
      return { providerId: entry.id, model };
    };

    // 1. Migrate shared.json (llm + consolidateLlm).
    const shared = this.#options.shared();
    const bgRef = upsertFromLegacySelection(shared.llm, true);
    if (bgRef) {
      roles.background = bgRef;
      migratedFrom.shared = true;
    }
    if (shared.consolidateLlm?.enabled) {
      const consRef = upsertFromLegacySelection(shared.consolidateLlm, true);
      if (consRef) {
        roles.consolidate = consRef;
        migratedFrom.shared = true;
      }
    }

    // 2. Migrate legacy missions/models-<ownerHash>.json.
    const ownerHash = createHash("sha256").update(this.#options.owner()).digest("hex");
    const legacyMissionFile = join(this.#options.dataDir, "missions", `models-${ownerHash}.json`);
    if (existsSync(legacyMissionFile)) {
      try {
        const parsed = JSON.parse(readFileSync(legacyMissionFile, "utf8")) as {
          profiles?: Record<
            string,
            {
              enabled?: boolean;
              models?: string[];
              hidden?: string[];
              favorites?: string[];
              connection?: { name: string; provider: LlmProvider; baseUrl: string };
            }
          >;
          toolModel?: { profile: string; model: string };
        };
        for (const [key, entry] of Object.entries(parsed.profiles ?? {})) {
          if (entry.connection) {
            const presetId = inferApiPreset({
              id: entry.connection.provider,
              baseUrl: entry.connection.baseUrl,
              name: entry.connection.name,
            });
            const preset = UNIFIED_API_PRESETS[presetId];
            const id = /^[a-z0-9][a-z0-9-]{0,79}$/u.test(key) && !ids.has(key)
              ? key
              : slugifyProviderId("api", entry.connection.name, ids);
            const models = unique((entry.models ?? []).filter(Boolean));
            const item: UnifiedProviderEntry = {
              id,
              name: entry.connection.name,
              kind: "api",
              enabled: entry.enabled ?? true,
              preset: presetId,
              apiFormat: preset.apiFormat,
              baseUrl: entry.connection.baseUrl || preset.baseUrl,
              requiresApiKey: preset.requiresApiKey,
              models,
              hidden: unique(entry.hidden ?? []),
              favorites: unique(entry.favorites ?? []),
              source: "migrated",
            };
            providers.push(item);
            ids.add(id);
            const oldSecret = await this.#legacyMissionSecretStore(key).get().catch(() => null);
            if (oldSecret?.trim()) {
              await this.#secretStore(id).set(oldSecret.trim()).catch(() => undefined);
            }
            migratedFrom.mission = true;
          } else if (key.startsWith("cli-")) {
            const cli = key.slice(4);
            if (isCliProvider(cli)) {
              let existing = providers.find((p) => p.id === key);
              if (!existing) {
                existing = {
                  id: key,
                  name: LLM_PRESETS[cli].label,
                  kind: "cli",
                  enabled: entry.enabled ?? true,
                  cliProvider: cli,
                  models: unique(["", ...(entry.models ?? [])]),
                  hidden: unique(entry.hidden ?? []),
                  favorites: unique(entry.favorites ?? []),
                  source: "builtin",
                };
                providers.push(existing);
                ids.add(key);
              } else {
                existing.enabled = entry.enabled ?? existing.enabled;
                existing.models = unique([...existing.models, ...(entry.models ?? [])]);
                existing.hidden = unique([...existing.hidden, ...(entry.hidden ?? [])]);
                existing.favorites = unique([...(existing.favorites ?? []), ...(entry.favorites ?? [])]);
              }
              migratedFrom.mission = true;
            }
          }
        }
      } catch {
        // Ignore corrupted legacy file.
      }
    }

    // 3. One-time import from local Alma SQLite database (non-ubrain-* providers + settings).
    if (this.#options.migrateAlma !== false) {
      await this.#importFromAlmaSqlite(providers, roles, ids, almaIdToNewId, migratedFrom);
    }

    // Seed default chat model if still empty.
    if (!roles.chat && roles.background) {
      roles.chat = { ...roles.background };
    }

    return {
      version: 1,
      ...(Object.keys(migratedFrom).length > 0 ? { migratedFrom } : {}),
      providers,
      roles,
    };
  }

  async #importFromAlmaSqlite(
    providers: UnifiedProviderEntry[],
    roles: ModelRoles,
    ids: Set<string>,
    almaIdToNewId: Map<string, string>,
    migratedFrom: NonNullable<ModelsConfigFile["migratedFrom"]>,
  ): Promise<void> {
    const owner = this.#options.owner();
    const ownerHash = createHash("sha256").update(owner).digest("hex");
    const almaRoot = join(this.#options.dataDir, "missions", "alma");
    const candidates = [
      join(almaRoot, ownerHash, "chat_threads.db"),
      join(almaRoot, owner, "chat_threads.db"),
    ];
    let dbPath = candidates.find((candidate) => existsSync(candidate));
    if (!dbPath && existsSync(almaRoot)) {
      const discovered = readdirSync(almaRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(almaRoot, d.name, "chat_threads.db"))
        .filter((p) => existsSync(p));
      if (discovered.length === 1) dbPath = discovered[0];
    }
    if (!dbPath) return;
    try {
      const db = new Database(dbPath, { readonly: true });
      db.exec("PRAGMA busy_timeout = 3000;");
      try {
        const rows = db
          .query(
            `SELECT id, name, type, api_format, base_url, api_key, enabled, models, acp_command, acp_args, acp_env
             FROM providers WHERE id NOT LIKE 'ubrain-%'`,
          )
          .all() as Array<{
          id: string;
          name: string | null;
          type: string | null;
          api_format: string | null;
          base_url: string | null;
          api_key: string | null;
          enabled: number;
          models: string | null;
          acp_command: string | null;
          acp_args: string | null;
          acp_env: string | null;
        }>;
        for (const row of rows) {
          const parsedModels = (() => {
            try {
              const v = JSON.parse(row.models ?? "[]");
              return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
            } catch {
              return [];
            }
          })();
          const enabled = row.enabled === 1;
          // Skip disabled empty default stubs (e.g. Alma's unused OpenAI stub).
          if (!enabled && parsedModels.length === 0) continue;

          if (row.type === "acp" && row.acp_command?.trim()) {
            const command = row.acp_command.trim();
            const acpArgs = (() => {
              try {
                const v = JSON.parse(row.acp_args ?? "[]");
                return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
              } catch {
                return [];
              }
            })();
            const acpEnv = (() => {
              try {
                const v = JSON.parse(row.acp_env ?? "null");
                if (v && typeof v === "object" && !Array.isArray(v)) {
                  const clean: Record<string, string> = {};
                  for (const [k, val] of Object.entries(v)) {
                    if (typeof val === "string") clean[k] = val;
                  }
                  return Object.keys(clean).length > 0 ? clean : undefined;
                }
              } catch {
                // Ignore.
              }
              return undefined;
            })();
            const acpPreset = inferAcpPreset(command);
            let existingAcp = providers.find(
              (p) =>
                p.kind === "acp" &&
                (p.acpPreset === acpPreset ||
                  (p.acpCommand ?? "").trim().split("/").pop() === command.split("/").pop()),
            );
            if (!existingAcp) {
              const id = ids.has(`acp-${acpPreset}`)
                ? slugifyProviderId("acp", row.name || row.id, ids)
                : `acp-${acpPreset}`;
              existingAcp = {
                id,
                name: row.name?.trim() || UNIFIED_ACP_PRESETS[acpPreset].label,
                kind: "acp",
                enabled,
                acpPreset,
                acpCommand: command,
                acpArgs,
                ...(acpEnv ? { acpEnv } : {}),
                models: unique(parsedModels),
                hidden: [],
                favorites: [],
                source: "migrated",
              };
              providers.push(existingAcp);
              ids.add(id);
            } else {
              existingAcp.models = unique([...existingAcp.models, ...parsedModels]);
              if (acpArgs.length > 0 && (!existingAcp.acpArgs || existingAcp.acpArgs.length === 0)) {
                existingAcp.acpArgs = acpArgs;
              }
              if (acpEnv && !existingAcp.acpEnv) existingAcp.acpEnv = acpEnv;
            }
            almaIdToNewId.set(row.id, existingAcp.id);
            migratedFrom.alma = true;
            continue;
          }

          // HTTP API / Gateway provider.
          const rawUrl = (row.base_url ?? "").trim();
          const presetId = inferApiPreset({
            id: row.id,
            type: row.type ?? "",
            name: row.name ?? "",
            baseUrl: rawUrl,
          });
          const preset = UNIFIED_API_PRESETS[presetId];
          let baseUrl = preset.baseUrl;
          if (rawUrl) {
            try {
              baseUrl = normalizeBaseUrl(rawUrl);
            } catch {
              continue;
            }
          }
          if (!baseUrl) continue;
          const apiFormat: ApiFormat =
            row.type === "anthropic" || row.api_format === "anthropic" ? "anthropic" : preset.apiFormat;
          let entry = providers.find(
            (p) => p.kind === "api" && p.preset === presetId && (p.baseUrl ?? "") === baseUrl,
          );
          if (!entry) {
            const id = ids.has(`api-${presetId}`)
              ? slugifyProviderId("api", row.name || presetId, ids)
              : `api-${presetId}`;
            entry = {
              id,
              name: row.name?.trim() || preset.label,
              kind: "api",
              // If Alma had real models configured (even after a prior sync disabled orphans), keep enabled.
              enabled: enabled || parsedModels.length > 0,
              preset: presetId,
              apiFormat,
              baseUrl,
              requiresApiKey: preset.requiresApiKey,
              models: unique(parsedModels),
              hidden: [],
              favorites: [],
              source: "migrated",
            };
            providers.push(entry);
            ids.add(id);
          } else {
            if (enabled) entry.enabled = true;
            entry.models = unique([...entry.models, ...parsedModels]);
          }
          almaIdToNewId.set(row.id, entry.id);
          migratedFrom.alma = true;

          // Migrate plaintext key if present; flag needsApiKey if sealed by Alma safeStorage.
          const existingKey = await this.getApiKey(entry);
          if (!existingKey && row.api_key && row.api_key.trim() !== "") {
            if (looksSealedAlmaKey(row.api_key)) {
              if (entry.requiresApiKey !== false) entry.needsApiKey = true;
            } else {
              await this.setApiKey(entry, row.api_key.trim()).catch(() => {
                if (entry!.requiresApiKey !== false) entry!.needsApiKey = true;
              });
            }
          } else if (!existingKey && entry.requiresApiKey) {
            entry.needsApiKey = true;
          }
        }

        // Import Alma role hints (only when not already set).
        const settingRow = db
          .query(`SELECT settings_data FROM app_settings WHERE id = 'default' LIMIT 1`)
          .get() as { settings_data?: string } | null;
        if (settingRow?.settings_data) {
          const settings = JSON.parse(settingRow.settings_data) as {
            chat?: { defaultModel?: string; coderAgentProviderId?: string };
            visionModel?: { enabled?: boolean; model?: string };
          };
          const mapAlmaModelRef = (value?: string): ModelRef | null => {
            if (!value || !value.includes(":")) return null;
            const sep = value.indexOf(":");
            const rawProvider = value.slice(0, sep);
            const rawModel = value.slice(sep + 1);
            const mappedId = almaIdToNewId.get(rawProvider)
              ?? (rawProvider.startsWith("ubrain-") ? rawProvider.slice(7) : null);
            if (!mappedId) return null;
            const target = providers.find((p) => p.id === mappedId && p.enabled);
            if (!target) return null;
            return { providerId: target.id, model: rawModel === "default" && target.kind === "cli" ? "" : rawModel };
          };
          if (!roles.chat) {
            const chatRef = mapAlmaModelRef(settings.chat?.defaultModel);
            if (chatRef) roles.chat = chatRef;
          }
          if (!roles.vision && settings.visionModel?.enabled) {
            const visionRef = mapAlmaModelRef(settings.visionModel.model);
            if (visionRef) roles.vision = visionRef;
          }
          if (settings.chat?.coderAgentProviderId) {
            const raw = settings.chat.coderAgentProviderId;
            if (raw === "__auto__" || raw === "__claude_code__" || raw === "__builtin__") {
              roles.codingAgent = raw;
            } else {
              const mapped = almaIdToNewId.get(raw) ?? (raw.startsWith("ubrain-") ? raw.slice(7) : null);
              if (mapped && providers.some((p) => p.id === mapped)) roles.codingAgent = mapped;
            }
          }
        }
      } finally {
        db.close();
      }
    } catch (error) {
      console.warn(
        "[models] Alma 旧配置迁移跳过：",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** Build the view returned by GET /api/models and all mutation endpoints. */
  async view(message?: string): Promise<UnifiedModelsView> {
    const data = await this.ensureLoaded();
    const providers: UnifiedProviderView[] = await Promise.all(
      data.providers.map(async (p) => {
        const hasApiKey = p.kind === "api" ? (await this.getApiKey(p)) !== null : false;
        let installed: boolean | undefined;
        if (p.kind === "cli" && p.cliProvider) {
          installed =
            locateCliBinary({
              provider: p.cliProvider,
              homeDir: this.#options.homeDir,
              env: this.#options.env,
            }) !== null;
        } else if (p.kind === "acp" && p.acpCommand) {
          const acpPreset = p.acpPreset ? UNIFIED_ACP_PRESETS[p.acpPreset] : undefined;
          installed =
            locateCommand(p.acpCommand, this.#options.homeDir, this.#options.env) !== null ||
            Boolean(
              acpPreset?.detectBinary &&
                locateCommand(acpPreset.detectBinary, this.#options.homeDir, this.#options.env),
            );
        }
        return {
          ...p,
          needsApiKey: p.kind === "api" && p.requiresApiKey !== false && !hasApiKey ? true : undefined,
          hasApiKey,
          ...(installed !== undefined ? { installed } : {}),
          ...(p.kind === "cli" ? { isSlowCli: true } : {}),
        };
      }),
    );
    return {
      providers,
      roles: { ...data.roles },
      apiPresets: Object.values(UNIFIED_API_PRESETS),
      acpPresets: Object.values(UNIFIED_ACP_PRESETS),
      ...(message ? { message } : {}),
    };
  }

  async addProvider(input: AddProviderBody): Promise<UnifiedModelsView> {
    const body = AddProviderBodySchema.parse(input);
    const data = await this.ensureLoaded();
    const ids = new Set(data.providers.map((p) => p.id));
    let message: string | undefined;

    if (body.kind === "api") {
      const preset = UNIFIED_API_PRESETS[body.preset];
      const baseUrl = normalizeBaseUrl(body.baseUrl || preset.baseUrl);
      if (!baseUrl) throw new LlmRequestError("client", "请填写服务接口地址");
      const requiresApiKey = body.requiresApiKey ?? preset.requiresApiKey;
      const apiKey = body.apiKey?.trim() ?? "";
      if (requiresApiKey && !apiKey) throw new LlmRequestError("client", "请填写 API Key");
      const id = slugifyProviderId("api", body.preset === "custom" ? body.name : body.preset, ids);
      const entry: UnifiedProviderEntry = {
        id,
        name: body.name,
        kind: "api",
        enabled: body.enabled ?? true,
        preset: body.preset,
        apiFormat: body.apiFormat ?? preset.apiFormat,
        baseUrl,
        requiresApiKey,
        models: unique((body.models ?? []).filter(Boolean)),
        hidden: [],
        favorites: [],
        source: "user",
      };
      if (apiKey) await this.setApiKey(entry, apiKey);
      try {
        const fetched = await this.#discoverApiModels(entry, apiKey || undefined);
        entry.models = unique([...entry.models, ...fetched]);
      } catch {
        if (entry.models.length === 0 && preset.defaultModel) entry.models = [preset.defaultModel];
        message = "已保存服务商；暂未自动拉取到模型列表，可稍后点击刷新或手动添加模型 ID。";
      }
      data.providers.push(entry);
      this.#write(data);
      await this.#notifyChanged();
      return this.view(message ?? "已添加服务商");
    }

    // ACP provider.
    const presetId = body.acpPreset ?? inferAcpPreset(body.acpCommand);
    const id = slugifyProviderId("acp", presetId === "custom" ? body.name : presetId, ids);
    const entry: UnifiedProviderEntry = {
      id,
      name: body.name,
      kind: "acp",
      enabled: body.enabled ?? true,
      acpPreset: presetId,
      acpCommand: body.acpCommand,
      acpArgs: body.acpArgs ?? [],
      ...(body.acpEnv && Object.keys(body.acpEnv).length > 0 ? { acpEnv: body.acpEnv } : {}),
      ...(body.acpAuthMethodId ? { acpAuthMethodId: body.acpAuthMethodId } : {}),
      models: unique((body.models ?? []).filter(Boolean)),
      hidden: [],
      favorites: [],
      source: "user",
    };
    data.providers.push(entry);
    this.#write(data);
    await this.#notifyChanged();
    return this.view("已添加 ACP 服务商");
  }

  async updateProvider(id: string, input: UpdateProviderBody): Promise<UnifiedModelsView> {
    const patch = UpdateProviderBodySchema.parse(input);
    const data = await this.ensureLoaded();
    const entry = data.providers.find((p) => p.id === id);
    if (!entry) throw new LlmRequestError("client", "服务商不存在");

    if (patch.name !== undefined) entry.name = patch.name;
    if (patch.enabled !== undefined) entry.enabled = patch.enabled;
    if (patch.models !== undefined) {
      entry.models = unique(
        entry.kind === "cli" ? ["", ...patch.models] : patch.models.filter((m) => m.trim() !== ""),
      );
    }
    if (patch.hidden !== undefined) entry.hidden = unique(patch.hidden);
    if (patch.favorites !== undefined) entry.favorites = unique(patch.favorites);

    if (entry.kind === "api") {
      if (patch.apiFormat !== undefined) entry.apiFormat = patch.apiFormat;
      if (patch.baseUrl !== undefined) entry.baseUrl = normalizeBaseUrl(patch.baseUrl);
      if (patch.requiresApiKey !== undefined) entry.requiresApiKey = patch.requiresApiKey;
      if (patch.clearApiKey) {
        await this.deleteApiKey(entry.id);
        if (entry.requiresApiKey !== false) entry.needsApiKey = true;
      } else if (patch.apiKey !== undefined && patch.apiKey.trim() !== "") {
        await this.setApiKey(entry, patch.apiKey.trim());
        delete entry.needsApiKey;
      }
    } else if (entry.kind === "acp") {
      if (patch.acpCommand !== undefined) entry.acpCommand = patch.acpCommand;
      if (patch.acpArgs !== undefined) entry.acpArgs = patch.acpArgs;
      if (patch.acpEnv !== undefined) {
        if (Object.keys(patch.acpEnv).length > 0) entry.acpEnv = patch.acpEnv;
        else delete entry.acpEnv;
      }
      if (patch.acpAuthMethodId !== undefined) {
        if (patch.acpAuthMethodId) entry.acpAuthMethodId = patch.acpAuthMethodId;
        else delete entry.acpAuthMethodId;
      }
    }

    this.#write(data);
    await this.#notifyChanged();
    return this.view("已保存更改");
  }

  async deleteProvider(id: string): Promise<UnifiedModelsView> {
    const data = await this.ensureLoaded();
    const index = data.providers.findIndex((p) => p.id === id);
    if (index < 0) throw new LlmRequestError("client", "服务商不存在");
    const entry = data.providers[index]!;
    if (entry.kind === "cli") {
      throw new LlmRequestError("client", "本机 CLI 订阅不能删除，请改为停用");
    }
    data.providers.splice(index, 1);
    await this.deleteApiKey(id);
    // Clear any role bindings referencing this provider.
    if (data.roles.background?.providerId === id) data.roles.background = null;
    if (data.roles.consolidate?.providerId === id) data.roles.consolidate = null;
    if (data.roles.chat?.providerId === id) data.roles.chat = null;
    if (data.roles.vision?.providerId === id) data.roles.vision = null;
    if (data.roles.codingAgent === id) data.roles.codingAgent = "__auto__";

    this.#write(data);
    await this.#notifyChanged();
    return this.view("已删除服务商");
  }

  async refreshProvider(id: string): Promise<UnifiedModelsView> {
    const data = await this.ensureLoaded();
    const entry = data.providers.find((p) => p.id === id);
    if (!entry) throw new LlmRequestError("client", "服务商不存在");

    if (entry.kind === "cli" && entry.cliProvider) {
      const discovered = await discoverCliModels(entry.cliProvider, this.#options.homeDir, this.#options.env);
      entry.models = unique(["", ...discovered, ...entry.models]);
      this.#write(data);
      await this.#notifyChanged();
      return this.view(`已刷新模型列表（共 ${entry.models.length} 项）`);
    }

    if (entry.kind === "acp") {
      const preset = entry.acpPreset ? UNIFIED_ACP_PRESETS[entry.acpPreset] : undefined;
      const bin = entry.acpCommand ? locateCommand(entry.acpCommand, this.#options.homeDir, this.#options.env) : null;
      const detectedBase = !bin && preset?.detectBinary
        ? locateCommand(preset.detectBinary, this.#options.homeDir, this.#options.env)
        : null;
      if (!bin && !detectedBase) {
        const hint = preset?.installHint ? `（安装提示：${preset.installHint}）` : "";
        throw new LlmRequestError("client", `本机未找到命令：${entry.acpCommand ?? ""}${hint}`);
      }
      const discovered = entry.acpPreset === "codex-acp"
        ? await discoverCliModels("codex-cli", this.#options.homeDir, this.#options.env).catch(() => [])
        : bin
          ? await discoverAcpModels(bin, entry.acpCommand ?? "", this.#options.env).catch(() => [])
          : [];
      if (discovered.length > 0) {
        entry.models = unique([...discovered, ...entry.models]);
        this.#write(data);
        await this.#notifyChanged();
        return this.view(`已拉取 ${discovered.length} 个 ACP 模型`);
      }
      if (detectedBase && preset?.detectBinary) {
        return this.view(`已检测到本机 ${preset.detectBinary}，Alma 启动 ACP 时将按需加载 ${entry.acpCommand ?? ""}`);
      }
      return this.view(`ACP 命令可用（${bin}），模型列表会在 Alma 连接时自动同步`);
    }

    const key = (await this.getApiKey(entry)) ?? undefined;
    const fetched = await this.#discoverApiModels(entry, key);
    if (fetched.length === 0) throw new LlmRequestError("server", "服务商未返回任何模型，可手动添加模型 ID");
    entry.models = unique([...fetched, ...entry.models]);
    this.#write(data);
    await this.#notifyChanged();
    return this.view(`已拉取 ${fetched.length} 个模型`);
  }

  async testProvider(id: string, modelOverride?: string): Promise<{ ok: boolean; message: string }> {
    const data = await this.ensureLoaded();
    const entry = data.providers.find((p) => p.id === id);
    if (!entry) throw new LlmRequestError("client", "服务商不存在");

    if (entry.kind === "acp") {
      const preset = entry.acpPreset ? UNIFIED_ACP_PRESETS[entry.acpPreset] : undefined;
      const command = entry.acpCommand?.trim() ?? "";
      const bin = locateCommand(command, this.#options.homeDir, this.#options.env);
      if (!bin) {
        const detectedBase = preset?.detectBinary
          ? locateCommand(preset.detectBinary, this.#options.homeDir, this.#options.env)
          : null;
        if (detectedBase && preset?.detectBinary) {
          return {
            ok: true,
            message: `已检测到本机 ${preset.detectBinary}（${detectedBase}），Alma 启动 ACP 时将按需加载 ${command}`,
          };
        }
        const hint = preset?.installHint ? `（${preset.installHint}）` : "";
        return { ok: false, message: `未在本机找到可执行文件：${command}${hint}` };
      }
      const probe = await probeCliVersion(bin, this.#options.env);
      if (probe.ok) return { ok: true, message: `ACP 命令可用（${bin}）` };
      // Some ACP commands don't implement --version cleanly; binary executable check still confirms install.
      return { ok: true, message: `已找到可执行文件（${bin}）` };
    }

    const visible = entry.models.filter((m) => !entry.hidden.includes(m));
    const chosenModel =
      modelOverride !== undefined
        ? modelOverride
        : visible[0] ?? entry.models[0] ?? (entry.preset ? UNIFIED_API_PRESETS[entry.preset].defaultModel : "");

    if (entry.kind === "api" && !chosenModel) {
      // No model picked yet: verify /models endpoint connectivity.
      const key = (await this.getApiKey(entry)) ?? undefined;
      try {
        const fetched = await this.#discoverApiModels(entry, key);
        return { ok: true, message: `连接成功，发现 ${fetched.length} 个可用模型` };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : "连接测试失败" };
      }
    }

    try {
      const backend = await this.createBackend({ providerId: entry.id, model: chosenModel });
      await backend.test();
      return { ok: true, message: `连接成功（${chosenModel || entry.name}）` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "连接测试失败" };
    }
  }

  async updateRoles(input: UpdateRolesBody): Promise<UnifiedModelsView> {
    const patch = UpdateRolesBodySchema.parse(input);
    const data = await this.ensureLoaded();

    const validateRef = (ref: ModelRef | null, allowAcp: boolean): void => {
      if (!ref) return;
      const provider = data.providers.find((p) => p.id === ref.providerId);
      if (!provider) throw new LlmRequestError("client", `找不到服务商：${ref.providerId}`);
      if (!allowAcp && provider.kind === "acp") {
        throw new LlmRequestError("client", "后台/沉淀/工具模型不支持选择 ACP Agent，请选择 HTTP API、Magpie 或 CLI 订阅");
      }
      if (ref.model && !provider.models.includes(ref.model)) {
        provider.models = unique([...provider.models, ref.model]);
      }
    };

    if (patch.background !== undefined) {
      validateRef(patch.background, false);
      data.roles.background = patch.background;
    }
    if (patch.toolThinking !== undefined) data.roles.toolThinking = patch.toolThinking;
    if (patch.consolidate !== undefined) {
      validateRef(patch.consolidate, false);
      data.roles.consolidate = patch.consolidate;
    }
    if (patch.chat !== undefined) {
      validateRef(patch.chat, true);
      data.roles.chat = patch.chat;
    }
    if (patch.vision !== undefined) {
      validateRef(patch.vision, false);
      data.roles.vision = patch.vision;
    }
    if (patch.codingAgent !== undefined) {
      data.roles.codingAgent = patch.codingAgent;
    }

    this.#write(data);
    await this.#notifyChanged();
    return this.view("已更新模型角色配置");
  }

  /** Sync legacy PUT /api/config (llm / consolidateLlm) into unified models.json. */
  async syncFromLegacyShared(shared: SharedConfig): Promise<void> {
    const data = await this.ensureLoaded();
    const bind = (selection: { provider: LlmProvider; model: string; baseUrl: string }): ModelRef => {
      if (isCliProvider(selection.provider)) {
        const id = `cli-${selection.provider}`;
        let entry = data.providers.find((p) => p.id === id);
        if (!entry) {
          entry = {
            id,
            name: LLM_PRESETS[selection.provider].label,
            kind: "cli",
            enabled: true,
            cliProvider: selection.provider,
            models: unique(["", ...(selection.model ? [selection.model] : [])]),
            hidden: [],
            favorites: [],
            source: "builtin",
          };
          data.providers.push(entry);
        } else {
          entry.enabled = true;
          if (selection.model && !entry.models.includes(selection.model)) entry.models.push(selection.model);
        }
        return { providerId: entry.id, model: selection.model };
      }
      const presetId = inferApiPreset({ id: selection.provider, baseUrl: selection.baseUrl });
      const preset = UNIFIED_API_PRESETS[presetId];
      const baseUrl = selection.baseUrl.trim() ? normalizeBaseUrl(selection.baseUrl) : preset.baseUrl;
      const model = selection.model.trim() || preset.defaultModel;
      let entry = data.providers.find(
        (p) => p.kind === "api" && p.preset === presetId && (p.baseUrl ?? "") === baseUrl,
      );
      if (!entry) {
        const ids = new Set(data.providers.map((p) => p.id));
        const id = ids.has(`api-${presetId}`) ? slugifyProviderId("api", presetId, ids) : `api-${presetId}`;
        entry = {
          id,
          name: preset.label,
          kind: "api",
          enabled: true,
          preset: presetId,
          apiFormat: preset.apiFormat,
          baseUrl,
          requiresApiKey: preset.requiresApiKey,
          models: model ? [model] : [],
          hidden: [],
          favorites: [],
          source: "migrated",
        };
        data.providers.push(entry);
      } else {
        entry.enabled = true;
        if (model && !entry.models.includes(model)) entry.models.push(model);
      }
      return { providerId: entry.id, model };
    };

    data.roles.background = bind(shared.llm);
    data.roles.consolidate = shared.consolidateLlm.enabled ? bind(shared.consolidateLlm) : null;
    this.#write(data);
  }

  /** Mirror background & consolidate roles back into SharedConfig for legacy/CLI compatibility. */
  mirrorToShared(shared: SharedConfig): SharedConfig {
    const data = this.snapshot();
    const toLegacy = (ref: ModelRef | null): { provider: LlmProvider; model: string; baseUrl: string } | null => {
      if (!ref) return null;
      const p = data.providers.find((item) => item.id === ref.providerId);
      if (!p) return null;
      if (p.kind === "cli" && p.cliProvider) {
        return { provider: p.cliProvider, model: ref.model, baseUrl: "" };
      }
      if (p.kind === "api") {
        const preset = p.preset ? UNIFIED_API_PRESETS[p.preset] : UNIFIED_API_PRESETS.custom;
        const provider = preset.legacyProvider;
        const baseUrl = p.baseUrl ?? preset.baseUrl;
        return {
          provider,
          model: ref.model,
          baseUrl: baseUrl === LLM_PRESETS[provider].baseUrl ? "" : baseUrl,
        };
      }
      return null;
    };

    const nextLlm = toLegacy(data.roles.background) ?? shared.llm;
    const nextCons = toLegacy(data.roles.consolidate);
    return {
      ...shared,
      llm: nextLlm,
      consolidateLlm: nextCons
        ? { enabled: true, ...nextCons }
        : { ...shared.consolidateLlm, enabled: false },
    };
  }

  async createBackend(ref: ModelRef): Promise<LlmBackend> {
    const data = await this.ensureLoaded();
    const entry = data.providers.find((p) => p.id === ref.providerId);
    if (!entry) throw new LlmRequestError("client", `找不到服务商：${ref.providerId}`);
    if (entry.kind === "acp") {
      throw new LlmRequestError("client", "ACP 服务商仅供 Alma 原生执行，不用于后台文本接口");
    }

    if (entry.kind === "cli" && entry.cliProvider) {
      return createCliBackend({
        provider: entry.cliProvider,
        model: ref.model.trim(),
        dataDir: this.#options.dataDir,
        env: this.#options.env,
        homeDir: this.#options.homeDir,
        ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      });
    }

    const presetInfo = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : UNIFIED_API_PRESETS.custom;
    const baseUrl = (entry.baseUrl || presetInfo.baseUrl).replace(/\/+$/u, "");
    const model = ref.model.trim() || presetInfo.defaultModel;
    if (!baseUrl) throw new LlmRequestError("client", "未配置服务地址");
    if (!model) throw new LlmRequestError("client", "未配置模型名");

    const apiKey = (await this.getApiKey(entry)) ?? "";
    const requiresKey = entry.requiresApiKey ?? presetInfo.requiresApiKey;
    if (requiresKey && !apiKey) {
      throw new LlmRequestError("auth", `缺少 API Key（${entry.name}）`);
    }

    const legacyPreset: LlmPreset = LLM_PRESETS[presetInfo.legacyProvider];
    const shared = {
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    };

    if (entry.apiFormat === "anthropic" || presetInfo.apiFormat === "anthropic") {
      return createAnthropicBackend({
        preset: { ...legacyPreset, kind: "anthropic", jsonMode: "tool_use" },
        model,
        baseUrl,
        apiKey,
        ...shared,
      });
    }

    return createOpenAiCompatibleBackend({
      preset: { ...legacyPreset, kind: "openai-compatible" },
      model,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...shared,
    });
  }

  async createBackendForRole(role: "background" | "consolidate"): Promise<LlmBackend | null> {
    const data = await this.ensureLoaded();
    const ref = role === "consolidate" ? (data.roles.consolidate ?? data.roles.background) : data.roles.background;
    if (!ref) return null;
    return this.createBackend(ref);
  }

  /** Resolve all enabled HTTP API providers for DSH `piAiProviders` routing. */
  async buildDshRoutes(): Promise<DshProviderRoute[]> {
    const data = await this.ensureLoaded();
    const routes: DshProviderRoute[] = [];
    for (const entry of data.providers) {
      if (!entry.enabled || entry.kind !== "api") continue;
      const preset = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : UNIFIED_API_PRESETS.custom;
      const baseUrl = (entry.baseUrl || preset.baseUrl).replace(/\/+$/u, "");
      if (!baseUrl) continue;
      const apiKey = (await this.getApiKey(entry)) ?? "";
      const requiresKey = entry.requiresApiKey ?? preset.requiresApiKey;
      if (requiresKey && !apiKey) continue;

      const visible = entry.models.filter((m) => m.trim() !== "" && !entry.hidden.includes(m));
      let models: DshProviderRoute["models"] = visible.map((id) => ({ id }));
      if (entry.preset === "magpie") {
        const fetched = await fetchMagpieModels({
          baseUrl,
          ...(apiKey ? { apiKey } : {}),
          ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
        }).catch(() => null);
        if (fetched && fetched.length > 0) {
          models = entry.hidden.length > 0
            ? fetched.filter((m) => !entry.hidden.includes(m.id))
            : fetched;
        }
      }
      if (models.length === 0 && preset.defaultModel) {
        models = [{ id: preset.defaultModel }];
      }
      if (models.length === 0) continue;

      routes.push({
        id: entry.id,
        name: entry.name,
        apiFormat: entry.apiFormat ?? preset.apiFormat,
        baseUrl,
        apiKey: apiKey || "local",
        models,
      });
    }
    return routes;
  }

  async #discoverApiModels(entry: UnifiedProviderEntry, apiKey?: string): Promise<string[]> {
    const preset = entry.preset ? UNIFIED_API_PRESETS[entry.preset] : UNIFIED_API_PRESETS.custom;
    const baseUrl = (entry.baseUrl || preset.baseUrl).replace(/\/+$/u, "");
    if (!baseUrl) throw new LlmRequestError("client", "未配置服务地址");

    if (entry.preset === "magpie") {
      const list = await fetchMagpieModels({
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      });
      return unique(list.map((m) => m.id));
    }

    const fetchImpl = this.#options.fetchImpl ?? fetch;
    const headers: Record<string, string> = { accept: "application/json" };
    if (apiKey) {
      if (entry.apiFormat === "anthropic") {
        headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers.authorization = `Bearer ${apiKey}`;
      }
    }
    const url = entry.apiFormat === "anthropic" && !baseUrl.endsWith("/v1")
      ? `${baseUrl}/v1/models`
      : `${baseUrl}/models`;
    const response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new LlmRequestError("server", `获取模型列表失败（HTTP ${response.status}）`);
    const parsed = z
      .object({ data: z.array(z.object({ id: z.string() })) })
      .parse(await response.json());
    return unique(parsed.data.map((m) => m.id.trim()).filter(Boolean));
  }
}
