// A verification command gets a disposable text snapshot and no daemon environment.
// Structured verification and separately granted Bash calls share the snapshot boundary.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CommandSchema, MissionError, type Operation, type Command, type Evidence, type MissionRecord } from "./types.js";
import { containsSecrets, projectLocation, Workspace } from "./workspace.js";

const seatbelt = "/usr/bin/sandbox-exec";
const bubblewrap = "/usr/bin/bwrap";
function executable() {
  // A desktop launch may lack the PATH set up by the user's login shell.
  const bin = Bun.which("bun") ?? [join(homedir(), ".bun/bin/bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"].find(existsSync);
  if (!bin || !(process.platform === "darwin" && existsSync(seatbelt) ||
    process.platform === "linux" && existsSync(bubblewrap))) return null;
  return realpathSync(bin);
}
export function canRunCommands() { return !!executable(); }

async function snapshot(run: MissionRecord, dest: string, signal: AbortSignal) {
  const ws = new Workspace(run);
  let bytes = 0, scanned = 0, omitted = 0;
  const saved = new Set<string>();
  async function save(path: string, text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > 48 * 1024 * 1024) throw new MissionError("工作区快照超过 48 MB，请缩小项目范围");
    const target = join(dest, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, { flag: "wx", mode: 0o600 });
    saved.add(path);
  }
  // Stage first, so a directory listing limit can never hide a proposed change.
  for (const item of run.files) await save(item.path, await ws.read(item.path));
  const dirs = run.root ? [""] : [];
  for (const prefix of dirs) {
    const listing = await ws.entries(prefix.slice(0, -1) || ".");
    for (const name of listing) {
      signal.throwIfAborted();
      if (++scanned > 8000) throw new MissionError("工作区过大，无法建立完整验证快照");
      const path = prefix + name;
      if (saved.has(path)) continue;
      if (name.endsWith("/")) { dirs.push(path); continue; }
      const text = await ws.read(path).catch(() => null);
      if (text === null) { omitted++; continue; }
      await save(path, text);
    }
  }
  return omitted;
}

function isolation(bin: string, dir: string, modules: string | null, shell = false) {
  if (process.platform === "darwin") {
    const quote = (s: string) => JSON.stringify(s);
    const profile = [
      "(version 1)(deny default)(allow sysctl-read)(allow file-read-metadata)",
      shell ? '(allow process-fork)(allow process-exec (subpath "/bin") (subpath "/usr/bin") (literal ' + quote(bin) + '))' :
        "(allow process-exec (literal " + quote(bin) + "))",
      shell ? '(allow file-read* (subpath "/bin") (subpath "/usr/bin") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/fd"))' : "",
      '(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/System/Library")',
      '(literal "/dev/urandom") (literal "/dev/random") (literal ' + quote(bin) + ")",
      modules ? "(subpath " + quote(modules) + ")" : "", "(subpath " + quote(dir) + "))",
      '(allow file-write* (literal "/dev/null") (subpath ' + quote(dir) + "))",
    ].join("\n");
    return [seatbelt, "-p", profile, shell ? "/bin/bash" : bin];
  }
  return [bubblewrap, "--die-with-parent", "--unshare-all", "--new-session", "--proc", "/proc", "--dev", "/dev",
    ...["/usr/lib", "/lib", "/lib64", ...(shell ? ["/bin", "/usr/bin"] : []), bin, ...(modules ? [modules] : [])].filter(p => existsSync(p)).flatMap(p => ["--ro-bind", p, p]),
    "--bind", dir, dir, "--chdir", dir, "--", shell ? "/bin/bash" : bin];
}

