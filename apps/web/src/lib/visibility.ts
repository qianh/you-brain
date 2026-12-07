/**
 * 窗口隐藏时（面板收起、完整窗口最小化或被挡住）定时轮询跳过这一轮。
 * 窗口重新可见时由各处已有的「可见即刷新」逻辑补上。
 */
export function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}
