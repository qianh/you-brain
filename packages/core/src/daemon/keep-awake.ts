import { spawn, type ChildProcess } from "node:child_process";

const CAFFEINATE_BIN = "/usr/bin/caffeinate";

export interface KeepAwakeChild {
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?: () => void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface KeepAwakeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  enabled?: boolean;
  pid?: number;
  spawnImpl?: (command: string, args: readonly string[]) => KeepAwakeChild;
}

export interface KeepAwakeHandle {
  active: boolean;
  stop(): void;
}

function defaultSpawn(command: string, args: readonly string[]): ChildProcess {
  return spawn(command, [...args], {
    stdio: "ignore",
    detached: false,
  });
}

/**
 * macOS 下通过 `caffeinate -s -w <pid>` 在接通电源时阻止系统空闲休眠（允许屏幕正常熄灭，断电后允许正常休眠），
 * 确保插电息屏后中转连接、T3 与 tty7 终端仍可被其他设备调用。
 * `-w <pid>` 保证 daemon 异常退出时系统自动释放断言，不残留僵尸进程。
 */
export function startKeepAwake(options: KeepAwakeOptions = {}): KeepAwakeHandle {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform !== "darwin" || options.enabled === false || env.YOU_BRAIN_KEEP_AWAKE === "0") {
    return { active: false, stop: () => undefined };
  }

  const pid = options.pid ?? process.pid;
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  let child: KeepAwakeChild | null = null;
  try {
    child = spawnImpl(CAFFEINATE_BIN, ["-s", "-w", String(pid)]);
    child.on("error", () => {
      child = null;
    });
    child.unref?.();
  } catch {
    return { active: false, stop: () => undefined };
  }

  let stopped = false;
  return {
    active: true,
    stop(): void {
      if (stopped) return;
      stopped = true;
      const current = child;
      child = null;
      if (!current) return;
      try {
        current.kill("SIGTERM");
      } catch {
        // 进程已退出时忽略。
      }
    },
  };
}