function launch(args: string[], cwd: string, signal: AbortSignal, timeout = 60000,
  stream?: (text: string) => void, bin?: string): Promise<{ output: string; ok: boolean }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(args[0]!, args.slice(1), {
      cwd, env: { ...(bin ? { PATH: "/usr/bin:/bin:" + dirname(bin) } : {}), HOME: cwd, TMPDIR: cwd, TMP: cwd, CI: "1", NO_COLOR: "1", BUN_INSTALL_CACHE_DIR: join(cwd, ".cache") },
      stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let output = "", timedOut = false;
    const cleanOutput = () => {
      const text = output.replaceAll(cwd, ".").replace(/\x1B\[[0-9;]*m/g, "");
      return containsSecrets(text) ? "输出疑似包含敏感内容，已隐藏" : text.slice(-6000);
    };
    let last = 0;
    const collect = (data: Buffer) => {
      output = (output + data.toString()).slice(-24000);
      if (stream && Date.now() - last > 250) {
        last = Date.now();
        stream(cleanOutput());
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const kill = () => {
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    signal.addEventListener("abort", kill, { once: true });
    child.once("error", reject);
    child.once("close", (code, reason) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      const status = timedOut ? "超时" : "退出 " + (code ?? reason);
      if (bin && child.pid) {
        // A descendant that closed its pipes must not survive the command.
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
      }
      resolve({ ok: !timedOut && code === 0, output: status + "\n" + cleanOutput() });
    });
  });
}

export async function runCommand(run: MissionRecord, input: Command, signal: AbortSignal): Promise<Evidence> {
  const start = Date.now();
  const { kind, path } = CommandSchema.parse(input);
  const bin = executable();
  if (!bin) throw new MissionError("需要本机 Bun 和可用的系统沙箱");
  if (path) await new Workspace(run).read(path);
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ub-check-")));
  try {
    const omitted = await snapshot(run, dir, signal);
    const mod = run.root ? join(run.root, "node_modules") : null;
    const modules = mod && await realpath(mod).catch(() => null) === mod ? mod : null;
    if (modules) await symlink(modules, join(dir, "node_modules"), "dir");
    const params = kind === "test" ? ["test", ...(path ? ["./" + path] : [])]
      : kind === "build" ? ["build", "./" + path, "--outdir", "./.out"]
      : kind === "typecheck" ? ["./node_modules/typescript/lib/tsc.js", "--noEmit"] : ["./" + path];
    const result = await launch([...isolation(bin, dir, modules), ...params], dir, signal);
    signal.throwIfAborted();
    if (omitted) result.output = "快照跳过 " + omitted + " 个不可读或非文本文件\n" + result.output;
    return { label: "bun " + params.join(" "), ...result, duration: Date.now() - start };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function runShell(run: MissionRecord, step: Extract<Operation, { tool: "shell" }>,
  signal: AbortSignal, stream: (text: string) => void) {
  const bin = executable();
  if (!bin || !existsSync("/bin/bash") || !run.request.shell) throw new MissionError("本机未开放隔离 Shell");
  if (step.background && step.outputs.length) throw new MissionError("后台命令不允许改写暂存区");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ub-bash-")));
  try {
    const omitted = await snapshot(run, dir, signal);
    const mod = run.root ? join(run.root, "node_modules") : null;
    const modules = mod && await realpath(mod).catch(() => null) === mod ? mod : null;
    if (modules) await symlink(modules, join(dir, "node_modules"), "dir");
    const sandbox = new Workspace({ ...run, root: dir, rootId: (await projectLocation(dir)).rootId, files: [] });
    const before = await Promise.all(step.outputs.map(p => sandbox.read(p).catch(() => null)));
    const version = run.version;
    const result = await launch([...isolation(bin, dir, modules, true), "--noprofile", "--norc", "-o", "pipefail", "-c",
      "ulimit -f 65536; ulimit -n 128; " + step.command], dir, signal, step.timeout * 1000, stream, bin);
    signal.throwIfAborted();
    if (omitted) result.output = "快照跳过 " + omitted + " 个不可读或非文本文件\n" + result.output;
    if (result.ok && step.outputs.length) {
      const local = { ...run, files: structuredClone(run.files) };
      const workspace = new Workspace(local);
      for (const [i, path] of step.outputs.entries()) {
        const content = await sandbox.read(path);
        await workspace.accept({ path, original: before[i] ?? null, content });
      }
      signal.throwIfAborted();
      if (run.version !== version) throw new MissionError("指令已变更，未接收命令产物");
      run.files = local.files;
      result.output += "\n已暂存 " + step.outputs.join(", ");
    }
    return result;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
