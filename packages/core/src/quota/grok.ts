import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCliProcess } from "../llm/cli/exec.js";
import { isExecutable } from "../llm/cli/locate.js";
import type { QuotaAccount, QuotaWindow } from "./types.js";

/** `grok usage --json` asks Grok's background service for the active plan's allowance. */
export const GROK_TIMEOUT_MS = 30_000;

export const GROK_BIN_ENV = "YOU_BRAIN_GROK_BIN";

export interface ParsedGrokQuota {
  plan: string | null;
  windows: QuotaWindow[];
}

export type GrokQuotaResult =
  | { kind: "ok"; quota: ParsedGrokQuota }
  | { kind: "none" }
  | { kind: "invalid" };

/** `YOU_BRAIN_GROK_BIN` wins (and, if not runnable, means "no grok"); then PATH; then the usual spots. */
export function locateGrok(input: { env: NodeJS.ProcessEnv; homeDir: string }): string | null {
  const configured = input.env[GROK_BIN_ENV]?.trim();
  if (configured) return isExecutable(configured) ? configured : null;
  const candidates = [
    ...(input.env.PATH ?? "").split(":").filter((dir) => dir.trim() !== "").map((dir) => join(dir, "grok")),
    join(input.homeDir, ".grok", "bin", "grok"),
    join(input.homeDir, ".local", "bin", "grok"),
    "/opt/homebrew/bin/grok",
    "/usr/local/bin/grok",
  ];
  return candidates.find(isExecutable) ?? null;
}

/** Runs `grok usage --json` without invoking any model. Rejects when `grok` is missing or fails. */
export async function readGrokQuota(input: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  signal?: AbortSignal;
}): Promise<string> {
  const bin = locateGrok(input);
  if (bin === null) throw new Error("没有找到 grok");
  const result = await runCliProcess({
    bin,
    args: ["usage", "--json"],
    cwd: tmpdir(),
    timeoutMs: GROK_TIMEOUT_MS,
    env: input.env,
    secrets: [],
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (result.exitCode !== 0) throw new Error(`grok 退出码 ${result.exitCode}`);
  return result.stdout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function periodWindowName(period: unknown): string {
  if (typeof period !== "string" || period.trim() === "") return "Total";
  const normalized = period.trim().toLowerCase();
  if (normalized === "monthly") return "30 days";
  if (normalized === "weekly") return "7 days";
  if (normalized === "daily") return "1 day";
  return period.trim();
}

/**
 * Parses `grok usage --json`:
 * - `{ status: "ok", usedPercent, period?, plan?, resetsAt? }` → `{ kind: "ok", quota }`
 * - `{ status: "apiKey" }` → `{ kind: "none" }` (explicitly not a subscription; clears any cached subscription)
 * - anything else / unparseable → `{ kind: "invalid" }` (transient error; caller may keep cached numbers)
 */
export function parseGrokQuotaResult(stdout: string): GrokQuotaResult {
  const start = stdout.search(/^\{/mu);
  if (start < 0) return { kind: "invalid" };
  let value: unknown;
  try {
    value = JSON.parse(stdout.slice(start));
  } catch {
    return { kind: "invalid" };
  }
  if (!isRecord(value)) return { kind: "invalid" };
  if (value.status === "apiKey") return { kind: "none" };
  if (value.status !== "ok") return { kind: "invalid" };
  const usedPercent = value.usedPercent;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return { kind: "invalid" };
  const resetMs = typeof value.resetsAt === "string" ? Date.parse(value.resetsAt) : Number.NaN;
  const resetsAt = Number.isNaN(resetMs) || resetMs <= 0 ? null : new Date(resetMs).toISOString();
  const plan = typeof value.plan === "string" && value.plan.trim() !== "" ? value.plan.trim() : null;
  return {
    kind: "ok",
    quota: {
      plan,
      windows: [
        {
          name: periodWindowName(value.period),
          used: Math.min(100, Math.max(0, usedPercent)),
          resetsAt,
        },
      ],
    },
  };
}

/** Convenience wrapper returning only parsed subscription quota, or null otherwise. */
export function parseGrokQuota(stdout: string): ParsedGrokQuota | null {
  const result = parseGrokQuotaResult(stdout);
  return result.kind === "ok" ? result.quota : null;
}

export function grokAccount(parsed: ParsedGrokQuota, readAtMs: number, nowMs: number, staleMs: number): QuotaAccount {
  const readMs = Math.min(readAtMs, nowMs);
  return {
    id: createHash("sha256").update("grok").digest("hex").slice(0, 12),
    agent: "grok",
    plan: parsed.plan,
    active: true,
    windows: parsed.windows,
    readAt: new Date(readMs).toISOString(),
    stale: readMs < nowMs - staleMs,
  };
}
