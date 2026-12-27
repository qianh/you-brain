// Launch the same Go + Node backend used by Alma's native desktop app. Its
// WebAssembly client is built from desktop-native, not from U-Brain's layout.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, lstatSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { MissionError, type MissionPorts } from "./types.js";
import { createAlmaModels } from "./alma-models.js";

async function reservePort() {
  const socket = createServer();
  return new Promise<number>((yes, no) => {
    socket.once("error", no);
    socket.listen(0, "127.0.0.1", () => {
      const addr = socket.address();
      socket.close(() => addr && typeof addr !== "string" ? yes(addr.port) : no(new Error("port")));
    });
  });
}

export class AlmaRuntime {
  private active: { owner: string; child: ChildProcess; ready: Promise<string>; env: NodeJS.ProcessEnv; native?: ChildProcess; models: ReturnType<typeof createAlmaModels>; cleanup(): void } | undefined;
  private boot: Promise<void> = Promise.resolve();
  constructor(private dataDir: string, private owner: () => string, private root: string, private ports?: MissionPorts) {}
  static locate(staticDir?: string) {
    const app = "Alma.app/Contents/Resources/alma-server";
    if (!staticDir || resolve(staticDir) === resolve("apps/web/dist")) return resolve("dist/alma", app);
    return resolve(staticDir, "..", app);
  }
  get available() {
    return ["lib/server.mjs","resources/web/index.html","go/alma-server","runtime/node"]
      .every(name => existsSync(join(this.root, name)));
  }
  stop() {
    const active = this.active;
    this.active = undefined;
    active?.cleanup();
    if (active && active.child.exitCode === null) active.child.kill("SIGTERM");
  }
  async refreshModels() {
    const entry = this.active;
    if (entry?.owner !== this.owner() || !entry.models) return;
    const origin = await entry.ready;
    if (this.active === entry) await entry.models.sync(origin);
  }
  async open(native = false) {
    if (!this.available) throw new MissionError("未找到 Alma 运行组件，请检查执行设备的安装包");
    const owner = this.owner();
    const run = async () => {
      if (owner !== this.owner()) throw new MissionError("账号已切换");
      if (this.active?.owner === owner) return;
      this.stop();
      const data = join(this.dataDir, "missions", "alma", owner);
      mkdirSync(data, { recursive:true, mode:0o700 });
      const port = await reservePort();
      if (owner !== this.owner()) throw new MissionError("账号已切换");
      const bin = join(this.root, "runtime/node");
      const env: NodeJS.ProcessEnv = {};
      for (const key of ["HOME","USER","LANG","LC_ALL","SHELL","TMPDIR","TERM","XDG_CONFIG_HOME","DISPLAY","WAYLAND_DISPLAY","XDG_RUNTIME_DIR","SSH_AUTH_SOCK"]) {
        if (process.env[key]) env[key] = process.env[key];
      }
      env.PATH = [join(homedir(),".local/bin"),join(homedir(),".cargo/bin"),"/opt/homebrew/bin","/usr/local/bin",process.env.PATH].filter(Boolean).join(delimiter);
      const name = "ubm-" + createHash("sha256").update(data).digest("hex").slice(0,14);
      const socket = join(env.XDG_CONFIG_HOME || join(homedir(),".config"),"herdr/sessions",name,"herdr.sock");
      const core = resolve(this.root, "../../../../herdr-core");
      const hc = join(core, "herdr-core");
      let stateRoot = join(homedir(),".config","ubm");
      // macOS also creates a longer .holder.<id>.sock beside the main socket.
      if (Buffer.byteLength(join(stateRoot, name + ".holder.00000000.sock")) > 100) {
        stateRoot = "/tmp/ubm-" + process.getuid?.();
        mkdirSync(stateRoot, {recursive:true,mode:0o700});
        const info = lstatSync(stateRoot);
        if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077))
          throw new MissionError("Herdr Core 临时目录权限异常");
      }
      const parent = this.ports?.almaParent?.();
      if (parent && /^http:\/\/127\.0\.0\.1:\d+$/.test(parent)) env.UBRAIN_PARENT_ORIGIN = parent;
      env.UBRAIN_ALMA_SESSION = name;
      env.HC_SESSION = name;
      env.HC_SOCKET = join(stateRoot,name + ".sock");
      env.ALMA_USER_DATA_DIR = data;
      env.ALMA_NATIVE_PREFS = join(data, "ui-prefs.json");
      if (existsSync(hc)) {
        mkdirSync(stateRoot, { recursive:true, mode:0o700 });
        env.PATH = core + delimiter + env.PATH;
        env.HC_INSTALL_DIR = core;
        // The daemon owns persistent terminals and can outlive the window.
        // Alma's setup screen still handles a failed/missing installation.
        await promisify(execFile)(hc, ["server","start"], { cwd:homedir(), env, timeout:8000 }).catch(() => {});
      }
      if (owner !== this.owner()) throw new MissionError("账号已切换");
      Object.assign(env, {
        ALMA_PORT:String(port), ALMA_DATA_DIR:data, ALMA_NODE_BIN:bin,
        ALMA_NODE_SERVER:join(this.root,"lib/server.mjs"), ALMA_APP_PATH:this.root,
        ALMA_RESOURCES_PATH:join(this.root,"resources"), ALMA_WEB_DIR:join(this.root,"resources/web"),
        ALMA_NATIVE_BUNDLE:"1", ALMA_TOOL_APPROVAL:"ask", ALMA_STDIN_WATCHDOG:"1",
        HERDR_SESSION:name, HERDR_SOCKET_PATH:socket,
      });
      const child = spawn(join(this.root, "go/alma-server"), [], { cwd:data, env, stdio:["pipe","ignore","ignore"] });
      let exited = false;
      const models = this.ports && createAlmaModels(this.ports, () => owner === this.owner() && child === this.active?.child);
      const cleanup = () => {
        models?.stop();
        if (timer) clearInterval(timer);
        if (current.native && current.native.exitCode === null) current.native.kill("SIGTERM");
      };
      const timer = setInterval(() => { if (owner !== this.owner() && this.active?.child === child) this.stop(); }, 1000);
      timer.unref();
      const closed = () => {
        exited = true;
        if (this.active?.child === child) { this.active = undefined; cleanup(); }
      };
      child.once("error", closed);
      child.once("exit", closed);
      const ready = (async () => {
        const origin = "http://127.0.0.1:" + port;
        for (let i = 0; i < 120; i++) {
          await wait(125);
          if (exited || this.active?.child !== child || owner !== this.owner()) break;
          try {
            const health = await fetch(origin + "/api/health", {redirect:"error",signal:AbortSignal.timeout(900)});
            if (health.ok && (await health.json() as {status?:string}).status === "ok") {
              const index = await fetch(origin + "/", {redirect:"error",signal:AbortSignal.timeout(1500)});
              if (index.ok && (await index.text()).includes("WebAssembly.instantiateStreaming")) {
                await models?.sync(origin).catch(() => {});
                return origin;
              }
            }
          } catch { /* The Node child loads the native modules on first launch. */ }
        }
        if (this.active?.child === child) this.stop();
        throw new MissionError("Alma 启动未完成，请重试");
      })();
      const current: NonNullable<AlmaRuntime["active"]> = { owner, child, ready, env, models, cleanup };
      this.active = current;
    };
    const launch = this.boot.then(run);
    this.boot = launch.catch(() => {});
    await launch;
    const current = this.active;
    if (!current || current.owner !== owner) throw new MissionError("Alma 已退出");
    const origin = await current.ready;
    if (current !== this.active || owner !== this.owner()) throw new MissionError("Alma 会话已变化");
    if (native) {
      const exe = resolve(this.root, "../../MacOS/Alma");
      if (!existsSync(exe)) throw new MissionError("未找到 Alma 原生窗口");
      if (current.native?.pid && current.native.exitCode === null) {
        await promisify(execFile)("/usr/bin/open", [resolve(this.root, "../../..")]);
      } else {
        const child = spawn(exe, [], {
          env: { ...current.env, UBRAIN_ALMA_ORIGIN:origin }, cwd:homedir(), stdio:"ignore",
        });
        current.native = child;
        await new Promise<void>((yes,no) => {
          child.once("spawn", yes);
          child.once("error", () => no(new MissionError("无法启动 Alma 原生窗口")));
        });
      }
    }
    return origin;
  }
}
