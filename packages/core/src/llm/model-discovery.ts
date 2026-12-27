import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { locateCliBinary, type CliProvider } from "./cli/locate.js";

const ANSI_ESCAPE = /\x1b\[[0-9;]*[a-zA-Z]/gu;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

export const CLAUDE_CLI_DEFAULT_MODELS = [
  "",
  "opus",
  "sonnet",
  "haiku",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
] as const;

export const GEMINI_CLI_DEFAULT_MODELS = [
  "",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-3-pro-preview",
  "gemini-3-flash-preview",
] as const;

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function runCommandOutput(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (ok: boolean, out: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(out);
      else reject(new Error(out || "命令执行失败"));
    };
    let child;
    try {
      child = spawn(bin, [...args], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error("无法启动命令"));
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      finish(false, "拉取模型超时");
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(0, 512_000);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 16_384);
    });
    child.on("error", (err) => finish(false, err.message));
    child.on("close", (code) => {
      if (code === 0) finish(true, stdout);
      else finish(false, stderr.trim() || stdout.trim() || `退出码 ${code}`);
    });
  });
}

/** Parse `grok models` output: lines like `  - grok-4.7` under Available models. */
export function parseGrokModelsOutput(output: string): string[] {
  const models: string[] = [];
  for (const raw of output.replace(ANSI_ESCAPE, "").split(/\r?\n/u)) {
    const match = /^\s*-\s+([A-Za-z0-9._:@/-]+)\s*$/u.exec(raw);
    if (!match?.[1]) continue;
    const id = match[1].trim();
    // Skip magpie/* passthrough models here; Magpie has its own dedicated provider card.
    if (id.startsWith("magpie/")) continue;
    models.push(id);
  }
  return unique(models);
}

/** Parse `opencode models` output: one `provider/model` ID per line. */
export function parseOpenCodeModelsOutput(output: string): string[] {
  const models: string[] = [];
  for (const raw of output.replace(ANSI_ESCAPE, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || /\s/u.test(line)) continue;
    if (/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:@-]+)+$/u.test(line)) {
      models.push(line);
    }
  }
  return unique(models);
}

/** Parse `agy models` output: `<model-id>\t<display name>`. */
export function parseAgyModelsOutput(output: string): string[] {
  const models: string[] = [];
  for (const raw of output.replace(ANSI_ESCAPE, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || /^fetching\b/iu.test(line) || /^available\b/iu.test(line)) continue;
    const tab = line.indexOf("\t");
    const candidate = (tab > 0 ? line.slice(0, tab) : line.split(/\s+/u)[0] ?? "").trim();
    if (/^[a-z0-9][a-z0-9._:-]{1,120}$/iu.test(candidate)) {
      models.push(candidate);
    }
  }
  return unique(models);
}

/** Parse `cursor-agent models` output: `<model-id> - <display name>`. */
export function parseCursorModelsOutput(output: string): string[] {
  const models: string[] = [];
  for (const raw of output.replace(ANSI_ESCAPE, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || /^available\b/iu.test(line) || /^loading\b/iu.test(line)) continue;
    const match = /^([a-z0-9][a-z0-9._:-]{1,120})\s+-\s+/iu.exec(line);
    if (match?.[1]) models.push(match[1]);
  }
  return unique(models);
}

export function readCodexModelsCache(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  try {
    const dir = env.CODEX_HOME || join(homeDir, ".codex");
    const raw = JSON.parse(readFileSync(join(dir, "models_cache.json"), "utf8")) as {
      models?: Array<{ slug?: string; visibility?: string }>;
    };
    return unique(
      (raw.models ?? [])
        .filter((m) => m.visibility !== "hide" && typeof m.slug === "string" && m.slug.trim() !== "")
        .map((m) => m.slug!.trim()),
    );
  } catch {
    return [];
  }
}

export function defaultCliModelsSync(
  provider: CliProvider,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (provider === "codex-cli") return unique(["", ...readCodexModelsCache(homeDir, env)]);
  if (provider === "claude-cli") return [...CLAUDE_CLI_DEFAULT_MODELS];
  if (provider === "gemini-cli") return [...GEMINI_CLI_DEFAULT_MODELS];
  return [""];
}

export async function discoverCliModels(
  provider: CliProvider,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (provider === "codex-cli") return unique(["", ...readCodexModelsCache(homeDir, env)]);
  if (provider === "claude-cli") return [...CLAUDE_CLI_DEFAULT_MODELS];
  if (provider === "gemini-cli") return [...GEMINI_CLI_DEFAULT_MODELS];

  const bin = locateCliBinary({ provider, homeDir, env });
  if (!bin) return [""];

  if (provider === "grok-cli") {
    const out = await runCommandOutput(bin, ["models"], env);
    const parsed = parseGrokModelsOutput(out);
    return unique(["", ...parsed]);
  }
  if (provider === "opencode-cli") {
    const out = await runCommandOutput(bin, ["models"], env);
    const parsed = parseOpenCodeModelsOutput(out);
    return unique(["", ...parsed]);
  }
  return [""];
}

export async function discoverAcpModels(
  bin: string,
  commandName: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const base = commandName.trim().split("/").pop()?.toLowerCase() ?? "";
  if (base === "agy") {
    const out = await runCommandOutput(bin, ["models"], env);
    return parseAgyModelsOutput(out);
  }
  if (base === "cursor-agent") {
    const out = await runCommandOutput(bin, ["models"], env);
    return parseCursorModelsOutput(out);
  }
  return [];
}
