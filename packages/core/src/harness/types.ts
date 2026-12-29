import { z } from "zod";
import type { AttentionPort } from "./alma-attention.js";
import type { HerdrProvider } from "../herdr/runtime.js";
import type { LlmBackend } from "../llm/types.js";
import type { UnifiedModelRegistry } from "../llm/registry.js";

export class MissionError extends Error {
  override readonly name = "MissionError";
}

export interface PhoneAccess {
  id: string;
  name: string;
  enabled: boolean;
  alma?: boolean;
  expires?: number;
}

export const IntegrationSchema = z.strictObject({
  action: z.literal("phone"),
  id: z.string().regex(/^[0-9a-f]{64}$/u),
  enabled: z.boolean(),
  alma: z.boolean().optional(),
});

export type IntegrationRequest = z.infer<typeof IntegrationSchema>;

export interface MissionOptions {
  capabilities: {
    alma: boolean;
  };
  phones: PhoneAccess[];
}

export interface LegacyAlmaProvider {
  id: string;
  name: string;
  provider: string;
  models: string[];
  hidden: string[];
  enabled: boolean;
}

export interface MissionPorts {
  attention?: AttentionPort;
  herdr?: HerdrProvider;
  almaRoot?: string;
  almaParent?: () => string;
  modelRegistry?: UnifiedModelRegistry;
  dataDir: string;
  owner?: () => string;
  now?: () => number;
  // Legacy fallback fields used only by unit tests exercising createAlmaModels without UnifiedModelRegistry.
  providers?: () => LegacyAlmaProvider[];
  backend?: (model?: string, choice?: { model: string; profile: string }) => Promise<LlmBackend | null>;
  manageModels?: (input: { action: "list" }) => Promise<{ toolModel?: { profile: string; model: string } }>;
}

export interface MissionHttpPort {
  openAlma(native?: boolean): Promise<string>;
  options(): MissionOptions;
  integrations(input: IntegrationRequest): Record<string, never>;
}
