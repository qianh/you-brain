import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import type { LlmProvider } from "@you-brain/protocol";

import { LlmRequestError } from "../errors.js";
import { LLM_PRESETS } from "../presets.js";
import type { LlmBackend, LlmCompleteRequest } from "../types.js";
import { runCliConnectionTest } from "../types.js";
import { cliDriver, looksUnauthenticated, type CliBuildContext, type CliDriver } from "./drivers.js";
import {
  cliFailure,
  DEFAULT_CLI_TIMEOUT_MS,
  runCliProcess,
  withCliSlot,
} from "./exec.js";
import { cliProcessFailure } from "./failure.js";
import { GROK_UNSET_ENV, grokIsolationEnv, prepareGrokHome } from "./grok-isolation.js";
import { appendSchemaInstruction } from "./json.js";
import {
  cliLoginCommand,
  cliNoResponseMessage,
  compatibleCodex,
  formatUnusableCli,
  isCliProvider,
  locateRunnableCli,
  type CliProvider,
} from "./locate.js";
import { ensureCliWorkDir } from "./workdir.js";

export interface CreateCliBackendOptions {
  provider: LlmProvider;
  model: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cliBin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

class UnsupportedCodexSchema extends Error {}

// Only the normalized images live here, for the lifetime of this one call.
// Claude consumes blocks over stdin; other CLIs take files in the isolated cwd.
async function prepareImages(
  request: LlmCompleteRequest, driver: CliDriver, ctx: CliBuildContext, scratch: string, temps: string[],
) {
  if (!request.images?.length) return;
  if (driver.provider === "grok-cli") throw new LlmRequestError("client", "当前 Grok CLI 不支持图片输入");
  if (driver.provider === "claude-cli") {
    ctx.images = request.images;
    return;
  }
  ctx.imagePaths = [];
  for (const image of request.images) {
    request.signal?.throwIfAborted();
    const path = join(scratch, randomUUID() + (image.mime === "image/png" ? ".png" : ".jpg"));
    temps.push(path);
    await writeFile(path, image.bytes, { flag: "wx", mode: 0o600 });
    ctx.imagePaths.push(driver.provider === "gemini-cli" ? relative(ctx.cwd, path) : path);
  }
}

async function execute(
  driver: CliDriver,
  bin: string,
  options: CreateCliBackendOptions,
  request: LlmCompleteRequest,
): Promise<string> {
  const cwd = await ensureCliWorkDir(options.dataDir);
  const user =
    request.jsonSchema && !driver.nativeSchema
      ? appendSchemaInstruction(request.user, request.jsonSchema)
      : request.user;
  const secrets = [request.system, request.user, user].filter((value) => value.length >= 16);
  const scratch = join(cwd, ".yb-cli");
  await mkdir(scratch, { recursive: true });
  const temps: string[] = [];
  let grokHome = "";
  const childEnv: NodeJS.ProcessEnv = { ...options.env };
  const unset: string[] = [];
  const userHome = options.homeDir ?? homedir();
  if (driver.provider === "grok-cli") {
    grokHome = await prepareGrokHome(scratch, userHome);
    Object.assign(childEnv, grokIsolationEnv(grokHome, userHome));
    unset.push(...GROK_UNSET_ENV);
  }
  const ctx: CliBuildContext = {
    cwd,
    model: options.model,
    ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
    system: request.system,
    user,
    secrets,
    ...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
  };
  try {
    await prepareImages(request, driver, ctx, scratch, temps);
    if (driver.promptFile) {
      const promptFile = join(scratch, `prompt-${randomUUID()}.txt`);
      await writeFile(promptFile, user, "utf8");
      temps.push(promptFile);
      ctx.promptFile = promptFile;
    }
    if (driver.schemaFile && request.jsonSchema) {
      const schemaFile = join(scratch, `schema-${randomUUID()}.json`);
      await writeFile(schemaFile, JSON.stringify(request.jsonSchema), "utf8");
      temps.push(schemaFile);
      ctx.schemaFile = schemaFile;
    }
    if (driver.lastMessageFile) {
      const lastMessageFile = join(scratch, `last-${randomUUID()}.txt`);
      temps.push(lastMessageFile);
      ctx.lastMessageFile = lastMessageFile;
    }
    if (driver.skillsDir) {
      const skillsDir = join(scratch, "skills");
      await mkdir(skillsDir, { recursive: true });
      ctx.skillsDir = skillsDir;
    }
    const combinedSignal =
      options.signal && request.signal
        ? AbortSignal.any([options.signal, request.signal])
        : (request.signal ?? options.signal);
    const built = driver.build(ctx);
    const result = await runCliProcess({
      bin,
      args: built.args,
      cwd,
      ...(built.stdin !== undefined ? { stdin: built.stdin } : {}),
      timeoutMs: request.timeoutMs ?? options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
      env: childEnv,
      ...(unset.length > 0 ? { unset } : {}),
      secrets,
      noOutputTimeoutMessage: cliNoResponseMessage(
        driver.command,
        request.timeoutMs ?? options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        cliLoginCommand(driver.provider),
      ),
    });
    if (looksUnauthenticated(result)) {
      throw cliFailure("auth", driver.loginMessage, result.stderr, secrets);
    }
    if (result.exitCode !== 0) {
      if (driver.provider === "codex-cli" && ctx.schemaFile && result.exitCode === 2 &&
          /^error: unexpected argument ['"]--output-schema['"] found/mu.test(result.stderr)) {
        throw new UnsupportedCodexSchema();
      }
      // claude 等会把错误写进 stdout 的 is_error JSON，stderr 反而为空；两处都带出来。
      const detail = [result.stderr, result.stdout].filter((v) => v.trim() !== "").join("\n");
      throw cliFailure(
        "server",
        `命令执行失败（退出码 ${result.exitCode}，${bin}）`,
        detail,
        secrets,
      );
    }
    return await driver.parse(result, ctx);
  } finally {
    const cleanup = temps.map((path) => rm(path, { force: true }));
    if (grokHome !== "") cleanup.push(rm(grokHome, { recursive: true, force: true }));
    await Promise.all(cleanup);
  }
}

async function executeStream(
  driver: CliDriver,
  bin: string,
  options: CreateCliBackendOptions,
  request: LlmCompleteRequest,
  onDelta: (cumulative: string) => void,
): Promise<string> {
  const stream = driver.stream;
  if (!stream) {
    return execute(driver, bin, options, request);
  }
  const cwd = await ensureCliWorkDir(options.dataDir);
  const user =
    request.jsonSchema && !driver.nativeSchema
      ? appendSchemaInstruction(request.user, request.jsonSchema)
      : request.user;
  const secrets = [request.system, request.user, user].filter((value) => value.length >= 16);
  const scratch = join(cwd, ".yb-cli");
  await mkdir(scratch, { recursive: true });
  const temps: string[] = [];
  let grokHome = "";
  const childEnv: NodeJS.ProcessEnv = { ...options.env };
  const unset: string[] = [];
  const userHome = options.homeDir ?? homedir();
  if (driver.provider === "grok-cli") {
    grokHome = await prepareGrokHome(scratch, userHome);
    Object.assign(childEnv, grokIsolationEnv(grokHome, userHome));
    unset.push(...GROK_UNSET_ENV);
  }
  const ctx: CliBuildContext = {
    cwd,
    model: options.model,
    system: request.system,
    user,
    secrets,
    ...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
  };
  const extract = stream.extractor();
  let raw = "";
  try {
    await prepareImages(request, driver, ctx, scratch, temps);
    if (driver.promptFile) {
      const promptFile = join(scratch, `prompt-${randomUUID()}.txt`);
      await writeFile(promptFile, user, "utf8");
      temps.push(promptFile);
      ctx.promptFile = promptFile;
    }
    if (driver.schemaFile && request.jsonSchema) {
      const schemaFile = join(scratch, `schema-${randomUUID()}.json`);
      await writeFile(schemaFile, JSON.stringify(request.jsonSchema), "utf8");
      temps.push(schemaFile);
      ctx.schemaFile = schemaFile;
    }
    if (driver.lastMessageFile) {
      const lastMessageFile = join(scratch, `last-${randomUUID()}.txt`);
      temps.push(lastMessageFile);
      ctx.lastMessageFile = lastMessageFile;
    }
    if (driver.skillsDir) {
      const skillsDir = join(scratch, "skills");
      await mkdir(skillsDir, { recursive: true });
      ctx.skillsDir = skillsDir;
    }
    const combinedSignal =
      options.signal && request.signal
        ? AbortSignal.any([options.signal, request.signal])
        : (request.signal ?? options.signal);
    const built = stream.args(ctx);
    const result = await runCliProcess({
      bin,
      args: built.args,
      cwd,
      ...(built.stdin !== undefined ? { stdin: built.stdin } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
      env: childEnv,
      ...(unset.length > 0 ? { unset } : {}),
      secrets,
      noOutputTimeoutMessage: cliNoResponseMessage(
        driver.command,
        options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        cliLoginCommand(driver.provider),
      ),
      onStdout: (chunk) => {
        const piece = extract(chunk);
        if (piece === "") return;
        raw += piece;
        onDelta(raw);
      },
    });
    if (looksUnauthenticated(result)) {
      throw cliFailure("auth", driver.loginMessage, result.stderr, secrets);
    }
    if (result.exitCode !== 0) {
      const detail = [result.stderr, result.stdout].filter((v) => v.trim() !== "").join("\n");
      throw cliFailure(
        "server",
        `命令执行失败（退出码 ${result.exitCode}，${bin}）`,
        detail,
        secrets,
      );
    }
    // 流式模式不看 stdout 整体解析：提取出的模型原文就是最终输出。
    const text = raw.trim();
    if (text === "") {
      throw cliProcessFailure("cli", result.stdout, result.stderr, secrets);
    }
    return text;
  } finally {
    const cleanup = temps.map((path) => rm(path, { force: true }));
    if (grokHome !== "") cleanup.push(rm(grokHome, { recursive: true, force: true }));
    await Promise.all(cleanup);
  }
}

export async function createCliBackend(options: CreateCliBackendOptions): Promise<LlmBackend> {
  if (!isCliProvider(options.provider)) {
    throw new LlmRequestError("client", `不是本机订阅 Provider：${options.provider}`);
  }
  const provider: CliProvider = options.provider;
  const driver = cliDriver(provider);
  const lookup = {
    provider,
    ...(options.cliBin !== undefined ? { bin: options.cliBin } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  };
  const located = await locateRunnableCli(lookup);
  if (!located.bin) {
    throw new LlmRequestError(
      "client",
      located.unusable.length > 0
        ? formatUnusableCli(located.unusable)
        : `未找到 ${driver.command} 命令行，请先安装并登录`,
    );
  }
  const bin = located.bin;
  let structuredBin: string | null | undefined;
  const preset = LLM_PRESETS[provider];
  const backend: LlmBackend = {
    id: provider,
    descriptor: {
      provider,
      kind: "cli",
      model: options.model,
      baseUrl: "",
      jsonMode: preset.jsonMode,
      requiresApiKey: false,
    },
    complete(request) {
      return withCliSlot(async () => {
        request.onStart?.();
        if (!request.jsonSchema || provider !== "codex-cli") return execute(driver, bin, options, request);
        try {
          if (structuredBin === undefined) return await execute(driver, bin, options, request);
        } catch (error) {
          if (!(error instanceof UnsupportedCodexSchema)) throw error;
          structuredBin = await compatibleCodex(lookup, bin);
        }
        request.signal?.throwIfAborted();
        // Older pinned clients still accept the schema in the prompt like the other text CLIs.
        return structuredBin ? execute(driver, structuredBin, options, request)
          : execute({ ...driver, nativeSchema: false, schemaFile: false }, bin, options, request);
      });
    },
    ...(driver.stream
      ? {
          completeStream(request: LlmCompleteRequest, onDelta: (cumulative: string) => void) {
            return withCliSlot(() => executeStream(driver, bin, options, request, onDelta));
          },
        }
      : {}),
    test() {
      return runCliConnectionTest((request) => backend.complete(request));
    },
  };
  return backend;
}
