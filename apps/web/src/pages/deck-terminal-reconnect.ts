/** 断线重连的退避上限：连不上时最慢 15 秒试一次。 */
const MAX_DELAY_MS = 15_000;
const BASE_DELAY_MS = 1_000;

/**
 * 第 `attempt` 次（从 0 起）重连前等多久：指数退避加抖动，取 [一半, 全部] 之间的随机值，
 * 多个终端标签同时断线时不会在同一刻一起重连。
 */
export function terminalReconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, Math.min(attempt, 10)));
  return Math.round(base / 2 + random() * (base / 2));
}

/** 这些错误重连也不会好（令牌、参数不对，或对端根本没有终端服务），不自动重连。 */
const PERMANENT_ERRORS = ["访问令牌", "尺寸不正确", "会话编号不正确", "目标设备编号不正确", "没有提供实时终端服务", "控制消息不正确", "请先认证"];

/**
 * daemon 报的终端错误是否值得自动重连。本机终端的错误多半是会话本身的问题，维持原样不重连；
 * 远程终端的错误大多是隧道、中转一时断开，换一条隧道就好。
 */
export function isRetryableTerminalError(message: string, remote: boolean): boolean {
  if (!remote) return false;
  return !PERMANENT_ERRORS.some((text) => message.includes(text));
}
