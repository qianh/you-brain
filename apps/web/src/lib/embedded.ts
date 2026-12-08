/**
 * 原生桌面壳（`apps/desktop-native`）内嵌网页时，地址带 `embedded=1`：顶栏由外壳原生绘制，
 * 网页不再画自己的。只在整页加载时读一次，之后的站内跳转不带这个参数。
 */
export function readEmbedded(search: string): boolean {
  return new URLSearchParams(search).get("embedded") === "1";
}

export const EMBEDDED = typeof location !== "undefined" && readEmbedded(location.search);

interface ShellIpc {
  postMessage(message: string): void;
}

/** 发给原生外壳的消息（外壳只认本机回环页面发来的）；不在外壳里时什么也不做。 */
export function postToShell(message: Record<string, unknown>): void {
  if (!EMBEDDED) return;
  const ipc = (window as unknown as { ipc?: ShellIpc }).ipc;
  try {
    ipc?.postMessage(JSON.stringify(message));
  } catch {
    // 外壳不在了就算了。
  }
}
