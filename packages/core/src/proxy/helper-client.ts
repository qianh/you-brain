import { stat } from "node:fs/promises";
import { createConnection } from "node:net";

export const PROXY_HELPER_SOCKET = "/var/run/you-brain-proxy-helper.sock";
export const PROXY_HELPER_PLIST = "/Library/LaunchDaemons/ai.you-brain.proxy-helper.plist";
export const PROXY_HELPER_BIN = "/usr/local/libexec/you-brain-proxy-helper";

export interface HelperStatus {
  ok: boolean;
  running: boolean;
  pid: number | null;
  configPath: string | null;
  dnsManaged: boolean;
  error?: string;
}

export interface HelperStartRequest {
  binaryPath: string;
  configPath: string;
  manageDns: boolean;
}

export async function isProxyHelperInstalled(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await stat(PROXY_HELPER_PLIST);
    await stat(PROXY_HELPER_BIN);
    return true;
  } catch {
    return false;
  }
}

export function sendHelperCommand<T extends Record<string, unknown>>(
  payload: Record<string, unknown>,
  socketPath = PROXY_HELPER_SOCKET,
  timeoutMs = 8_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buffer = "";
    let settled = false;

    const finish = (err: Error | null, data?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(data as T);
    };

    const timer = setTimeout(() => {
      finish(new Error("proxy helper IPC timeout"));
    }, timeoutMs);

    sock.on("connect", () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });

    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        try {
          finish(null, JSON.parse(line) as T);
        } catch (err) {
          finish(new Error(`invalid helper response: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
    });

    sock.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    sock.on("end", () => {
      if (!settled) {
        if (buffer.trim()) {
          try {
            finish(null, JSON.parse(buffer.trim()) as T);
          } catch (err) {
            finish(new Error(`invalid helper response: ${err instanceof Error ? err.message : String(err)}`));
          }
        } else {
          finish(new Error("proxy helper closed connection without response"));
        }
      }
    });
  });
}

export async function queryHelperStatus(socketPath = PROXY_HELPER_SOCKET): Promise<HelperStatus | null> {
  if (process.platform !== "darwin") return null;
  try {
    const res = await sendHelperCommand<Record<string, unknown>>({ action: "status" }, socketPath, 2_000);
    return {
      ok: Boolean(res.ok),
      running: Boolean(res.running),
      pid: typeof res.pid === "number" ? res.pid : null,
      configPath: typeof res.configPath === "string" ? res.configPath : null,
      dnsManaged: Boolean(res.dnsManaged),
      ...(typeof res.error === "string" ? { error: res.error } : {}),
    };
  } catch {
    return null;
  }
}

export async function helperStart(req: HelperStartRequest, socketPath = PROXY_HELPER_SOCKET): Promise<HelperStatus> {
  const res = await sendHelperCommand<Record<string, unknown>>(
    {
      action: "start",
      binaryPath: req.binaryPath,
      configPath: req.configPath,
      manageDns: req.manageDns,
    },
    socketPath,
    15_000,
  );
  if (!res.ok) {
    throw new Error(typeof res.error === "string" ? res.error : "proxy helper start failed");
  }
  return {
    ok: true,
    running: Boolean(res.running),
    pid: typeof res.pid === "number" ? res.pid : null,
    configPath: typeof res.configPath === "string" ? res.configPath : null,
    dnsManaged: Boolean(res.dnsManaged),
  };
}

export async function helperReload(req: HelperStartRequest, socketPath = PROXY_HELPER_SOCKET): Promise<HelperStatus> {
  const res = await sendHelperCommand<Record<string, unknown>>(
    {
      action: "reload",
      binaryPath: req.binaryPath,
      configPath: req.configPath,
      manageDns: req.manageDns,
    },
    socketPath,
    15_000,
  );
  if (!res.ok) {
    throw new Error(typeof res.error === "string" ? res.error : "proxy helper reload failed");
  }
  return {
    ok: true,
    running: Boolean(res.running),
    pid: typeof res.pid === "number" ? res.pid : null,
    configPath: typeof res.configPath === "string" ? res.configPath : null,
    dnsManaged: Boolean(res.dnsManaged),
  };
}

export async function helperStop(socketPath = PROXY_HELPER_SOCKET): Promise<void> {
  const res = await sendHelperCommand<Record<string, unknown>>({ action: "stop" }, socketPath, 10_000);
  if (!res.ok) {
    throw new Error(typeof res.error === "string" ? res.error : "proxy helper stop failed");
  }
}
