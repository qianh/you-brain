/**
 * 按需加载的页面块加载失败或迟迟不返回时刷新一次页面。
 *
 * 升级 App 会整体替换 web 目录，旧文件名的块随之消失；已经打开的窗口再去加载没加载过的块就会 404，
 * React 会把整页卸掉。刷新一次就能拿到新版本。10 秒内已经因此刷新过就不再刷新，把错误抛出去，
 * 避免网络真的不通时反复刷新。
 *
 * 重装 daemon 时窗口可能在旧 daemon 退出、新 daemon 启动的间隙发出请求，请求既不成功也不报错，
 * 页面就一直停在「正在连接 you-brain…」（2026-12-01 实测）。块都从本机取，超过 15 秒没回就按失败处理。
 */
const RELOADED_AT_KEY = "you-brain:chunk-reload-at";
const RETRY_WINDOW_MS = 10_000;
export const CHUNK_TIMEOUT_MS = 15_000;

export interface ChunkReloadEnv {
  now(): number;
  read(): string | null;
  write(value: string): void;
  reload(): void;
  /** 等待一个块的上限；缺省 CHUNK_TIMEOUT_MS。 */
  timeoutMs?: number;
}

export class ChunkTimeoutError extends Error {
  constructor(ms: number) {
    super(`页面加载超过 ${Math.round(ms / 1000)} 秒没有响应`);
    this.name = "ChunkTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChunkTimeoutError(ms)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const browserEnv: ChunkReloadEnv = {
  now: () => Date.now(),
  read: () => {
    try { return window.sessionStorage.getItem(RELOADED_AT_KEY); } catch { return null; }
  },
  write: (value) => {
    try { window.sessionStorage.setItem(RELOADED_AT_KEY, value); } catch { /* 存不了也照常刷新。 */ }
  },
  reload: () => window.location.reload(),
};

export function loadChunk<T>(load: () => Promise<T>, env: ChunkReloadEnv = browserEnv): Promise<T> {
  return withTimeout(load(), env.timeoutMs ?? CHUNK_TIMEOUT_MS).catch((error: unknown) => {
    const last = Number(env.read());
    if (!Number.isFinite(last) || env.now() - last > RETRY_WINDOW_MS) {
      env.write(String(env.now()));
      env.reload();
      // 页面马上刷新；不让 React 在这之前渲染错误。
      return new Promise<T>(() => undefined);
    }
    throw error;
  });
}
