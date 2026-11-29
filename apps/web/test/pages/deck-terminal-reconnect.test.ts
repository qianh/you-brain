import { describe, expect, test } from "bun:test";

import { isRetryableTerminalError, terminalReconnectDelay } from "../../src/pages/deck-terminal-reconnect.js";

describe("终端断线重连", () => {
  test("指数退避加抖动，封顶 15 秒", () => {
    expect(terminalReconnectDelay(0, () => 0)).toBe(500);
    expect(terminalReconnectDelay(0, () => 1)).toBe(1_000);
    expect(terminalReconnectDelay(3, () => 0)).toBe(4_000);
    expect(terminalReconnectDelay(3, () => 1)).toBe(8_000);
    expect(terminalReconnectDelay(20, () => 1)).toBe(15_000);
    expect(terminalReconnectDelay(20, () => 0)).toBe(7_500);
  });

  test("远程终端的隧道类错误自动重连；参数、令牌类错误和本机终端错误不重连", () => {
    expect(isRetryableTerminalError("隧道已关闭", true)).toBe(true);
    expect(isRetryableTerminalError("对端终端连接中断", true)).toBe(true);
    expect(isRetryableTerminalError("还没连上中转", true)).toBe(true);
    expect(isRetryableTerminalError("缺少或无效的访问令牌", true)).toBe(false);
    expect(isRetryableTerminalError("终端会话或尺寸不正确", true)).toBe(false);
    expect(isRetryableTerminalError("对端没有提供实时终端服务", true)).toBe(false);
    expect(isRetryableTerminalError("隧道已关闭", false)).toBe(false);
  });
});
