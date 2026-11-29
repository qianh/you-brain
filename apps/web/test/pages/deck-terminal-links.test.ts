import { afterEach, describe, expect, test } from "bun:test";
import { Terminal, type ILink } from "@xterm/xterm";

import {
  browserUrl,
  createOscLinkHandler,
  createUrlLinkProvider,
  findUrls,
  openTerminalUrl,
} from "../../src/pages/deck-terminal-links.js";

const terminals: Terminal[] = [];
afterEach(() => {
  for (const terminal of terminals.splice(0)) terminal.dispose();
});

async function terminalWith(text: string, cols = 40): Promise<Terminal> {
  const terminal = new Terminal({ cols, rows: 10, allowProposedApi: true });
  terminals.push(terminal);
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  return terminal;
}

function linksAt(terminal: Terminal, line: number, open: (url: string) => void = () => {}): ILink[] {
  let result: ILink[] | undefined;
  createUrlLinkProvider(terminal, open).provideLinks(line, (links) => {
    result = links;
  });
  return result ?? [];
}

describe("findUrls", () => {
  test("去掉句末标点、多余右括号和紧跟的中文", () => {
    expect(findUrls("打开 https://example.com/a?b=1。然后").map((m) => m.url)).toEqual(["https://example.com/a?b=1"]);
    expect(findUrls("见 [文档](https://example.com/doc).").map((m) => m.url)).toEqual(["https://example.com/doc"]);
    expect(findUrls("(see https://en.wikipedia.org/wiki/A_(b))").map((m) => m.url)).toEqual([
      "https://en.wikipedia.org/wiki/A_(b)",
    ]);
    expect(findUrls("http://127.0.0.1:3773/, https://x.dev")).toEqual([
      { start: 0, end: 22, url: "http://127.0.0.1:3773/" },
      { start: 24, end: 37, url: "https://x.dev" },
    ]);
  });

  test("不认非 http(s) 协议", () => {
    expect(findUrls("javascript:alert(1) file:///etc/passwd ftp://a.b")).toEqual([]);
    expect(browserUrl("javascript:alert(1)")).toBeNull();
    expect(browserUrl("https://a.b/c d")).toBe("https://a.b/c%20d");
  });
});

describe("createUrlLinkProvider", () => {
  test("单行网址的格子范围与点击打开", async () => {
    const terminal = await terminalWith("go https://example.com/x now");
    const opened: string[] = [];
    const [link] = linksAt(terminal, 1, (url) => opened.push(url));
    expect(link?.text).toBe("https://example.com/x");
    expect(link?.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 24, y: 1 } });
    link?.activate(new Event("click") as MouseEvent, link.text);
    expect(opened).toEqual(["https://example.com/x"]);
  });

  test("自动折行的长网址在两行上都是同一个完整链接", async () => {
    const url = "https://accounts.example.com/oauth/authorize?client_id=abc";
    const terminal = await terminalWith(`> ${url}`, 20);
    expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(true);
    for (const line of [1, 2, 3]) {
      const [link] = linksAt(terminal, line);
      expect(link?.text).toBe(url);
      expect(link?.range.start).toEqual({ x: 3, y: 1 });
      expect(link?.range.end).toEqual({ x: 20, y: 3 });
    }
  });

  test("宽字符之后的网址按真实格子定位", async () => {
    const terminal = await terminalWith("链接：https://a.cn/p");
    const [link] = linksAt(terminal, 1);
    expect(link?.text).toBe("https://a.cn/p");
    // 「链接：」三个宽字符占 6 格，网址从第 7 格开始。
    expect(link?.range).toEqual({ start: { x: 7, y: 1 }, end: { x: 20, y: 1 } });
  });

  test("没有网址的行不返回链接，非折行的相邻行互不影响", async () => {
    const terminal = await terminalWith("plain text\r\nhttps://b.dev\r\nmore");
    expect(linksAt(terminal, 1)).toEqual([]);
    expect(linksAt(terminal, 2).map((link) => link.text)).toEqual(["https://b.dev"]);
    expect(linksAt(terminal, 3)).toEqual([]);
  });
});

describe("打开方式", () => {
  test("只用 http(s) 地址发新窗口请求", () => {
    const calls: unknown[][] = [];
    const open = (...args: unknown[]) => calls.push(args);
    openTerminalUrl("https://example.com", open);
    openTerminalUrl("javascript:alert(1)", open);
    openTerminalUrl("not a url", open);
    expect(calls).toEqual([["https://example.com/", "_blank", "noopener,noreferrer"]]);
  });

  test("OSC 8 超链接直接打开，不弹确认框", () => {
    const opened: string[] = [];
    const handler = createOscLinkHandler((url) => opened.push(url));
    expect(handler.allowNonHttpProtocols).toBe(false);
    handler.activate(new Event("click") as MouseEvent, "https://example.com/osc", {
      start: { x: 1, y: 1 },
      end: { x: 5, y: 1 },
    });
    expect(opened).toEqual(["https://example.com/osc"]);
  });
});
