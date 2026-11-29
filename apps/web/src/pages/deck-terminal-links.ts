import type { IBufferCellPosition, ILink, ILinkHandler, ILinkProvider, Terminal } from "@xterm/xterm";

/** 交给系统浏览器打开一个已校验的 http(s) 地址。 */
export type OpenUrl = (url: string) => void;

/** 网址可用字符（RFC 3986）。不收中文等非 ASCII，紧跟网址的中文说明才不会被并进去。 */
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gu;
/** 句末标点通常不属于网址。 */
const TRAILING_PUNCTUATION = /[.,;:!?'"]+$/u;
const BRACKETS: Record<string, string> = { ")": "(", "]": "[" };
/** 换行续接的一段最多看这么多行，避免超长输出拖慢悬停。 */
const MAX_WRAPPED_LINES = 32;

/** 只放行 http(s)：桌面外壳只把这两种交给系统浏览器，其他协议一律不开。 */
export function browserUrl(text: string): string | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * 用新窗口请求打开链接：桌面外壳的 `on_new_window` 会转给系统默认浏览器，
 * 普通浏览器里就是新标签页。xterm 默认先 `confirm()` 再开空白窗口，WKWebView 里两步都会落空。
 */
export function openTerminalUrl(text: string, open: (url: string, target: string, features: string) => unknown): void {
  const url = browserUrl(text);
  if (url !== null) open(url, "_blank", "noopener,noreferrer");
}

function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const trimmed = url.replace(TRAILING_PUNCTUATION, "");
    const last = trimmed.at(-1);
    const opening = last === undefined ? undefined : BRACKETS[last];
    // Markdown 的 `[文字](https://…)` 和括号里的网址：多出来的右括号不算网址。
    if (opening !== undefined && count(trimmed, last as string) > count(trimmed, opening)) {
      url = trimmed.slice(0, -1);
      continue;
    }
    return trimmed;
  }
}

function count(text: string, char: string): number {
  let total = 0;
  for (const value of text) if (value === char) total += 1;
  return total;
}

/** 文本里的网址及其起止下标（end 不含）。 */
export function findUrls(text: string): Array<{ start: number; end: number; url: string }> {
  const found: Array<{ start: number; end: number; url: string }> = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    if (browserUrl(url) === null) continue;
    found.push({ start: match.index, end: match.index + url.length, url });
  }
  return found;
}

interface CellSpan {
  start: IBufferCellPosition;
  /** 该字符占的最后一格（宽字符占两格）。 */
  end: IBufferCellPosition;
}

/** 把一段（含自动换行续接的）缓冲区行读成文本，并记下每个字符所在的格子。 */
function readWrappedLines(terminal: Terminal, first: number, last: number): { text: string; spans: CellSpan[] } {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  let text = "";
  const spans: CellSpan[] = [];
  for (let y = first; y <= last; y += 1) {
    const line = buffer.getLine(y);
    if (!line) break;
    for (let x = 0; x < line.length; x += 1) {
      if (!line.getCell(x, cell)) break;
      const width = cell.getWidth();
      if (width === 0) continue; // 宽字符的后半格
      const chars = cell.getChars() || " ";
      const span = { start: { x: x + 1, y: y + 1 }, end: { x: x + width, y: y + 1 } };
      for (let index = 0; index < chars.length; index += 1) spans.push(span);
      text += chars;
    }
  }
  return { text, spans };
}

/**
 * 识别输出里的普通网址（不是 OSC 8 超链接的那种），点击用系统浏览器打开。
 * 长网址被终端自动折到下一行时仍按一个链接处理。
 */
export function createUrlLinkProvider(terminal: Terminal, open: OpenUrl): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const buffer = terminal.buffer.active;
      const row = bufferLineNumber - 1;
      let first = row;
      while (first > 0 && row - first < MAX_WRAPPED_LINES && buffer.getLine(first)?.isWrapped) first -= 1;
      let last = row;
      while (last - row < MAX_WRAPPED_LINES && buffer.getLine(last + 1)?.isWrapped) last += 1;
      const { text, spans } = readWrappedLines(terminal, first, last);
      const links: ILink[] = [];
      for (const match of findUrls(text)) {
        const start = spans[match.start]?.start;
        const end = spans[match.end - 1]?.end;
        if (!start || !end || start.y > bufferLineNumber || end.y < bufferLineNumber) continue;
        links.push({ range: { start, end }, text: match.url, activate: (_event, url) => open(url) });
      }
      callback(links.length > 0 ? links : undefined);
    },
  };
}

/** OSC 8 超链接（Claude Code 等 CLI 输出的带标记链接）同样直接交给系统浏览器。 */
export function createOscLinkHandler(open: OpenUrl): ILinkHandler {
  return { activate: (_event, url) => open(url), allowNonHttpProtocols: false };
}
