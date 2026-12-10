/**
 * 在终端容器的 keydown 捕获阶段跳过单独的 Shift，让浏览器继续处理输入法。
 * WebKit 可能在字符 keydown 之前提交「？」；xterm 6 会因先前的 Shift 错把它去重丢掉。
 * 不 preventDefault，字符事件仍带 shiftKey；不用 xterm 的 custom handler（此时已设置去重标记）。
 * 上游修复：https://github.com/xtermjs/xterm.js/pull/6200
 */
/**
 * U-Brain 引用的操作符。不用 `@`：`@` 留给 CLI / T3 自己的文件菜单。
 * 要连敲两个分号：单个符号（以前是 `%`）平时打字会用到，容易误唤起。
 */
/** 两个分号间隔不超过这么久才算连敲。 */
export const REFERENCE_DOUBLE_MS = 600;

/** 单独一个 `;` 或中文输入法的全角 `；`。 */
export function isReferenceTriggerChar(text: string): boolean {
  return text === ";" || text === "；";
}

/**
 * AI CLI 会话里连敲的第二个分号改由 U-Brain 引用选择器接管
 * （`previous` 是上一次发给会话的输入，`gapMs` 是距它多久）；单个分号、慢慢敲的两个分号、粘贴进来的整段文本、`passthrough`（用户取消选择器后把分号还给 CLI）不拦截。
 */
export function isReferenceTrigger(text: string, enabled: boolean, passthrough: boolean, previous = "", gapMs = 0): boolean {
  return enabled && !passthrough && gapMs <= REFERENCE_DOUBLE_MS && isReferenceTriggerChar(text) && isReferenceTriggerChar(previous);
}

export function preserveTerminalImeInput(event: Pick<KeyboardEvent, "key" | "stopPropagation">): void {
  if (event.key === "Shift") event.stopPropagation();
}

export function terminalDroppedPaths(paths: unknown): string | null {
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const words: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string" || !path.startsWith("/") || /\p{Cc}/u.test(path)) return null;
    words.push(/^[\p{L}\p{N}/._-]+$/u.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
  }
  return `${words.join(" ")} `;
}
