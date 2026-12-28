import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Any shell can attach using these addresses. No shell owns the server process.
export interface HerdrSession {
  readonly ownerId: string;
  readonly name: string;
  readonly socket: string;
  readonly legacySocket: string;
  readonly binDir?: string;
}

export interface HerdrProvider {
  connect(): Promise<HerdrSession>;
}

interface Options {
  dataDir: string;
  homeDir: string;
  binDir: string;
  env: NodeJS.ProcessEnv;
  ownerId: () => string;
}

interface StagedBinary {
  readonly dir: string;
  readonly exe: string;
  readonly build: string;
}

interface CoreStamp {
  readonly build: string;
  readonly pid: number;
}

export function herdrEnvironment(session: HerdrSession): NodeJS.ProcessEnv {
  return {
    HC_SESSION: session.name,
    HC_SOCKET: session.socket,
    HERDR_SESSION: session.name,
    HERDR_SOCKET_PATH: session.legacySocket,
    ...(session.binDir ? { HC_INSTALL_DIR: session.binDir } : {}),
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeAtomic(target: string, bytes: Buffer | string, mode: number): void {
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function readStamp(path: string): CoreStamp | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const build = (raw as { build?: unknown }).build;
    const pid = (raw as { pid?: unknown }).pid;
    if (typeof build !== "string" || !build) return null;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    return { build, pid };
  } catch {
    return null;
  }
}

function tryWriteStamp(path: string, stamp: CoreStamp): boolean {
  try {
    writeAtomic(path, JSON.stringify(stamp), 0o600);
    return true;
  } catch (error) {
    console.warn("[herdr] 写入 Herdr Core 标记失败，下次连接将重新核验", error);
    return false;
  }
}

async function readCorePid(exe: string, cwd: string, env: NodeJS.ProcessEnv): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(exe, ["server", "status", "--json"], { cwd, env, timeout: 4_000 });
    const parsed = JSON.parse(stdout) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}

function childEnv(session: HerdrSession, stagedDir: string, homeDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...herdrEnvironment(session), HOME: homeDir };
  for (const key of ["USER", "LANG", "LC_ALL", "SHELL", "TMPDIR", "TERM", "XDG_CONFIG_HOME",
    "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK"]) {
    if (env[key]) child[key] = env[key];
  }
  child.PATH = [stagedDir, join(homeDir, ".local/bin"), join(homeDir, ".cargo/bin"),
    "/opt/homebrew/bin", "/usr/local/bin", env.PATH].filter(Boolean).join(delimiter);
  return child;
}

// A crashed Core may leave its socket behind. A connection with no commands
// is also how the bundled client checks whether the server is still there.
function answers(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const finish = (alive: boolean) => {
      socket.destroy();
      resolve(alive);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_500, () => finish(false));
  });
}

