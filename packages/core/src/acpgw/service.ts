import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { isExecutable } from "../llm/cli/locate.js";
import { HttpError } from "../http/handlers.js";
import type {
  AcpgwModelsView,
  AcpgwStagesInput,
  AcpgwStateView,
  AcpgwStatusResponse,
} from "../http/types.js";

/** `acpgw config state|models|save` 从这个版本起才有；更早的版本会把 `config` 当成打开网页。 */
export const ACPGW_MIN_VERSION = "0.3.6";
export const ACPGW_UPDATE_COMMAND = "npm install -g --prefix ~/.local git+ssh://git@github.com/qianh/acpgw.git";

/** 读模型列表要真的启动对应的 CLI，慢的要一两分钟。 */
const MODELS_TIMEOUT_MS = 150_000;
const QUICK_TIMEOUT_MS = 20_000;
const MAX_PROBES = 2;

export interface AcpgwRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type AcpgwRunner = (
  bin: string,
  args: readonly string[],
  options: { input?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<AcpgwRunResult>;

export interface AcpgwService {
  status(): Promise<AcpgwStatusResponse>;
  models(agent: string, model: string, refresh: boolean): Promise<AcpgwModelsView>;
  save(stages: AcpgwStagesInput): Promise<AcpgwStateView>;
}

export function locateAcpgw(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const configured = env.YOU_BRAIN_ACPGW_BIN?.trim();
  if (configured) return isExecutable(configured) ? configured : null;
  const dirs = [...(env.PATH ?? "").split(delimiter), join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) {
    if (dir.trim() === "") continue;
    const candidate = join(dir, "acpgw");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** 按数字逐段比较 `0.3.10` 这类版本号。 */
export function versionAtLeast(version: string, minimum: string): boolean {
  const parts = (value: string): number[] => value.trim().split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(version);
  const b = parts(minimum);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

/** 输出上限：状态和模型列表都只有几十 KB，超过说明出了问题，不再继续收。 */
const MAX_OUTPUT = 2 * 1024 * 1024;

/** 结束 acpgw 所在的整个进程组；进程号未知时不动，免得 `kill(-0)` 打到 daemon 自己的进程组。 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // 已经退出。
    }
  }
}

export const runAcpgw: AcpgwRunner = (bin, args, { input, timeoutMs, env }) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(bin, [...args], {
      detached: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(env ? { env } : {}),
    });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      // 先 SIGTERM，让 acpgw 收拾它启动的 CLI 和临时目录；不退出再强制结束。
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid, "SIGKILL"), 3_000).unref();
      stderr += `\n超过 ${Math.round(timeoutMs / 1000)} 秒没有完成`;
      finish(null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-4000)));
    child.on("error", (error) => {
      stderr += error.message;
      finish(null);
    });
    child.on("close", (code) => finish(code));
    if (input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });

/** 后台服务的 PATH 常常很短；补上常见的安装目录，acpgw 才能找到各家 CLI 和 Node。 */
export function acpgwEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return { ...env, HOME: env.HOME ?? home, PATH: dirs.join(delimiter) };
}

/** acpgw 的报错形如 `acpgw：阶段 plan 的设置无效：…`，去掉前缀给页面直接显示。 */
function lastLine(result: AcpgwRunResult): string {
  return result.stderr.trim().split("\n").filter(Boolean).pop()?.replace(/^acpgw：/u, "") || `退出码 ${result.code}`;
}

function failure(result: AcpgwRunResult): HttpError {
  const message = lastLine(result);
  return result.code === 2 ? new HttpError(400, "INVALID_INPUT", message) : new HttpError(502, "ACPGW_FAILED", message);
}

function parse<T>(result: AcpgwRunResult): T {
  if (result.code !== 0) throw failure(result);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new HttpError(502, "ACPGW_FAILED", "acpgw 返回的不是 JSON");
  }
}

/**
 * 通过 acpgw 自己的命令读写它的阶段设置，校验和保存规则都留在 acpgw 里。
 * 模型列表要启动对应的 CLI，所以按 agent + 模型缓存，并限制同时启动的数量。
 */
export function createAcpgwService({
  locate = () => locateAcpgw(),
  run = runAcpgw,
  env,
}: { locate?: () => string | null; run?: AcpgwRunner; env?: NodeJS.ProcessEnv } = {}): AcpgwService {
  const cache = new Map<string, Promise<AcpgwModelsView>>();
  const queue: (() => Promise<unknown>)[] = [];
  let running = 0;
  let checked: { bin: string; version: string } | undefined;

  const next = (): void => {
    if (running >= MAX_PROBES) return;
    const job = queue.shift();
    if (!job) return;
    running += 1;
    void job()
      .catch(() => undefined)
      .finally(() => {
        running -= 1;
        next();
      });
  };

  /** 找到 acpgw 并确认版本够新；旧版本会把 `config` 当成打开网页，不能直接调用。 */
  async function ready(): Promise<{ bin: string } | { missing: AcpgwStatusResponse }> {
    const bin = locate();
    if (!bin) return { missing: { installed: false, minVersion: ACPGW_MIN_VERSION, updateCommand: ACPGW_UPDATE_COMMAND } };
    if (checked?.bin !== bin || !versionAtLeast(checked.version, ACPGW_MIN_VERSION)) {
      const result = await run(bin, ["--version"], { timeoutMs: QUICK_TIMEOUT_MS, ...(env ? { env } : {}) });
      // 运行失败（比如找不到 Node）不是版本旧，报出原因，不要让人去更新。
      if (result.code !== 0) throw new HttpError(502, "ACPGW_FAILED", `acpgw 无法运行：${lastLine(result)}`);
      checked = { bin, version: result.stdout.trim() };
    }
    if (!versionAtLeast(checked.version, ACPGW_MIN_VERSION)) {
      return {
        missing: {
          installed: true,
          outdated: true,
          ...(checked.version ? { version: checked.version } : {}),
          minVersion: ACPGW_MIN_VERSION,
          updateCommand: ACPGW_UPDATE_COMMAND,
        },
      };
    }
    return { bin };
  }

  async function binOrThrow(): Promise<string> {
    const found = await ready();
    if ("missing" in found) {
      throw new HttpError(503, "ACPGW_UNAVAILABLE", found.missing.installed ? `acpgw 需要更新到 ${ACPGW_MIN_VERSION} 或更高` : "这台机器没有安装 acpgw");
    }
    return found.bin;
  }

  return {
    async status() {
      const found = await ready();
      if ("missing" in found) return found.missing;
      const state = parse<AcpgwStateView>(await run(found.bin, ["config", "state"], { timeoutMs: QUICK_TIMEOUT_MS, ...(env ? { env } : {}) }));
      return { installed: true, ...(checked ? { version: checked.version } : {}), minVersion: ACPGW_MIN_VERSION, updateCommand: ACPGW_UPDATE_COMMAND, state };
    },
    async models(agent, model, refresh) {
      const bin = await binOrThrow();
      const key = `${agent}\n${model}`;
      if (refresh) cache.delete(key);
      const cached = cache.get(key);
      if (cached) return cached;
      // 用 `--model=…` 和 `--`，以“-”开头的值也不会被当成选项。
      const args = ["config", "models", ...(model ? [`--model=${model}`] : []), "--", agent];
      const promise = new Promise<AcpgwModelsView>((resolve, reject) => {
        queue.push(() =>
          run(bin, args, { timeoutMs: MODELS_TIMEOUT_MS, ...(env ? { env } : {}) })
            .then((result) => parse<AcpgwModelsView>(result))
            .then(resolve, reject),
        );
        next();
      });
      cache.set(key, promise);
      // 失败不缓存：登录或装好 CLI 后再读就能拿到。只删自己这一份，不碰刷新后放进去的新结果。
      const forget = (): void => {
        if (cache.get(key) === promise) cache.delete(key);
      };
      promise.then((value) => value.ok || forget(), forget);
      return promise;
    },
    async save(stages) {
      const bin = await binOrThrow();
      return parse<AcpgwStateView>(await run(bin, ["config", "save"], { input: JSON.stringify(stages), timeoutMs: QUICK_TIMEOUT_MS, ...(env ? { env } : {}) }));
    },
  };
}
