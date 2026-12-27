// Commands on the real checkout are never authorized by the isolated Shell switch.
// The selected project supplies the cwd. The model cannot choose a host path.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MissionError, type MissionRecord, type Operation } from "./types.js";
import { applyFiles, recordWrites, containsSecrets, projectRoot, validateFiles } from "./workspace.js";

export type ProjectAction = Extract<Operation, { tool: "project_shell" | "project_status" | "project_apply" }>;

export function fileBinding(run: MissionRecord) {
  return createHash("sha256").update(JSON.stringify(run.files)).digest("hex");
}

function commandEnvironment() {
  const home = homedir();
  const path = [join(home, ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", process.env.PATH, "/usr/bin", "/bin"]
    .filter(Boolean).join(":");
  // Keep the user's toolchain and SSH agent, never copy daemon keys or startup hooks.
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: path, TMPDIR: tmpdir(), LANG: "en_US.UTF-8",
    TERM: "dumb", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["SSH_AUTH_SOCK", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "DEVELOPER_DIR", "CARGO_HOME"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

async function execute(cwd: string, program: string, args: string[], seconds: number, signal: AbortSignal,
  stream?: (text: string) => void) {
  signal.throwIfAborted();
  return new Promise<{ ok: boolean; output: string }>((resolve, reject) => {
    const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: commandEnvironment() });
    let output = "", timedOut = false, last = 0, sensitive = false;
    const printable = (text = output) => sensitive ? "部分输出包含敏感内容，已隐藏" : text.slice(-11000);
    const collect = (chunk: string) => {
      const combined = (output + chunk).replace(/\x1b\[[\d;]*[A-Za-z]/g, "");
      sensitive ||= containsSecrets(combined);
      output = combined.slice(-32000);
      // A pipe can split a credential across chunks. Only stream complete lines.
      const end = output.lastIndexOf("\n");
      if ((sensitive || end >= 0) && Date.now() - last >= 150) { last = Date.now(); stream?.(printable(output.slice(0, end))); }
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const stop = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, seconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
    function cleanup() { clearTimeout(timer); signal.removeEventListener("abort", stop); }
    child.once("error", () => { cleanup(); reject(new MissionError("无法在所选项目启动命令，请检查项目目录和工具是否可用")); });
    child.once("close", (code, stopped) => {
      cleanup();
      const status = timedOut ? "命令超时，已停止" : stopped ? "命令已停止 · " + stopped : "退出码 " + code;
      resolve({ ok: !timedOut && code === 0, output: status + "\n" + printable() });
    });
  });
}

export async function runInProject(run: MissionRecord, action: ProjectAction, signal: AbortSignal,
  stream: (text: string) => void, ensure: () => void) {
  const root = run.root;
  if (!root || run.invitedBy || run.request.workspace !== "project" || await projectRoot(root, run.rootId) !== root) {
    throw new MissionError("未选择可执行的项目，或项目路径已改变");
  }
  signal.throwIfAborted();
  ensure();
  if (action.tool === "project_status") {
    const git = (args: string[]) => execute(root, "/usr/bin/git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], 20, signal);
    const [branch, head] = await Promise.all([
      git(["status", "--porcelain=v2", "--branch", "--ignore-submodules=all", "--untracked-files=normal"]),
      git(["rev-parse", "--verify", "HEAD"]),
    ]);
    return { ok: branch.ok, output: "本机工作区（未联网更新远端引用）\n" + head.output + "\n" + branch.output };
  }
  if (action.tool === "project_apply") {
    if (!run.files.length || action.binding !== fileBinding(run)) throw new MissionError("暂存内容已变化，请重新检查");
    const invalid = validateFiles(run.files).find(c => !c.ok);
    if (invalid) throw new MissionError(invalid.text);
    await applyFiles(root, run.files, () => { signal.throwIfAborted(); ensure(); }, run.rootId);
    signal.throwIfAborted();
    ensure();
    const paths = run.files.map(f => f.path);
    run.written = [...new Set([...(run.written ?? []), ...paths])];
    recordWrites(run, run.files);
    run.files = [];
    return { ok: true, output: "已写入所选项目，仍需运行相关验证\n" + paths.join("\n") };
  }
  if (action.command.includes("\0")) throw new MissionError("命令含无效字符");
  return execute(root, "/bin/bash", ["--noprofile", "--norc", "-o", "pipefail", "-c", action.command], action.timeout, signal, stream);
}
