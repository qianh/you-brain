import type { BrowserDaemon } from "../../api/client.js";
import type { Unfinished } from "./compose-logic.js";

/**
 * 写到一半的内容怎么保管。daemon 那边只有一个位置，所以写入要排队，而且只有占着它的那封信才能清掉，
 * 否则上一封发完时会把刚开始写的下一封也清了。放在模块里：写信窗口随页面卸载后，这些状态还要在。
 */
let queue: Promise<unknown> = Promise.resolve();
let owner: string | null = null;
/** 切到不常驻的页面（例如设置）时窗口会卸载；先放在内存里，新选的附件才不会丢。 */
let parked: Unfinished | null = null;

export function claimUnsent(id: string): void {
  owner = id;
  parked = null;
}

export function saveUnsent(client: BrowserDaemon, id: string, data: string): Promise<void> {
  owner = id;
  const job = queue.then(() => client.mailSetUnsent(data));
  queue = job.catch(() => undefined);
  return job;
}

export function dropUnsent(client: BrowserDaemon, id: string): void {
  if (parked?.id === id) parked = null;
  if (owner !== id) return;
  owner = null;
  queue = queue.then(() => client.mailSetUnsent(null)).catch(() => undefined);
}

export function parkUnsent(item: Unfinished): void {
  parked = item;
}

export function takeParked(): Unfinished | null {
  const item = parked;
  parked = null;
  return item;
}