export class HerdrRuntime implements HerdrProvider {
  readonly #options: Options;
  #pending: { ownerId: string; promise: Promise<HerdrSession> } | undefined;
  #active: { session: HerdrSession; build?: string; pid?: number; checked: number } | undefined;
  #health: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: Options) {
    this.#options = options;
  }

  static locate(staticDir?: string): string {
    if (staticDir && resolve(staticDir) !== resolve("apps/web/dist")) return resolve(staticDir, "../herdr-core");
    const dir = resolve("dist/herdr-core");
    const previous = resolve("dist/alma/herdr-core");
    return !existsSync(join(dir, "herdr-core")) && existsSync(join(previous, "herdr-core")) ? previous : dir;
  }

  // Stage herdr-core into a stable per-user directory so replacing U-Brain.app
  // does not change its inode and break holder/core build identity checks.
  #stageBinary(): StagedBinary | undefined {
    const { dataDir, binDir } = this.#options;
    const srcExe = join(binDir, "herdr-core");
    if (!existsSync(srcExe)) return undefined;
    const stableDir = join(dataDir, "herdr-core");
    mkdirSync(stableDir, { recursive: true, mode: 0o700 });
    const dirInfo = lstatSync(stableDir);
    if (!dirInfo.isDirectory() || (process.getuid && dirInfo.uid !== process.getuid()) || (dirInfo.mode & 0o077)) {
      throw new Error("Herdr Core 运行目录权限异常");
    }
    const stableExe = join(stableDir, "herdr-core");
    const srcBytes = readFileSync(srcExe);
    const srcHash = sha256(srcBytes);
    if (resolve(srcExe) !== resolve(stableExe)) {
      let same = false;
      try {
        const info = lstatSync(stableExe);
        if (info.isFile() && info.size === srcBytes.length) {
          same = sha256(readFileSync(stableExe)) === srcHash;
          if (same && (info.mode & 0o100) === 0) chmodSync(stableExe, 0o700);
        }
      } catch {
        same = false;
      }
      if (!same) {
        writeAtomic(stableExe, srcBytes, 0o700);
      }
      for (const extra of ["LICENSE", "THIRD-PARTY-NOTICES"]) {
        const srcExtra = join(binDir, extra);
        const dstExtra = join(stableDir, extra);
        if (!existsSync(srcExtra)) continue;
        try {
          const bytes = readFileSync(srcExtra);
          const keep = existsSync(dstExtra) && lstatSync(dstExtra).isFile() && sha256(readFileSync(dstExtra)) === sha256(bytes);
          if (!keep) writeAtomic(dstExtra, bytes, 0o600);
        } catch {
          // Non-fatal: license notices are optional metadata.
        }
      }
    }
    const st = statSync(stableExe);
    return {
      dir: stableDir,
      exe: stableExe,
      build: `${st.dev}:${st.ino}:${st.size}:${srcHash}`,
    };
  }

  // Frozen compatibility seed. The directory need not exist. Changing the shell
  // or moving its actual profile must not change the address of existing panes.
  #session(ownerId: string, stagedBinDir?: string): HerdrSession {
    const { dataDir, homeDir, env } = this.#options;
    const seed = join(dataDir, "missions", "alma", ownerId);
    const name = "ubm-" + createHash("sha256").update(seed).digest("hex").slice(0, 14);
    let dir = join(homeDir, ".config", "ubm");
    // Allow space for the longer holder socket in macOS sockaddr_un.
    if (Buffer.byteLength(join(dir, name + ".holder.00000000.sock")) > 100) {
      dir = "/tmp/ubm-" + process.getuid?.();
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
      throw new Error("Herdr Core 会话目录权限异常");
    }
    return {
      ownerId, name,
      socket: join(dir, name + ".sock"),
      legacySocket: join(env.XDG_CONFIG_HOME || join(homeDir, ".config"), "herdr", "sessions", name, "herdr.sock"),
      ...(stagedBinDir ? { binDir: stagedBinDir } : {}),
    };
  }

  async connect(): Promise<HerdrSession> {
    if (this.#closed) throw new Error("Herdr 服务已关闭");
    const ownerId = this.#options.ownerId();
    const active = this.#active;
    // Phone API calls share a connection check. Only the daemon launches Core.
    if (active?.session.ownerId === ownerId && Date.now() - active.checked < 30_000 &&
        existsSync(active.session.socket)) return active.session;
    if (this.#pending?.ownerId === ownerId) return this.#pending.promise;
    const promise = this.#ensure(ownerId);
    this.#pending = { ownerId, promise };
    try {
      return await promise;
    } finally {
      if (this.#pending?.promise === promise) this.#pending = undefined;
    }
  }

  async #ensure(ownerId: string): Promise<HerdrSession> {
    const staged = this.#stageBinary();
    const { homeDir, env } = this.#options;
    const active = this.#active;
    if (active?.session.ownerId === ownerId && active.build === staged?.build && existsSync(active.session.socket)) {
      const alive = await answers(active.session.socket);
      if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
      if (alive) {
        if (!staged) {
          active.checked = Date.now();
          return active.session;
        }
        const envForCheck = childEnv(active.session, staged.dir, homeDir, env);
        const runningPid = await readCorePid(staged.exe, homeDir, envForCheck);
        if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
        if (active.pid !== undefined && runningPid === active.pid) {
          active.checked = Date.now();
          return active.session;
        }
      }
    }
    this.#release();
    const session = this.#session(ownerId, staged?.dir);
    let started = false;
    let verifiedPid: number | undefined;
    if (staged) {
      const child = childEnv(session, staged.dir, homeDir, env);
      const stampPath = join(staged.dir, `${session.name}.build.json`);
      const wasAlive = existsSync(session.socket) && await answers(session.socket);
      if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
      if (wasAlive) {
        const runningPid = await readCorePid(staged.exe, homeDir, child);
        if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
        const stamp = readStamp(stampPath);
        const matches = stamp !== null && runningPid !== undefined &&
          stamp.build === staged.build && stamp.pid === runningPid;
        if (matches) {
          started = true;
          verifiedPid = runningPid;
        } else {
          // Core is running from a stale binary/inode (e.g. pre-staging .app or upgraded herdr-core).
          // 'server restart' switches core to the staged binary while keeping running programs alive.
          let restarted = false;
          try {
            await execFileAsync(staged.exe, ["server", "restart"], { cwd: homeDir, env: child, timeout: 10_000 });
            restarted = true;
          } catch {
            // Only fall back to 'server start' if the old core actually stopped;
            // never let an idempotent 'start' mask a failed restart of a stale core.
            const stillAlive = existsSync(session.socket) && await answers(session.socket);
            if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
            if (!stillAlive) {
              try {
                await execFileAsync(staged.exe, ["server", "start"], { cwd: homeDir, env: child, timeout: 8_000 });
                restarted = true;
              } catch {
                console.warn("[herdr] Herdr Core 重启失败，下一次连接时会重试");
              }
            } else {
              console.warn("[herdr] Herdr Core 重启失败且旧进程仍在运行，下一次连接时会重试");
            }
          }
          if (restarted && existsSync(session.socket)) {
            const nextPid = await answers(session.socket) ? await readCorePid(staged.exe, homeDir, child) : undefined;
            if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
            const replaced = nextPid !== undefined && (runningPid === undefined || nextPid !== runningPid);
            if (replaced) {
              started = true;
              if (tryWriteStamp(stampPath, { build: staged.build, pid: nextPid })) {
                verifiedPid = nextPid;
              }
            } else {
              console.warn("[herdr] Herdr Core 重启后未确认切换到新进程，下一次连接时会重试");
            }
          }
        }
      } else {
        // 'server start' is idempotent, including after a U-Brain restart.
        try {
          await execFileAsync(staged.exe, ["server", "start"], { cwd: homeDir, env: child, timeout: 8_000 });
          started = true;
        } catch {
          // Keep chats available and the shell pinned to this private socket.
          console.warn("[herdr] Herdr Core 未能启动，下一次连接时会重试");
        }
        if (started && existsSync(session.socket)) {
          const nextPid = await answers(session.socket) ? await readCorePid(staged.exe, homeDir, child) : undefined;
          if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
          if (nextPid !== undefined && tryWriteStamp(stampPath, { build: staged.build, pid: nextPid })) {
            verifiedPid = nextPid;
          }
        }
      }
    }
    if (this.#closed || ownerId !== this.#options.ownerId()) throw new Error("Herdr 会话已变化");
    if (started && existsSync(session.socket)) {
      this.#release();
      this.#active = {
        session,
        ...(staged ? { build: staged.build } : {}),
        ...(verifiedPid !== undefined ? { pid: verifiedPid } : {}),
        checked: Date.now(),
      };
      // Reconnect clients even if the UI stays open through a Core failure.
      // Never launch a background session for a newly selected account.
      this.#health = setInterval(() => {
        if (ownerId !== this.#options.ownerId()) return this.#release();
        void this.connect().catch(() => {});
      }, 5_000);
      this.#health.unref();
    }
    return session;
  }

  #release(): void {
    if (this.#health) clearInterval(this.#health);
    this.#health = undefined;
    this.#active = undefined;
  }

  close(): void {
    this.#closed = true;
    // Core and its terminals survive UI changes and daemon restarts.
    this.#release();
  }
}
