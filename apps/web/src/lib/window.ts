export interface WindowBridge {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  open: (url: string, target: string, features: string) => Window | null;
  pageUrl: string;
}

export async function openFullWindow(
  bridge: WindowBridge,
): Promise<"tauri" | "browser" | "blocked"> {
  if (bridge.invoke) {
    await bridge.invoke("open_main_window", { path: "/" });
    return "tauri";
  }
  const url = new URL("/", bridge.pageUrl).toString();
  const opened = bridge.open(url, "you-brain-main", "width=1100,height=760");
  return opened ? "browser" : "blocked";
}

/** 桌面 daemon 每次启动使用不同端口。大快照仅在同一个窗口内刷新时复用，
 * 不让 WebKit 为每个旧端口永久保留一份 SQLite 日志。普通网页沿用原缓存。 */
export function snapshotStorage(host: Pick<Window, "__TAURI__" | "localStorage" | "sessionStorage"> = window): Storage {
  return host.__TAURI__?.core?.invoke ? host.sessionStorage : host.localStorage;
}

export function browserWindowBridge(): WindowBridge {
  const invoke = window.__TAURI__?.core?.invoke;
  return {
    ...(invoke ? { invoke } : {}),
    open: (url, target, features) => window.open(url, target, features),
    pageUrl: window.location.href,
  };
}

export async function quitShell(
  bridge: WindowBridge & { close?: () => void },
): Promise<"invoked" | "closed"> {
  if (bridge.invoke) {
    try {
      await bridge.invoke("quit");
      return "invoked";
    } catch {
      bridge.close?.();
      return "closed";
    }
  }
  bridge.close?.();
  return "closed";
}
